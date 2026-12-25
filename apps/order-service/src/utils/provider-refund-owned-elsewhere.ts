// A provider refund that meets a row whose refund someone else already owns.
//
// Four provider-side closes claim an order before writing a refund record on it, and the
// claim is what makes the write safe: it is the only thing standing between a row a case or a
// person is holding and a close that would write the provider's whole-payment figure over it.
//
// The replaced-session claim and its reclaim were given the refusal in #2313. The two closes
// that end a session the buyer never received - the seller-unavailable close and the
// completion-refused close - kept a claim that matched on id and status alone, so a row that
// already carried a record was claimed and a fresh record written over it: the owed figure and
// the note a case held were cleared, and the row then said the whole order went back. Both
// carry the refusal now.
//
// A refusal on its own would be silent, and silence is the defect wearing the fix's clothes:
// the provider has moved the money, the row carries someone else's record, the claim is lost,
// and the close walks away. So every arm that yields leaves the provider's refund on the
// order's log, naming the arm that yielded.
//
// All four arms write the note. That was two arms until the claim grew its second and third facts:
// each of the two closes that end a session the buyer never received refuses a case-owned row
// earlier, before the provider is asked - the seller-unavailable door through
// `refuseRefundOverMoneyOnRecord` ahead of its own processRefund, the completion-refused path through
// the `hasRefundOnRecord` read over the session's orders - so while the claim refused on
// `refundStatus` alone, a row that reached their claim already carried a status and the note could
// not fire. It can fire now: those earlier reads use `hasRefundOnRecord`, which does not see
// `refundSettledMinor`, so a row carrying the settled marker and no status passes both doors, is
// refused by the claim, and is recorded here rather than closed.
//
// What does reach those claims is the record this same handler wrote. `recordRefundObligation` runs
// before the send and marks every row it claims pending, and the close runs in the same handler, so
// a claim that refused every record refused its own obligation and the session then refunded without
// closing. That is why the claim takes an identity, and why the arm below exists: without it the two
// paragraphs above would read as though no record ever reaches these claims, which stopped being
// true the moment the obligation was written first.
import type { Prisma } from "@prisma/client";
import prisma from "@packages/libs/prisma";
import { orderTotalMinor, noRefundRecordClause, REFUND_RECORD_FIGURES, type RefundWriterIdentity } from "./order-refund-record";
import { recordOrderEventOnly, type OrderEventInput } from "./order-events";
import { createLogger } from "@packages/libs/logs/structured-logger";

const logger = createLogger('order-service');

