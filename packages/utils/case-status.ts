/**
 * The statuses a case row can be in, as the case model names them.
 *
 * open            the case exists and no admin has asked the seller for anything
 * awaiting_seller the admin asked, and the seller's 48 hours are running
 * decided         a decision is recorded; the money has been dealt with or is owed
 * closed          filed away, and the only way back is an admin reopen
 *
 * The list lives here rather than in the service because three places need it and two of
 * them cannot import from `apps`: the order service's case rules, the buyer's support
 * payload type, and the buyer's own page. It was three copies - the canonical list in
 * `case-rules.ts`, a second list inside the buyer payload's query, and the payload's type
 * - and a fourth status added to one of them left the others behind. `case-rules.ts`
 * re-exports these so every server import keeps its one address, the same way it
 * re-exports `NO_REFUND_REASONS`.
 */
export const CASE_STATUSES = ["open", "awaiting_seller", "decided", "closed"] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];
