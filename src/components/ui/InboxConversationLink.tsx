import "server-only";
import { inboxOrderUrl } from "@/lib/inbox";

/**
 * „Разговор в inbox ↗“ (owner decision 2026-12-21): the customer's conversation in the support inbox, in a new tab.
 * Rendered on the server (INBOX_BASE_URL is read there); nothing at all when no inbox is configured.
 */
export function InboxConversationLink({
  orderNumber,
  label,
  title,
}: {
  orderNumber: string;
  label: string;
  title: string;
}) {
  const href = inboxOrderUrl(orderNumber);
  if (!href) return null;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={title}
      data-testid="inbox-conversation"
      className="text-sm text-accent hover:underline"
    >
      {label}
    </a>
  );
}