// The provider-side close claims a row that carries no refund record at all.
//
// Not a list of states it refuses: `refundStatus` is a free String on this collection, so a
// `notIn` over it is an allowlist for the thing it is meant to refuse, and every value nobody
// thought of - `manual`, `manual_settled`, or a status added next month - becomes a permission.
// Measured against a replica set with the old shape, `manual`, `manual_settled`, `pending`,
// unset and an invented value all came back claimed, so the close overwrote rows in the very
// states it exists to protect. The inverted test cannot fail open: any recorded status, known
// or not, means a writer owns this row's refund, and this close records its fact on the log
// instead of writing over it.
//
// `unset` is the shared filter for an optional column on this collection, because Prisma does
// not match `{ refundStatus: null }` against a field that was never written.
//
// The one exception is the record this run wrote itself. `recordRefundObligation` marks every row
// it claims pending before the send, and the close that follows the send runs in the same handler:
// a claim that refuses every record refuses its own obligation, and the session then refunds
// without closing. So the claim takes the identity that obligation minted, and accepts a pending
// record only when that identity is the one on the row. An earlier attempt's pending record
// carries an earlier identity and is refused, and a case's record is refused in every shape - the
// identity is what separates "I wrote this" from "someone wrote this", which `refundStatus` alone
// cannot do. `writtenBy` is a `RefundWriterIdentity`, which only `recordRefundObligation` can mint:
// the brand has no exported symbol, so a string read from a row, an event or another function's
// argument does not compile here. Until row 3813 that rule was this paragraph and nothing else.
export const providerCloseNeedsNoRefundRecord = (
  /**
   * The identity this run minted for the obligation it wrote before the send. Required, so a fifth
   * close that follows the pattern cannot forget to pass its own: with no identity the claim accepts
   * only rows that carry no record at all, and a close that had just written its own pending record
   * would refuse the row it wrote - the session then refunds and never closes.
   */
  writtenBy: RefundWriterIdentity,
  /**
   * The row this run read, when the caller has it. The own-obligation arm is pinned to the figures
   * that read saw: the obligation prices a row only where the read found no figure, so a row that
   * carries one now is not this close's to write over - and a row the obligation priced matches the
   * pin, because the figure it wrote is the one the read took.
   */
  figuresAsRead?: Record<string, any> | null,
): Record<string, any> => {
  const noRecord = noRefundRecordClause();
  // A runtime guard, kept although the type now requires the argument. It fails in the safe
  // direction - a missing identity refuses the close rather than permitting it - and the type is not
  // a wall: a cast, a JavaScript caller or an argument built by spread can still arrive without one.
  // One line, on a money path, in exchange for no fallback at all.
  if (!writtenBy) return noRecord;
  // The own-obligation arm applies only where this run's read found no figure on the row. The
  // obligation prices such a row (it writes `refundedMinor` as the order's total), so its own record
  // must be claimable there or the session refunds and never closes. On a row that already carried a
  // figure the obligation writes the status and the identity alone, and this close has no business
  // writing its settled record over a case's figure - so there is no own arm, and the row is
  // refused and noted instead.
  if (REFUND_RECORD_FIGURES.some((field) => Number(figuresAsRead?.[field] ?? 0) > 0)) return noRecord;
  return { OR: [noRecord, { refundStatus: "pending", refundWriterId: writtenBy }] };
};

/**
 * Does this order carry a refund record this close must not write over?
 *
 * The same four facts the claim above refuses on, read off a row: any status at all, or any of the
 * three figures above zero. The status-only version of this answered "no" for a row whose figure
 * stood with no status - the row the claim now refuses - so the refusal would have been silent.
 */
export const orderCarriesARefundRecord = (order: any): boolean => {
  const status = order?.refundStatus ?? null;
  if (status !== null && status !== undefined && String(status).trim() !== "") return true;
  return REFUND_RECORD_FIGURES.some((field) => Number(order?.[field] ?? 0) > 0);
};

/**
 * Does this order carry a refund record **someone else** wrote?
 *
 * `orderCarriesARefundRecord` answers "carries one", and on the replaced-session delivery that
 * answer became true of the row this same run had just closed - so the reclaim loop, which can only
 * claim an `abandoned` row and therefore always loses to the claim's `Cancelled`, read its own write
 * back as another writer's and noted the money a second time. The fold sums `refund_settled` amounts
 * (`order-state.ts:1003`), so the note doubled the delivery's refund on the log.
 *
 * The row carries the identity of the writer that minted its record, and this run knows its own, so
 * the question the note needs is the one the claim already asks: is this record mine? A record this
 * run wrote is not "owned elsewhere" - the close that wrote it is the thing that puts the movement
 * on the log - and a record a case, a person or an earlier run wrote still is.
 *
 * What that universal stands on, so the next writer can check it rather than trust it: a record
 * carrying a DIFFERENT identity than this run's reaches a close only if another writer priced a
 * pending row, and four other modules refuse to. `DISPUTE_SETTLED_OR_OWED_STATES` includes `pending`
 * (`chargeback-order-writes.ts:47-53`), the case decision's manual write is guarded on
 * `statusAsRead: null` (`case-decision.ts:2568-2573`), and the cancel's manual arm pins the status it
 * read behind a claim that requires no `refundStatus`. If a fifth writer ever prices a pending row,
 * this predicate answers "mine" for it and its close notes its own movement - which is why the
 * identity is a required argument rather than an optional one.
 */
