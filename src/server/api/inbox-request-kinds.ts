/**
 * Task kinds of the support inbox's requests (POST /api/v1/requests, owner decision 2026-12-21). In their own module
 * so the bot's auto-cancel (bot-cancel.ts) can check for an open request without importing the request service.
 */
export const INBOX_REQUEST_KINDS = ["replacement", "return"] as const;
export type InboxRequestKind = (typeof INBOX_REQUEST_KINDS)[number];
export const INBOX_REQUEST_TASK: Record<InboxRequestKind, string> = {
  replacement: "inbox_request_replacement",
  return: "inbox_request_return",
};
export const INBOX_REQUEST_TASK_KINDS: readonly string[] = Object.values(INBOX_REQUEST_TASK);
