import "server-only";
import { inboxRequestBodyView } from "@/server/api/requests";

/**
 * An inbox-request task's text (reason, agent, links) under its title. Plain text, whitespace kept; only the ticket /
 * inbox lines the CRM itself wrote are links, and only after their check passes again now (inboxRequestBodyView).
 */
export function InboxRequestBody({ body }: { body: string | null }) {
  if (!body) return null;
  return (
    <div data-testid="inbox-request-body" className="mt-1 whitespace-pre-line text-xs text-muted">
      {inboxRequestBodyView(body).map((l, i) => (
        <div key={i}>
          {l.href ? (
            <>
              {l.label}
              <a
                href={l.href}
                target="_blank"
                rel="noopener noreferrer"
                className="text-accent hover:underline"
              >
                {l.href}
              </a>
            </>
          ) : (
            l.text || "\u00a0"
          )}
        </div>
      ))}
    </div>
  );
}