export const rowCarriesSomeoneElsesRecord = (
  order: any,
  /**
   * The identity this run minted. Required rather than optional, because an optional one is a
   * parameter a fifth arm can forget: with no identity the predicate answers "someone else's" for
   * every row, so an arm that closed a row without minting one would note its own close and the
   * double count would come back from a direction no set of `claimedIds` covers. The compiler asks
   * for it at every call site, which is the only place the question can be answered before the
   * money moves.
   */
  writtenBy: RefundWriterIdentity,
): boolean => {
  if (!orderCarriesARefundRecord(order)) return false;
  const writer = order?.refundWriterId;
  // A record with no identity is not this run's: nothing minted it, so nothing here can claim it.
  // The `!writtenBy` arm is a runtime guard kept for the same reason the claim keeps its own: the
  // type requires the argument, a cast or a JavaScript caller can still arrive without one, and a
  // missing identity must mean "someone else's" - the safe direction, since it notes rather than
  // stays silent.
  if (!writtenBy || writer === null || writer === undefined) return true;
  return String(writer) !== String(writtenBy);
};

/**
 * Which close releases an order's stock: the run that claimed the row, and only for a row that is
 * still holding units.
 *
 * A refused row releases nothing, and that is a decision rather than the shape the code fell into.
 * The units belong to whatever closes the row - the cron's abandon path for a `pending_payment`
 * row, or a case's own cancel - so a release here would either land twice against that path or
 * leave a pending row holding no stock, which is the worse of the two. Written as one function so
 * the three closes that release state it the same way, and so the rule has a case rather than a
 * reader's inference from an `if`.
 */
export const closeReleasesStock = (
  order: { status?: string | null } | null | undefined,
): boolean => order?.status === "pending_payment";

/** The provider-side closes that can yield a row to a refund record someone else owns. */
export type ProviderCloseArm =
  | "replaced-session"
  | "replaced-session-reclaim"
  | "seller-unavailable"
  | "completion-refused";

// What each arm's note says it was: the cause the close itself records, and the phrase that
// names the session the money went back for. Kept per arm rather than composed from the arm's
// spelling, because the two replaced-session arms share a cause and a phrase, and the two
// closes do not.
const ARM_COPY: Record<ProviderCloseArm, { cause: string; session: string }> = {
  "replaced-session": { cause: "session_replaced", session: "for this replaced session" },
  "replaced-session-reclaim": { cause: "session_replaced", session: "for this replaced session" },
  "seller-unavailable": { cause: "shop_blocked", session: "for this session whose seller is unavailable" },
  "completion-refused": { cause: "completion_refused", session: "for this session whose commit was refused" },
};

/**
 * The note a provider-side close leaves when the row's refund belongs to someone else.
 *
 * The provider has already sent the money back - that is what brought the handler here - so the
 * close does not refuse the fact. It declines to write it over a figure a case or a person is
 * holding, and records the fact on the order's log instead. Three things travel with it because
 * reconciliation pairs them: the amount, the provider's refund id, and which arm yielded.
 */
export const providerRefundOwnedElsewhereNote = (input: {
  orderId: string;
  refunded: boolean;
  amountMinor: number;
  refundId: string | null;
  eventId: string;
  arm: ProviderCloseArm;
  from: string;
  refundStatusAsRead: string | null;
}): OrderEventInput => {
  const copy = ARM_COPY[input.arm];
  return {
    orderId: input.orderId,
    // A refusal, not a settlement. The provider moved the money and this order did not record it,
    // so the fold must not add it to `refundedMinor`: `refund_record_refused` is the kind whose arm
    // returns the state unchanged, because it is a fact about the record rather than about the
    // money. It used to be `refund_settled` here, which put the provider's full total into the
    // fold's sum on a row whose own column said a part of it - the log claiming a refund the row
    // denies.
    //
    // The arm that did NOT send money keeps `refund_committed`: there the provider answered and no
    // money moved, so the commitment is real and the fold should carry it. Two arms, two facts, and
    // only the settled one was mislabelled.
    kind: input.refunded ? "refund_record_refused" : "refund_committed",
    actorType: "provider",
    discriminator: `stripe:${input.eventId}:${input.arm}-owned-elsewhere`,
    data: {
      amountMinor: input.amountMinor,
      // What the provider did with the money, in the vocabulary the refusal line reads
      // (`refundNotRecordedLine`): "refunded" is money it sent. The other arm answers "manual" -
      // nothing at the provider moved - and that value is NOT read by the refusal block, because
      // that arm's kind stays `refund_committed` and the block filters on the refusal kind. It is
      // carried anyway so the two arms describe the same fact in the same words, and so a later
      // reader of this event does not have to infer which arm wrote it from the kind.
      // `pending` is deliberately not used on either arm: it means the provider accepted a refund and
      // has not paid it out, which is a third thing neither arm is.
      refundOutcome: input.refunded ? "refunded" : "manual",
      // The two fields `refundRecordRefusalsOf` (`orders.ts:9440`) reads to compose the sentence an
      // admin sees: the reason, and the state that refused the write. With the kind above, this note
      // now renders in the order's refusal block instead of being a settlement nobody could see.
      reason: "settled_elsewhere",
      refusedStatus: input.refundStatusAsRead,
      refundId: input.refundId,
      from: input.from,
      cause: copy.cause,
      // Kept under its own name as well: `replaced-session-refund.spec.ts` finds this note by it,
      // and a rename would move a reader that has nothing to do with the kind.
      refundStatusAsRead: input.refundStatusAsRead,
      note:
        `Stripe refunded ${(input.amountMinor / 100).toFixed(2)} EGP ${copy.session} ` +
        `(refund ${input.refundId ?? "unknown"}), but this order's refund is ` +
        `${input.refundStatusAsRead ?? "unset"}, which a case or another writer owns. ` +
        `The row was left as it is and the provider's refund was recorded here instead.`,
    },
  };
};

