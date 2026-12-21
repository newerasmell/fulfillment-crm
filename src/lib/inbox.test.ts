import { describe, expect, it } from "vitest";
import { inboxBaseUrl, inboxHost, inboxOrderUrl, validInboxUrl } from "./inbox";

// Placeholder hosts only (the real inbox host lives in Render's environment).
const ENV = { INBOX_BASE_URL: "https://inbox.example.com/" };

describe("inbox link", () => {
  it("the order link is ${INBOX_BASE_URL}/go/order/<number without #>, encoded", () => {
    expect(inboxOrderUrl("#1-GR10578", ENV)).toBe("https://inbox.example.com/go/order/1-GR10578");
    expect(inboxOrderUrl("HR 28/08", ENV)).toBe("https://inbox.example.com/go/order/HR%2028%2F08");
    expect(inboxOrderUrl("SK7689", { INBOX_BASE_URL: "https://example.com/inbox" })).toBe(
      "https://example.com/inbox/go/order/SK7689",
    );
    expect(inboxOrderUrl("#", ENV)).toBeNull();
    for (const dots of [".", "..", "#...", "#.."]) expect(inboxOrderUrl(dots, ENV), dots).toBeNull();
    expect(inboxOrderUrl("A.1", ENV)).toBe("https://inbox.example.com/go/order/A.1");
  });

  it("absent without the env var, or with one that is not a plain https URL", () => {
    expect(inboxOrderUrl("1001", {})).toBeNull();
    expect(inboxOrderUrl("1001", { INBOX_BASE_URL: "  " })).toBeNull();
    for (const bad of [
      "http://inbox.example.com",
      "https://user:pw@inbox.example.com",
      "https://inbox.example.com/?x=1",
      "https://inbox.example.com/#a",
      "not a url",
      "javascript:alert(1)",
      "https://localhost",
    ])
      expect(inboxBaseUrl({ INBOX_BASE_URL: bad }), bad).toBeNull();
    expect(inboxHost(ENV)).toBe("inbox.example.com");
  });

  it("an inbox_url must be https on exactly the configured host", () => {
    expect(validInboxUrl("https://inbox.example.com/c/123", ENV)).toBe("https://inbox.example.com/c/123");
    for (const bad of [
      "http://inbox.example.com/c/1",
      "https://evil.example.com/c/1",
      "https://inbox.example.com.evil.example/c/1",
      "https://inbox.example.com:8443/c/1",
      "https://x@inbox.example.com/c/1",
      "https://inbox.example.com/c/1 extra",
      "https://inbox.example.com\\@evil.example/",
      "https://\u0456nbox.example.com/c/1", // Cyrillic і: punycode host, not the inbox
    ])
      expect(validInboxUrl(bad, ENV), bad).toBeNull();
    // No inbox configured: nothing is accepted.
    expect(validInboxUrl("https://inbox.example.com/c/1", {})).toBeNull();
  });
});
