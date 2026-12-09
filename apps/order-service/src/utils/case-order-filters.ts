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
