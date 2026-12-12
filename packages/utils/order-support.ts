/** The four states the case model already has, as the buyer's card names them. */
export type BuyerCaseState = "open" | "awaiting_seller" | "decided" | "closed";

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
