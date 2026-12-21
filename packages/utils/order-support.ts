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
  /**
   * The refund state the buyer's case carries, when the case has one.
   *
   * The order's own column is closed out as `refunded` the moment a case takes the money over, so on
   * that row the case is the only record that says a person still has to send it. It is the same
   * state the case screen behind the link shows the buyer - their own case, on a screen they can
   * already open - so this is not a wider disclosure than `caseState` beside it.
   *
   * Optional on purpose, like `reasonSentence`: the page and the service deploy separately, and a
   * page that required it would break against a build that does not send it. Absent reads as "the
   * case says nothing about the money", which is what the page did before the field existed.
   */
  caseRefundStatus?: string | null;
  reportedAt: string | null;
  /**
   * The refusal the case-open route would answer, in its words, when one applies.
   *
   * The order page used to decide for itself why a case could not open, from a condition that had
   * no term in common with the reasons: it printed "a case cannot open until this order has a
   * delivery date" on every arm, including the ones that had a delivery date printed two lines
   * above it. The refusal and the sentence now come from the one function that refuses the case,
   * so a new reason reaches the buyer without the page knowing it exists.
   *
   * Optional on purpose: the page and the service deploy separately, and a page that required this
   * would break against a build that does not send it. Absent reads as "no refusal to report",
   * which is the behaviour the page had before the field existed.
   */
  reasonSentence?: string | null;
}>;

export const EMPTY_BUYER_SUPPORT = {
  closesAt: null, refundLimitAt: null, sellerNotifiedAt: null, caseUnlockedAt: null,
  caseState: null, caseRefundStatus: null, reportedAt: null,
  // Absent rather than null: a build that predates the field and a build that has no refusal
  // both read as "nothing to say", and only the second one is a fact this payload knows.
} as const;
