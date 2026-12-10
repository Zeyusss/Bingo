// Filters on the order's case fields, pure and exported so their clause shape can
// be asserted without a database.
//
// The rule this file exists for: a filter on an optional column goes through
// unset(), because on Mongo an unwritten field is absent rather than null and a
// plain null filter silently matches nothing. The same silence hides the opposite
// mistake - a "guarded" write whose guard names a field the row does not have,
// which compiles, matches by id alone, and is the unguarded write it was meant to
// replace. A stubbed updateMany cannot tell either apart; asserting the clause can.
import { unset } from "@packages/libs/mongo/unset";

/**
 * The where a decision clears the order's case mark with.
 *
 * The mark is orders.openCaseId, which setFundsFrozen writes as the case's id, so
 * that is what the clear pins: a mark that belongs to another case is left alone.
 * An order carrying no mark at all matches too, and that arm is not a hedge. The
 * two fields are written together by setFundsFrozen, and the one writer that sets
 * fundsFrozenAt without openCaseId is the open's own claim inside the transaction
 * that ends by calling setFundsFrozen - so an order is never visible with the freeze
 * and no mark. Absent therefore means pre-claim: a case opened before the claim
 * existed. Requiring the mark would strand exactly those rows, because the sweep
 * names the case by order.openCaseId and would have nothing to name, and the order
 * would stay frozen with no path left to clear it. unset() is an atomic predicate,
 * so an open that takes the mark between the decision's read and this write still
 * stops the clear.
 *
 * unset() returns an OR clause; Prisma accepts it nested inside this one, and the
 * shape is asserted in tests/unit/optional-column-filters.spec.ts.
 */
export const orderMarkClearWhere = (orderId: string, caseId: string) => ({
  id: orderId,
  OR: [{ openCaseId: caseId }, unset("openCaseId")],
});

// The claim that makes a hand refund's notification fire once, and only once.
//
// A decision that leaves money for a person to pay commits, and only then tells the
// admin and the buyer. If that telling could run twice, both of them would read about
// one refund twice; if it could not run at all, nobody would know the money is owed.
// So the notice is claimed with one conditional write: the row is stamped only while
// it is still unstamped, and the run whose write comes back count 1 is the only one
// that sends anything. Every later attempt matches nothing and says nothing.
//
// refundNotifiedAt is optional on the order, and a filter on an optional column has to
// accept the absent form as well as null - a plain `refundNotifiedAt: null` matches
// neither row on Mongo and would leave the notice unsent forever. Hence unset(), and
// hence this where is a pure function with its shape asserted in
// optional-column-filters.spec.ts rather than an inline literal.
export const manualRefundNoticeClaimWhere = (orderId: string) => ({
  id: orderId,
  refundStatus: "manual_pending",
  AND: [unset("refundNotifiedAt")],
});

/**
 * The refusals that can make a case's claim on an order miss.
 *
 * Kept as a value rather than folded into the message, because the admin on the
 * other side is told what to do next and the three answers are different: another
 * case holds the order (look at that case), the order was cancelled (the money is
 * already going back, the case cannot be opened), or its refund is pending (same,
 * one step earlier).
 */
export type CaseOrderRefusal = "held-by-another-case" | "cancelled" | "refund-pending" | "closed";

/** Which refusal an order answers with, read from the row after a claim missed. */
export const caseOrderRefusal = (
  order: { status?: string | null; refundStatus?: string | null; openCaseId?: string | null } | null | undefined,
  caseId: string,
): CaseOrderRefusal => {
  if (!order) return "closed";
  if (order.openCaseId && order.openCaseId !== caseId) return "held-by-another-case";
  if (order.status === "Cancelled") return "cancelled";
  if (order.refundStatus === "pending") return "refund-pending";
  return "closed";
};

/**
 * The sentence the admin sees when a case could not take an order.
 *
 * CASE_ORDER_HELD used to mean one thing - another case holds the order - and it is
 * now the answer for three, so a single sentence sent an admin looking for a case
 * that is not there. Each refusal says what the order's state is and what it means
 * for the case; "closed" is the fallback for a row that moved again before it could
 * be read, and it names the possibilities instead of picking one.
 */
export const caseOrderHeldMessage = (orderId: string, caseId: string, reason: CaseOrderRefusal): string => {
  switch (reason) {
    case "held-by-another-case":
      return `order ${orderId} is held by another open case, so case ${caseId} could not take its mark`;
    case "cancelled":
      return `order ${orderId} is Cancelled, so case ${caseId} cannot open: the order's money is already on its way back and a case would refund it a second time`;
    case "refund-pending":
      return `order ${orderId} has a refund pending, so case ${caseId} cannot open: the refund is already queued and a case would pay the buyer again`;
    default:
      return `order ${orderId} is not open for a case - another case may hold it, it may be Cancelled, or its refund may be pending - so case ${caseId} could not take its mark`;
  }
};

/**
 * What a case's claim on an order asks, on top of the freeze mark (row 1470).
 *
 * The open path reads the order and asks caseEligibility whether a case may exist on
 * it; the claim that follows only asked for the freeze mark, so a cancellation landing
 * between the two left a case opening on an order already Cancelled with its refund
 * pending - a case whose decision would refund money the cancel had already sent. The
 * eligibility answer is a read, and a read loses a race; these conditions are on the
 * write, so the exclusion holds from both sides. The reopen's freeze carries them for
 * the same reason.
 *
 * The two arms are not the same kind of condition, and only one of them is about that
 * race.
 *
 * The status arm closes the race: a cancel claims the order by writing Cancelled, so
 * asking for a status other than Cancelled refuses a case on an order a cancellation
 * claimed. That is the whole of the race fix, and it needs no help.
 *
 * The refundStatus arm is a rule about pending refunds, not a second race arm: a case
 * may not open on an order whose refund is pending, whoever queued it. "pending" is
 * what refundRecord(false, ...) writes when the provider has not confirmed - it is the
 * refund queue's state, written at orders.ts:1005, :1044 and :1144 and shared.ts:444,
 * and a row in it is money already committed to going back. A case opened on such a
 * row gets a decision that refunds the buyer a second time under the case's key, which
 * is the same double payment the race produces by a different road.
 *
 * Deliberately not `unset("refundStatus")`: that would refuse a case on any order
 * carrying a refund state, including one waiting for a hand payout, which is wider
 * than the rule and would strand a legitimate case. The arm names the one value it
 * refuses - "pending" - and keeps every other state open. refundStatus is optional, so
 * the absent and null forms are spelled out beside it; the status arm needs neither,
 * because status is required.
 */
export const orderOpenForACaseArms = () => [
  { status: { not: "Cancelled" } },
  {
    OR: [
      { refundStatus: null },
      { refundStatus: { isSet: false } },
      { refundStatus: { not: "pending" } },
    ],
  },
];
