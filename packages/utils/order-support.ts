import type { CaseStatus } from "./case-status";

/**
 * The case model's own states, plus one the buyer's card has and the model does not:
 * `in_review`, for a case row that exists and is live in a state this build cannot name.
 *
 * Live rows carry a status nothing in the tree writes - `awaiting_admin` on two of them -
 * and the payload used to drop them at the query, so the page offered "Report a problem"
 * over a case that already existed. The buyer must never see a raw status, and must never
 * be invited to open a second case, so an unnamed live state reads as "with our team".
 * The exhaustive maps that read this type (the page's sentence per state, the service's
 * action per state) fail to compile until someone decides what a new state shows.
 */
export type BuyerCaseState = CaseStatus | "in_review";

export type BuyerOrderSupport = Readonly<{
  action: "report" | "view_request" | "view_case" | "none" | "unknown";
  closesAt: string | null;
  refundLimitAt: string | null;
  sellerNotifiedAt: string | null;
  caseUnlockedAt: string | null;
  /**
   * The case the buyer has, when there is one, and the day they reported the problem.
   *
   * The link alone told a buyer nothing they did not already know: they know they have a
   * case, and what they came to the page for is what is happening with it. Both facts are
   * the buyer's own - their report, and the state their own case is in - so neither is a
   * wider disclosure than the case screen they can already open.
   */
  caseState: BuyerCaseState | null;
  reportedAt: string | null;
}>;

export const EMPTY_BUYER_SUPPORT = {
  closesAt: null, refundLimitAt: null, sellerNotifiedAt: null, caseUnlockedAt: null,
  caseState: null, reportedAt: null,
} as const;
