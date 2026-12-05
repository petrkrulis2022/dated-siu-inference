/**
 * Our own test chats are marked internal automatically (owner's rule, 2026-12-03), the same way our
 * payment tests are: a request is internal when it carries `X-Touchstone-Internal: 1` or a
 * User-Agent that is exactly one of our own (the payment tests send `touchstone-internal-test`, the
 * live reply checks `touchstone-reply-check/1.0`). The widget sends the header when its page's address
 * contains `touchstone-internal-test` (for example `#touchstone-internal-test`), so a test typed
 * into the site is marked too. Nothing is labelled by hand, and nothing internal is ever deleted.
 *
 * Only the exact strings our own clients send count (2026-12-05): `touchstone-internal-test` and
 * `touchstone-reply-check/<version>`. A bare `touchstone-` prefix is not enough: on 3 and 4 Dec 2026 a
 * third party sent `touchstone-probe/0.1 (+https://touchstone.neilkpatel.com) quality-review-bot`.
 *
 * Anyone can send this header, so it is a label, never a permission: it only hides a conversation
 * from our own counts, and grants nothing.
 */
export const INTERNAL_HEADER = "X-Touchstone-Internal";

/** Our own clients' User-Agents, matched whole: nothing before or after. */
export const OWN_AGENT = /^(touchstone-internal-test|touchstone-reply-check(\/[0-9][0-9.]*)?)$/i;

type HeaderReader = { get(name: string): string | null | undefined };

/** Why a request is one of our tests ("auto: …", stored as the conversation's internal_reason), or null. */
export function internalReason(headers: HeaderReader): string | null {
  if ((headers.get(INTERNAL_HEADER) ?? "").trim() === "1") return `auto: ${INTERNAL_HEADER} header`;
  const agent = (headers.get("User-Agent") ?? "").trim();
  if (OWN_AGENT.test(agent)) return `auto: User-Agent ${agent.replace(/[^\x20-\x7e]/g, "").slice(0, 80)}`;
  return null;
}

export function isInternalRequest(headers: HeaderReader): boolean {
  return internalReason(headers) !== null;
}