/**
 * Record the provider's refund on the order's log, leaving the row's own refund fields alone.
 *
 * Deliberately not swallowed: the row was not written, so the retry that a failed append asks
 * for writes nothing twice - the discriminator names the provider event and the arm. A note
 * that is silently dropped is the same drift, one layer down.
 */
export const noteProviderRefundOwnedElsewhere = async (input: {
  order: any;
  refunded: boolean;
  refundId: string | null;
  eventId: string;
  arm: ProviderCloseArm;
}): Promise<void> => {
  const event = providerRefundOwnedElsewhereNote({
    orderId: input.order.id,
    refunded: input.refunded,
    amountMinor: orderTotalMinor(input.order.total),
    refundId: input.refundId,
    eventId: input.eventId,
    arm: input.arm,
    from: String(input.order.status ?? "unknown"),
    refundStatusAsRead: input.order.refundStatus ?? null,
  });
  await prisma.$transaction((tx: Prisma.TransactionClient) => recordOrderEventOnly(tx, event), {
    maxWait: 5000,
    timeout: 15000,
  });
};

/**
 * The row the claim actually met, for a close that lost it.
 *
 * The order the handler holds was read before the send; a record written between that read and
 * this claim leaves the copy in hand clean, and a note built from it would say nothing. So a
 * refusal asks the row again - and the select carries the figures the detector reads, not the
 * status alone: a row whose refund is a figure with no status is exactly the shape this claim now
 * refuses, and a select without those columns would answer "carries nothing" for it.
 *
 * Read through the ROOT client, not the transaction the claim ran in: a snapshot inside that
 * transaction answers with the row as the claim found it, which is the read that missed the record.
 * It is a read on a refusal path and it changes nothing - but do not "fix" it to `tx`.
 *
 * And it cannot fail the request: this runs on every refused claim, and a throw here would turn a
 * silent refusal into a 500 on a webhook. A failed re-read means no note, which is the behaviour
 * before the note existed - a failure costs the note, not the request.
 */
export const rowTheClaimMet = async (order: any): Promise<any | null> => {
  if (orderCarriesARefundRecord(order)) return order;
  try {
    return await prisma.orders.findUnique({
      where: { id: order.id },
      select: {
        id: true,
        status: true,
        total: true,
        refundStatus: true,
        refundedMinor: true,
        refundSettledMinor: true,
        refundOwedMinor: true,
        // Who wrote the record this row carries, so a caller can tell this run's own close from a
        // case's or a person's - the difference the note turns on.
        refundWriterId: true,
      },
    });
  } catch (error) {
    logger.error(
      `Order ${order.id}: the row could not be re-read after its claim matched nothing, so nothing is noted for it. The row keeps its own figure; this is the pre-note behaviour, not a failure. ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return null;
  }
};
