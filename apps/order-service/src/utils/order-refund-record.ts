import { randomUUID } from "node:crypto";
import { stateOf } from "@packages/utils/refund-in-flight";
import type { Prisma } from "@prisma/client";
// What an order records about a refund, in one place.
//
// Two fields, because two different questions are asked of them: refundStatus
// says what happened to the money, and refundedMinor says how much of the order
// has been committed to a refund. The case decision caps itself at the order
// total minus refundedMinor, so a path that refunds without writing it lets a
// later decision pay the buyer the whole order a second time.
//
// Most paths write both through this function. Two write the pair themselves and
// are filled in by the refund reconciliation job if they miss, so they self-heal:
// the delivery-dispute cancellation and the out-of-stock webhook, both of which
// leave "pending" behind for that job. The Stripe charge.refunded webhook is the
// exception that has to be right first time, because no job revisits an order it
// marks: it writes refundedMinor from charge.amount_refunded directly.

// Two sources, and which reader takes which.
//
// `refundedMinor` on the row and the `refundedMinor` the fold derives from the order's log are not
// two copies of one number, for two reasons that point the same way.
//
// The column is money COMMITTED: it rises when a decision or a payout reserves an amount, and it
// falls when a reservation comes back off - `releaseRefundedMinor` gives one back because the refund
// was refused or failed, a settle takes off the part the provider had already paid inside the
// decision's lifetime, and the chargeback close abandons one the bank made pointless. The fold
// carries the same question beside its own: `committedMinor` is the sum of `refund_committed`
// movements less every `refund_released` movement, while the fold's `refundedMinor` is money that
// MOVED, which only `refund_settled` adds to (the `refund_settled` arm in `order-state.ts`). So the column and the fold's
// `committedMinor` answer the same question and must agree, and the fold's `refundedMinor` answers a
// different one.
//
// Each reader, against the source it takes:
//   - the buyer's status sentence ("X of Y has been refunded") FOLDS the log. It is a sentence
//     about what happened, and a released reservation is not something the buyer was told about.
//   - the buyer's owed figure (committed less settled) takes the COLUMN. It is a figure about now.
//   - the admin's and the seller's refund figures take the COLUMN, for the same reason.
//   - the nightly replay does NOT compare them: it compares refundSettledMinor against the fold,
//     because comparing the column against the fold reported the reservation model as drift
//     (order-events-replay.ts:258-276).
//
// The rule for the next person adding a reader: a figure about now takes the column, a sentence
// about what happened takes the fold. And for the next person adding a writer: every recorder that
// moves the column appends the event describing the move in the same transaction - `refund_committed`
// for a raise, `refund_released` for a lowering, carrying the movement and never the figure it
// leaves - because a column that can go down while its log can only go up leaves every reader of the
// fold reporting more committed than the row holds.

import prisma from "@packages/libs/prisma";
import { orderTotalMinorOf } from "@packages/utils/order-total-minor";
import { unset } from "@packages/libs/mongo/unset";
import { formatEgp } from "@packages/utils/currency";
import { reservationHoldingStatusClause } from "./case-release";
import { isWriteConflict } from "@packages/utils/write-conflict";
import { orderEventKey, recordOrderEventIn, recordOrderEventOnly } from "./order-events";
import { deriveOrderState } from "@packages/utils/order-state";
import type { OrderEventActor } from "@packages/utils/order-state";
import { storedHeadlineEvent } from "./order-headline";
import { readOrderLog, type OrderLogRowsClient } from "./order-log-rows";
import { countedMovementClaim, movementCandidatesByAmount, movementReleasedByFailure, settledRefundMovement } from "@packages/utils/settled-refund-movement";
import type { CountedMovementClaim } from "@packages/utils/settled-refund-movement";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { REFUND_DECIDED_STATES } from "@packages/utils/order-status";

const logger = createLogger("order-service");

/**
 * Say which arm the movement claim answered with, and the entries behind it.
 *
 * The three counting sites act on one arm only - `one`, the one that suppresses the count - so the
 * other three were computed and dropped. That is the shape this whole row is about one layer down: an
 * instrument whose answer nobody reads. `several` and `unproven` are the arms a person has to see,
 * because they are money that may be counted twice and a code that has declined to decide; `none` is
 * the ordinary case and is said at debug, so the arm is on the record without drowning the log.
 *
 * The sentence names the site, the refund ids the caller was asking about, the amount, and - for the
 * two arms a person acts on - the entries themselves, so the reader does not have to go and read the
 * row to know what the code was comparing.
 */
type LoggedDecision = "counted" | "suppressed_by_movement" | "suppressed_by_id_list";

/**
 * What the site did with the money, in the site's own terms.
 *
 * The arm says what the claim found. It does not say what the write did with it: `none` is still
 * suppressed when the row's id lists already hold the refund, and `one` is suppressed by the id list
 * rather than by the movement it matched. The first version of this built the last clause from the
 * arm, so a re-delivered webhook - the refund id already on the row, no movement of that amount to
 * match - said "the money is counted" on a row that counted nothing. That is the sentence this cut
 * exists to remove, one branch further along.
 */
const decidedClause = (decided: LoggedDecision): string => {
  if (decided === "counted") return "the money is counted";
  if (decided === "suppressed_by_id_list") return "the count is suppressed because the row already lists this refund id";
  return "the count is suppressed by the movement match";
};

const capitalised = (clause: string) => `${clause.charAt(0).toUpperCase()}${clause.slice(1)}`;

export const logMovementClaim = (input: {
  where: string;
  orderId: string;
  refundIds?: (string | null | undefined)[] | null;
  amountMinor: number;
  claim: CountedMovementClaim;
  /**
   * What the site actually did with the money, which the claim alone cannot say: a site can suppress for
   * a reason that is not the claim (the allocation refuses a row whose id lists already hold the refund),
   * and a warning that promised the money was counted would then be false. The caller decides, after it
   * has decided, and the sentence is built from that.
   */
  decided: LoggedDecision;
}): void => {
  const ids = (input.refundIds ?? []).filter((id): id is string => typeof id === "string" && id.length > 0);
  const named = ids.length > 0 ? ids.join(", ") : "none";
  if (input.claim.arm === "none") {
    logger.debug(
      `Order ${input.orderId} (${input.where}): no counted movement of ${input.amountMinor} minor units matches refund(s) ${named}, so ${decidedClause(input.decided)}.`,
    );
    return;
  }
  if (input.claim.arm === "one") {
    logger.info(
      `Order ${input.orderId} (${input.where}): refund(s) ${named} at ${input.amountMinor} minor units match one movement already counted on this row (matched by ${input.claim.matchedBy}), so ${decidedClause(input.decided)}.`,
    );
    return;
  }
  const candidates = input.claim.candidates
    .map((entry) => `${entry.amountMinor} landed at ${entry.landedMinor} on ${entry.paymentIntentId ?? "no payment"}`)
    .join("; ");
  const what =
    input.claim.arm === "several"
      ? `${input.claim.candidates.length} movements could be this refund`
      : `a movement this caller cannot judge (${input.claim.why})`;
  const then =
    input.decided === "counted"
      ? "The money is counted, and a person has to say whether it was already counted."
      : `${capitalised(decidedClause(input.decided))}; the entries above are what a person still has to reconcile.`;
  logger.warning(
    `Order ${input.orderId} (${input.where}): refund(s) ${named} at ${input.amountMinor} minor units - ${what}: ${candidates}. ${then}`,
  );
};

export const UNVERIFIED_REFUND_NOTE =
  "The provider could not be read, so we do not know whether this refund went through. Ask the provider again before settling anything by hand.";

// The sweep and paid-order closes enter the same state on different claims. Share the
// column write and dated fact, not the claim: the close appends after its own claim lands.
export const refundUnverifiedTransition = (
  orderId: string,
  discriminator: string,
  amountMinor: number | null,
  at = new Date(),
) => ({
  data: { refundStatus: "unverified", refundNote: UNVERIFIED_REFUND_NOTE },
  event: {
    orderId,
    kind: "refund_unverified",
    actorType: "system",
    discriminator,
    position: "rowVersion",
    at,
    data: { amountMinor },
  } as const,
});

export const hasProviderRefundRefusal = (error: unknown): boolean => {
  const refusal = (error as { providerRefusal?: unknown } | null)?.providerRefusal;
  return refusal === "failed" || refusal === "cancelled";
};

export const appendCloseRefundUnverifiedIn = async (
  tx: Prisma.TransactionClient,
  transition: ReturnType<typeof refundUnverifiedTransition>,
): Promise<void> => {
  const appended = await recordOrderEventOnly(tx, transition.event);
  if (appended.count !== 1) {
    // Roll back the close rather than enter a state whose escalation has no start time.
    throw new Error(`Order ${transition.event.orderId}: could not record unverified refund on close`);
  }
};

/**
 * The order-log side of a refund write: the event that says the money moved.
 *
 * It takes the order's id, the settled marker before and after this write, the order's total in
 * minor units, and the refund ids when the caller has them. It appends one `refund_settled` event
 * whose amount is the marker's increment. The discriminator is the
 * refund's identity when the caller has it, and otherwise the figures this write moved.
 *
 * The append goes through `recordOrderEventOnly`, which writes the event's projection onto the row
 * (`stateProjection`), `lastEventAt` and the row's version, and takes no claim - its where is the
 * row's id. It does not write `refundSettledMinor`: the fold's fields are listed in
 * `OrderStateFields` in `packages/utils/order-state.ts`, and that column is not one of them.
 *
 * The caller calls it inside the transaction that moved the row, and after that move.
 */
export const appendRefundSettledIn = async (
  tx: Prisma.TransactionClient,
  input: {
    orderId: string;
    /** The settled marker before this write. The log sum IS this marker, so the increment is its. */
    markerBeforeMinor: number;
    /** The settled marker after this write: an absolute figure, or the writer's increment shape. */
    markerAfterMinor: number | { increment?: number; set?: number } | null;
    totalMinor: number;
    refundIds?: (string | null | undefined)[] | null;
  },
): Promise<void> => {
  const markerBefore = Math.max(0, Math.round(Number(input.markerBeforeMinor ?? 0)));
  // The marker the write leaves, in either shape `settledMarkerFor` produces: an absolute figure on a
  // markerless row, or an increment on a row that already carries one. Reading it as a number alone
  // turns the increment shape into NaN, which is how this line first failed - the append then wrote
  // an amount nobody could explain rather than refusing.
  const markerAfterInput = (() => {
    const raw: any = input.markerAfterMinor;
    if (typeof raw === "number" && Number.isFinite(raw)) return Math.max(0, Math.round(raw));
    if (raw && typeof raw === "object") {
      if (typeof raw.set === "number") return Math.max(0, Math.round(raw.set));
      if (typeof raw.increment === "number") return Math.max(0, Math.round(markerBefore + raw.increment));
    }
    return markerBefore;
  })();
  // The MARKER's increment, not the column's. `refundSettledMinor` is the projection of the
  // `refund_settled` events, so the amount that takes the log to the column is what the marker
  // moved - the same number `raiseRefundedMinorToTotal` writes as `movedMinor`, and the same one
  // `settledMarkerFor` adds to the marker in this same write. The column's shortfall
  // (`total - refundedMinor`) equals it only on a row whose column and marker already agree, which
  // is why the healthy fixture cannot tell the two apart and a drifted one has to.
  const increment = Math.max(0, markerAfterInput - markerBefore);
  if (increment === 0) return;
  const ids = (input.refundIds ?? []).filter((id): id is string => typeof id === "string" && id.length > 0).sort();
  const markerAfter = markerAfterInput;
  const discriminator =
    ids.length > 0 ? `provider-refund:${ids.join("+")}` : `provider-refund:raise:${increment}:${markerAfter}`;
  // Inside the caller's transaction, and after the caller's own write of the columns.
  await recordOrderEventOnly(tx, {
    orderId: input.orderId,
    kind: "refund_settled",
    actorType: "system",
    actorId: null,
    discriminator,
    at: new Date(),
    data: {
      amountMinor: increment,
      full: input.totalMinor > 0 && markerAfter >= input.totalMinor,
      caseId: null,
      refundKey: ids.length === 1 ? ids[0] : null,
    },
  });
  return;
};

/**
 * A filter term that matches the figure a request read, in both shapes that figure takes:
 * a number, or a column that is absent rather than zero.
 *
 * The difference matters on these rows. `refundSettledMinor` absent and `refundSettledMinor`
 * 0 both price at zero, but a filter that asks for 0 matches only the second, so a write
 * pinned to a figure that was absent would never land and the queue would refuse every
 * settle on a row that had never seen a refund.
 */
export const sameNumberAsRead = (field: string, value: number | null | undefined) => {
  if (value === null || value === undefined) return unset(field);
  // Refused by name rather than coerced. `Number({ increment: 1 })` and `Number("abc")` are both
  // NaN, and a pin of NaN matches nothing: every write running under that claim answers `conflict`
  // with nothing in the answer saying the pin was the problem. The shape test is the one
  // `appendRefundSettledIn` reads the marker with twenty lines above, which is where this shape was
  // first found - the increment form is what this tree writes, so a value test would accept it.
  if (typeof value !== "number" || !Number.isFinite(value)) {
    const shown = typeof value === "object" ? JSON.stringify(value) : String(value);
    throw new Error(`sameNumberAsRead(${field}): a pin has to be a finite number, not ${typeof value} ${shown}`);
  }
  return { [field]: Math.round(value) };
};

/**
 * The where a route writes its refund record with: the status the row was re-read in, and
 * the two figures the record is priced from, each pinned to what that read saw.
 *
 * It is a pure function rather than a document written inline at the call, because the only
 * thing standing between a stale read and a wrong cap is the shape of this where - and a
 * document written inline cannot be walked by optional-column-filters.spec.ts, which is
 * where a bare null on an optional column is caught. The absence of a status is an arm of
 * its own: checkout writes `refundStatus: null` on every order it creates (payment.ts, where
 * the field is set so it exists), so a bare null would match those rows, but the orders
 * created before that write carry the column absent, and Prisma on Mongo does not match a
 * plain null against an absent column (packages/libs/mongo/unset.ts). Both shapes are on
 * this collection, so the clause needs both. The two are one shape to this arm, which is
 * harmless because they price the same: a row absent at the read and null at the write still
 * matches, and both price at zero, so only the zero-versus-not-zero boundary is load-bearing.
 */
export const refundRecordWhere = (input: {
  orderId: string;
  statusAsRead: string | null;
  refundedMinor: number | null;
  refundSettledMinor: number | null;
}): Record<string, any> => ({
  id: input.orderId,
  AND: [
    input.statusAsRead ? { refundStatus: input.statusAsRead } : unset("refundStatus"),
    sameNumberAsRead("refundedMinor", input.refundedMinor),
    sameNumberAsRead("refundSettledMinor", input.refundSettledMinor),
  ],
});

/**
 * An order's total in minor units, the unit the ledger, the provider and a case decision use.
 *
 * One definition, in `packages/utils/order-total-minor.ts`, because three copies of
 * `Math.round(Number(total ?? 0) * 100)` were reading an absent total as zero: `Number(null)` is
 * 0, so the null this column can carry on a legacy row priced as "this order charged nothing" -
 * a claim about money made from a read that carried none. The shared helper answers NaN for
 * anything it cannot price, and the screen, the ledger and this file now agree on that.
 *
 * The name here is the service's spelling of it. A second expression under a second name is what
 * made `case-decision.ts` import this as `orderTotalMinorOf` and read like the fixed helper while
 * doing the old thing.
 */
export const orderTotalMinor = orderTotalMinorOf;

/**
 * The refund fields to write on an order whose full amount was handed back, or
 * is on its way. `refunded` is the provider's answer, not a guess: a refund it
 * accepted but has not settled is "pending", which the reconciliation job keeps
 * checking.
 */
export const refundRecord = (refunded: boolean, total?: number | null) => ({
  refundStatus: refunded ? "refunded" : "pending",
  refundedMinor: orderTotalMinor(total),
  // A settled refund ends the reservation and the story around it: the committed
  // amount a case or the queue held (refundOwedMinor) and the note explaining why
  // the refund was waiting are both about a refund that is no longer waiting, and
  // the note is operator copy that can name a provider error. Left on the row they
  // outlive the refund and read as current on every surface that shows them.
  //
  // Only the settled write clears them. A "pending" row is still in the queue,
  // where refundOwedMinor is the amount a person pays and refundNote is why it is
  // there, so clearing on that arm would change what a settle click pays out.
  ...(refunded ? { refundOwedMinor: null, refundSettledBaseMinor: null, refundNote: null } : {}),
});

/**
 * The states this write refuses to overwrite: money back, the bank's decision about the same money,
 * and a case that has already recorded the amount it is about to pay - the three the refund recorder
 * also refuses to price again (recordRefundFigures, orders.ts).
 *
 * A new literal array, not something read from the recorder. It is written beside the reason for
 * each state so a reader can check it against the recorder by eye; do not read this as "derived
 * from the recorder", because nothing here is. If the recorder's own early return grows a state,
 * this array does not follow it on its own.
 */
export const REFUND_SETTLED_ELSEWHERE = ["refunded", "disputed", "manual_pending"] as const;

/**
 * The refund obligation, written before the send that will try to pay it.
 *
 * Three arms send the refund first and record it after: the replaced-session and
 * seller-unavailable arms of the payment webhook, and the completion-refused arm. Between the send
 * and that record the row still reads clean, and a door that reads only the row sees an unpaid
 * order with nothing owed - the buyer's own cancel is that door, because its claim requires no
 * refundStatus, so a cancel click inside the window closes the row as nothing-was-paid while the
 * money is on its way back. The arm's claim then misses and the refund is never recorded.
 *
 * So the obligation goes down first: pending, with the figure owed. That is not a claim that money
 * moved - `refundRecord(false, total)` says a refund is pending and this much is owed, which is
 * what the sweep selects and what makes a crashed send recoverable rather than lost. The outcome
 * is still written after the send, by the claim that follows it.
 *
 * The guard names only the three states above. A row at `manual` or `unverified` is still a row the
 * recorder would write, so the obligation lands there too: skipping it would leave the window open
 * on exactly the rows a person is being asked to pay, which is the state the cancel door is most
 * expensive on. Claiming such a row is safe rather than destructive because the provider is asked
 * before any send on it - the send carries an idempotency key stable across a redelivery
 * (processRefund.ts, `order-refund-${order.id}`), and the sweep selects `pending` and `unverified`
 * rows and records the provider's own answer instead of sending again. So claiming turns the row
 * into `pending` and the next sweep asks the provider; skipping it would leave the row as it was
 * and the next sweep would ask the provider. Neither loses money, which is why the choice here is
 * about which row state is more useful, not about whether the money is safe.
 *
 * THIS IS A RECORD AND NOT A GATE. None of the three arms consults the ids this returns; the send
 * happens whatever it answers. So the guard has no effect on the money - only on the row it leaves
 * behind - and a reader should not take it for a send guard.
 *
 * Neither `manual` nor `unverified` is reachable from these arms today: both are Cancelled-row
 * states, written inside settlePendingRefund, and the arms select `pending_payment` and `abandoned`
 * rows (orders.ts and shared.ts), so a row carrying either state is outside every arm's selection.
 * An earlier version of this comment claimed the sweep flips a stale pending row to `manual` on a
 * pending_payment row; it does not - the sweep selects Cancelled rows only (order-lifecycle.job.ts)
 * and never sees what this write leaves.
 *
 * `manual_settled` is deliberately absent, not forgotten: it is a case-row state and never an
 * orders.refundStatus, so it falls through harmlessly.
 */
/**
 * The identity of one obligation write, and the only value a provider-side close may claim its own
 * record by.
 *
 * A plain string was the shape until row 3813. Nothing stopped a caller passing an id it had read
 * from a row, an event or another function's argument, and the rule that it must be this run's own
 * mint lived in a comment - which is the same defect as a test that cannot fail, one layer out. The
 * brand is a type: it is minted in one place, returned by the function that writes the record, and
 * required by the claim, so pairing a close with somebody else's identity is a compile error rather
 * than a review note.
 *
 * `unique symbol` rather than a string literal type, because the symbol is not exported: a caller
 * cannot write the brand by hand, and a value from anywhere else has to be cast to become one.
 */
declare const refundWriterBrand: unique symbol;
export type RefundWriterIdentity = string & {
  readonly [refundWriterBrand]: "minted by recordRefundObligation";
};

/**
 * The three figures a refund record can carry.
 *
 * One list, because two expressions of this rule live beside it - the claim that refuses a row
 * carrying one (a Prisma where) and the detector that reads a row to say why it was refused (a
 * plain function in provider-refund-owned-elsewhere) - and two lists become two answers the first
 * time a column is added. `refundStatus` is deliberately absent: it is a free String, so its absent
 * shape needs `unset` and any word at all is a fact, while a figure carries one only above zero.
 */
export const REFUND_RECORD_FIGURES = ["refundedMinor", "refundSettledMinor", "refundOwedMinor"] as const;

/**
 * The clause for "no figure stands on this row".
 *
 * Written as the positive test, not as the negation of one. `{ NOT: { OR: [{ field: { gt: 0 } }] } }`
 * reads as "not a figure above zero" and matches nothing on a row where the column was never
 * written - measured on a replica set: a clean row returned 0 for that shape and 1 for the three-arm
 * form below, which is every order this guard exists to let through. The three arms are the three
 * shapes the collection holds for a column carrying no figure: written null, never written, and
 * written as zero or below.
 */
export const noRefundFigureClause = (): Record<string, any> => ({
  AND: REFUND_RECORD_FIGURES.map((field) => ({
    OR: [{ [field]: null }, { [field]: { isSet: false } }, { [field]: { lte: 0 } }],
  })),
});

/**
 * The clause for "this row carries no refund record at all": no status in either shape the
 * collection holds, and no figure above zero.
 *
 * The status-only version of this was the hole: a row whose `refundOwedMinor` or
 * `refundSettledMinor` stood with no status read as carrying nothing, so the write that followed
 * replaced its figure - and the row then said a different amount had gone back.
 */
export const noRefundRecordClause = (): Record<string, any> => ({
  AND: [unset("refundStatus"), noRefundFigureClause()],
});

export const recordRefundObligation = async (
  db: any,
  orders: {
    id?: string | null;
    status?: string | null;
    total?: number | null;
    /**
     * The figures the caller's read found on this row. They decide whether this write may price the
     * row: see the data below. Not required, because the arms read the whole order and a caller that
     * did not would rather write the record than skip the row.
     */
    refundedMinor?: number | null;
    refundSettledMinor?: number | null;
    refundOwedMinor?: number | null;
  }[],
): Promise<{ claimed: string[]; identity: RefundWriterIdentity }> => {
  // The identity of this write, minted here and handed back to the caller. The close that follows
  // the send claims the row it just marked pending by this value, so the claim can tell its own
  // writer from a case - and from an earlier attempt, because a later run's obligation takes the
  // row over with an identity of its own. Nothing outside this call can assert one: the brand on
  // `RefundWriterIdentity` has no exported symbol, so a string read from a row, an event or another
  // function's argument is a compile error at the claim rather than a convention in this comment.
  const identity = randomUUID() as RefundWriterIdentity;
  const claimed: string[] = [];
  for (const order of orders ?? []) {
    if (!order?.id || !order.status) continue;
    const written = await db.orders.updateMany({
      where: {
        id: order.id,
        status: order.status,
        AND: [
          {
            // No status at all, or any status the record that follows the send would still price.
            // `notIn` alone does not match an absent field on Mongo, so the two absent arms are
            // written out rather than implied.
            OR: [
              { refundStatus: null },
              { refundStatus: { isSet: false } },
              { refundStatus: { notIn: REFUND_SETTLED_ELSEWHERE } },
            ],
          },
        ],
      },
      // The record, except for the figure where the row already carries one.
      //
      // `refundRecord(false, total)` assigns `refundedMinor` the order's whole total. On a row that
      // recorded a part refund, or a committed figure with no status, that restates a partial refund
      // as a complete one - measured on a scratch row: it ended with `refundedMinor: 50000` beside
      // `refundOwedMinor: 50000`, saying at once that the whole order had gone back and that 500.00
      // was still owed. The status is still written, because the window this record exists to close
      // is the cancel door's and that reads the status; the figures are the case's or the person's
      // and this write has no business pricing them.
      data: {
        ...(REFUND_RECORD_FIGURES.some((field) => Number((order as any)[field] ?? 0) > 0)
          ? { refundStatus: "pending" }
          : refundRecord(false, order.total)),
        refundWriterId: identity,
        updatedAt: new Date(),
      },
    });
    if (Number(written?.count ?? 0) > 0) claimed.push(order.id);
  }
  return { claimed, identity };
};

/**
 * The write that lets an order's own status say what happened to its money, when the money a
 * route recorded brought the order to its total.
 *
 * One function because two routes write it - a case decision's own recovery
 * (case-decision.ts) and the admin clear of an unattributed refund (cases.ts) - and the clause
 * they share is the one that must not drift: the figure is pinned to what that transaction just
 * wrote, and the status is written only where no decided state is already there. Two copies of
 * that clause are two answers to one question, and the copy that goes stale is the one nobody
 * reads.
 *
 * The absence arm is not decoration. `refundStatus` is optional on this collection, and Prisma
 * on Mongo does not match a negated literal against an absent column (packages/libs/mongo/unset.ts),
 * so `{ notIn: [...] }` on its own silently misses every order created before checkout wrote the
 * field - which is exactly the population a promotion is for. Both shapes are spelled once here.
 *
 * The value is the caller's own outcome, never a guess: a route whose money is committed but not
 * yet confirmed passes `pending` rather than calling the order refunded. No caller writes a part
 * here, because the seven RefundStatus states have none - `partly_refunded` is a money state
 * folded from the log, not a column value.
 */
export const refundStatusPromotion = (input: {
  orderId: string;
  /** The committed figure the transaction just left on the order. */
  refundedTotalMinor: number;
  /** True when the money is committed and the provider has not confirmed it. */
  pending?: boolean;
}) => ({
  where: {
    id: input.orderId,
    refundedMinor: input.refundedTotalMinor,
    OR: [
      { refundStatus: { notIn: REFUND_DECIDED_STATES } },
      { refundStatus: { isSet: false } },
    ],
  },
  data: { refundStatus: input.pending ? "pending" : "refunded" },
});

/**
 * What one marker write sends, and whether it changed the figure.
 *
 * `data` is spread straight into the caller's write. `moved` is the same answer the stamp is
 * decided on, exposed so a caller can say what it did without recomputing it - and so the rule
 * has one place to be wrong in rather than one per writer.
 */
export type SettledMarkerWrite = {
  data: Record<string, unknown>;
  moved: boolean;
  /**
   * The figure the marker holds after this write - the absolute value on a markerless row, and the
   * increment added to what the row carried otherwise. It is what a caller's claim should name: a
   * re-read answers what the row holds at that moment, which is the same number unless another writer
   * moved the marker in between, and a claim that names another writer's figure is a claim about
   * somebody else's write.
   */
  settledMinor: number;
};

/**
 * What a settled refund writes on the order's settled marker.
 *
 * `refundedMinor` counts money committed; `refundSettledMinor` counts money that actually
 * moved, and it is the figure revenue subtracts. A write that settled `amountMinor` raises
 * the marker by that amount and never to the total: a part refund followed by the rest
 * adds 150 to 150, where assigning the total on the second write would leave 450 settled
 * on a 300 order.
 *
 * A row with no marker was written before the column existed, and it has two cases. If its
 * status already says the refund settled, everything committed on it has moved, and the
 * marker starts at the committed total this write leaves behind - that reproduces the
 * status rule such a row is read by today, so this change does not restate it. If the
 * status says anything else, the only money this write can vouch for is its own, and the
 * marker starts there. A row that also settled an earlier partial before the column
 * existed reads low until the one-off pass, which is stated in the change rather than
 * papered over with a total nothing on the row supports.
 *
 * The marker rises and falls, and every move is a claim on one refund id. A card refund
 * starts as succeeded and can transition to failed minutes later - the sentence that used to
 * sit here said a refund that succeeded does not later read as failed, and that is false for
 * every refund this platform creates, because it configures cards only. So the columns that
 * say which refunds the marker counts (`refundSettledIds`) and which ones the provider
 * reported failed (`refundFailedIds`) are what make a lowering possible without lowering the
 * same refund twice: the raise matches only a row that carries the id in neither list, and
 * the lower (`lowerSettledMarkerForFailedRefund` below) matches only a row that carries it in
 * the settled list.
 *
 * What the two lists cannot do is describe a row written before they existed: its settled
 * list is empty, which reads as "this marker counts refunds I cannot name", so a failure
 * never lowers it. And the marker is briefly too high between the provider failing a refund
 * and the event arriving - minutes, not milliseconds - which the reconciliation sweep is the
 * backstop for. Neither of those is atomicity, and the change says so rather than claiming
 * it.
 *
 * A chargeback is still not this fact: the buyer kept the money and the platform is out it,
 * so the marker stands and chargebackLostMinor is the loss record. And a refund status of
 * "unverified" is a question about the money rather than an answer about it: it may not lower
 * the marker, and neither may the decision or the hand payout that supersedes such a row.
 *
 * A caller must pin `refundSettledMinor` in its own where to the same read it hands here as
 * `currentMarker`. The figure this answers is priced from that read, and on a row that carries
 * no marker the answer is an absolute SET: a marker that rose between the read and the write
 * would be replaced by a figure computed against the value it has already left, and the money
 * in between is un-counted on the column a hand payout is priced from. Pinned to that read, the
 * write matches nothing and the caller's own conflict arm runs instead of overwriting. The
 * increment arm is safe without the pin, because an increment composes with a raise; the
 * markerless arm is not, and the pin is the only thing that separates them.
 */
export const settledMarkerFor = (input: {
  currentMarker: number | null | undefined;
  statusBefore: string | null | undefined;
  amountMovedMinor: number;
  committedTotalAfterMinor: number;
  now: Date;
  /**
   * The provider refunds this raise counts, when the caller knows them.
   *
   * A list rather than one id because a single write can count money from more than one
   * refund: the charge.refunded allocation branch records what the refund list placed on an
   * order, and that list can carry several refunds. Each id is then pulled by its own
   * failure, with that refund's own amount, so a failure of one of them lowers exactly the
   * money that one moved.
   *
   * Optional, and a site that passes none behaves exactly as it did: the three callers whose
   * money a provider refund cannot reverse (the admin clear of an unattributed refund, the
   * hand payout, the hand-payout remainder) have no ids to name and must not invent any.
   */
  refundIds?: string[] | null;
}): SettledMarkerWrite => {
  // The id rides the same write as the figure it describes, and only when that write moved the
  // figure. An id recorded for money this write did not add is the pair drifting apart, and it
  // is not cosmetic: the lowering subtracts the refund's own amount from the marker, so naming a
  // refund on a row whose marker did not grow by it lets a later failure take off money a
  // different writer put there. It also removes the protection a markerless row has - an empty
  // settled list reads as "money I cannot name", and a push on a write that added nothing turns
  // that row into one a failure can lower.
  //
  // The test is the figure this write leaves, not the caller's intent: the increment arm moves
  // by amountMovedMinor, and the markerless arm sets the figure it starts the column at.
  const ids = (input.refundIds ?? []).filter((id): id is string => typeof id === "string" && id.length > 0);
  const markerless = input.currentMarker === null || input.currentMarker === undefined;
  const movedByThisWrite = markerless
    ? input.statusBefore === "refunded"
        ? input.committedTotalAfterMinor
        : input.amountMovedMinor
      : input.amountMovedMinor;
  // One expression, read by both the id claim and the stamp, so the two cannot drift apart: an id
  // that rides a write the stamp declined, or a stamp on a write that claimed no id it moved.
  const moved = Math.round(Number(movedByThisWrite ?? 0)) > 0;
  const idClaim = ids.length > 0 && moved ? { refundSettledIds: { push: ids } } : {};
  // The stamp says when the figure last moved, and nothing else. Two readings of it are
  // self-consistent and the schema settles neither: "when this write last spoke for the money"
  // would stamp a write that added nothing, and "when money last moved" would not. The second is
  // the one that keeps the column honest, because a person or a job answering "when did this
  // refund settle" reads it: a write that moved nothing and advanced it answers later than the
  // fact, which is a wrong date on a money column and the kind no assertion can catch from the
  // figure alone.
  //
  // The test is `moved` above - the same figure the id claim reads, so the two cannot say
  // different things about one write. It is computed here rather than at each writer because the
  // writers cannot see it: each passes a figure it worked out from a row it read, and a rule that
  // lives in ten callers is a rule some of them will eventually get wrong.
  //
  // An absolute set on a markerless row is in that figure too, through `movedByThisWrite`: the
  // marker going from nothing to the committed total is the figure moving. It reads low on one
  // narrow row - a markerless write that starts the column at zero moved no money, and gets no
  // stamp, which is the same answer the id claim gives it.
  const stamp = moved ? { refundSettledAt: input.now } : {};
  if (markerless) {
    const absolute =
      input.statusBefore === "refunded" ? input.committedTotalAfterMinor : input.amountMovedMinor;
    return {
      data: { refundSettledMinor: absolute, ...stamp, ...idClaim },
      moved,
      settledMinor: Math.max(0, Math.round(Number(absolute ?? 0))),
    };
  }
  return {
    data: {
      refundSettledMinor: { increment: input.amountMovedMinor },
      ...stamp,
      ...idClaim,
    },
    moved,
    settledMinor:
      Math.max(0, Math.round(Number(input.currentMarker ?? 0))) +
      Math.max(0, Math.round(Number(input.amountMovedMinor ?? 0))),
  };
};

/**
 * Take one refund's money back off the settled marker, because the provider reported that
 * refund failed.
 *
 * The shape is `releaseRefundedMinor`'s, and for the same reason: the figure is read inside
 * the caller's transaction, the write is a compare-and-set on the value that was read, and a
 * second delivery of the same failure finds nothing to take. What it does NOT do is
 * decrement. A decrement cannot express the floor, and money that was never added must not be
 * subtracted - the tombstone (`refundFailedIds`) is written in the same update as the figure,
 * so the two cannot disagree about which refund this write was about.
 *
 * A row whose settled list does not carry the id is refused with `nothing_to_release`, which
 * covers three different truths the caller does not need to tell apart: the refund never
 * raised, it was already lowered, or the marker predates the ids and cannot say what it
 * counted. The last one is why an absent list is never treated as "all refunds".
 */
export const lowerSettledMarkerForFailedRefund = async (input: {
  tx: Prisma.TransactionClient;
  orderId: string;
  refundId: string;
  amountMinor: number;
  /**
   * The payment the failing refund belongs to, from the failure event's own refund object. The
   * release needs it for an id-less movement: that entry records the payment it was counted
   * against, and the match is payment plus amount rather than amount alone.
   */
  paymentIntentId?: string | null;
  now?: Date;
}): Promise<
  | { ok: true; settledMinor: number; releasedMinor: number }
  | { ok: false; reason: "nothing_to_release" }
  | {
      ok: false;
      reason: "unidentified_movement";
      candidates: { amountMinor: number; landedMinor: number; paymentIntentId: string | null }[];
    }
  | { ok: false; reason: "conflict" }
> => {
  const fresh = await input.tx.orders.findUnique({
    where: { id: input.orderId },
    select: {
      refundSettledMinor: true,
      refundSettledIds: true,
      refundSettledMovements: true,
      refundFailedIds: true,
      // The drift episodes this order's marker has counted. Read here so a release can take the
      // episode off with the money: the clear's guard refuses an episode it has already counted, so a
      // key left behind after its movement is released refuses every later clear of that same money
      // for ever - and a refused clear leaves the payment drifted, which stops every case on it from
      // deciding.
      refundAttributedDriftKeys: true,
    },
  });
  // No row is not a row with no ids: there is nothing to lower and nothing to tombstone, and a
  // refund whose metadata names a session key rather than an order lands here. Said as the same
  // refusal the caller already handles, so a Stripe retry of it stays a no-op.
  if (!fresh) return { ok: false, reason: "nothing_to_release" };
  const settledIds: string[] = Array.isArray(fresh.refundSettledIds) ? fresh.refundSettledIds : [];
  const movements = Array.isArray((fresh as any).refundSettledMovements) ? (fresh as any).refundSettledMovements : [];
  // The movement this failure releases, matched on what the failure itself brings: the provider's
  // id when the entry carries one, otherwise the single entry of that amount with no id. Several or
  // none is a refusal - two refunds of the same amount on one payment are ordinary, and a release
  // that took the best-looking entry would pull a live movement's name and leave the dead money
  // counted, which is the fault this shape exists to stop one layer down.
  const matched = movementReleasedByFailure({
    movements,
    refundId: input.refundId,
    amountMinor: input.amountMinor,
    paymentIntentId: input.paymentIntentId,
  });
  // A row written before the movements column existed still releases by the provider's id alone:
  // its marker counted that refund and the id is the only name it has. That is the migration rule -
  // an old bare id keeps working exactly as it did, and an old derived string is as unreleasable as
  // it was yesterday, which is no worse than the day before this column.
  const namedInIds = settledIds.includes(input.refundId);
  if (!matched && !namedInIds) {
    // Nothing this arm can identify as the failed movement: no entry carries the provider's id, and
    // no id-less entry of this amount can be proven to be this refund's. The tombstone is still
    // written, because the two lists answer different questions: the movements say what the marker
    // counted, the failed list says which refunds are dead - and a refund the provider failed before
    // it raised must never raise afterwards. Nothing touches the figure.
    //
    // The answer is one of two, and they are different facts rather than one: a movement of this
    // amount may be this failure's and cannot be identified, or there is no movement of that amount
    // at all. A person can act on the first and cannot act on the second, so the first carries the
    // candidates and its own reason; the three harmless truths - never raised, already lowered, a
    // marker that predates the lists - stay on nothing_to_release.
    const candidates = movementCandidatesByAmount({
      movements,
      amountMinor: input.amountMinor,
      // The failure's own figure: an entry answers with the refund's `refundMinor` when it names
      // one, and with what it moved for the entries written before that field existed.
      match: "refund",
    });
    // Its own write, so a redelivery of the failure adds nothing - and the decision is made from the
    // row this transaction read rather than from a where clause, for the reason the raise path above
    // gives in its own words: Prisma's generated "this list does not contain X" filter ANDs the
    // `$in` with a `$ne $$REMOVE` guard, so it excludes every document where the field is absent -
    // which is every row that has never had a failed refund, i.e. the ordinary row. Written that way
    // the tombstone silently never landed, and the raise's own refusal at the top of this function
    // reads this list, so a refund the provider failed could raise the marker afterwards. Measured on
    // @prisma/client 6.10.1 against a replica set on 2026-12-16: field absent, no tombstone; field
    // materialised as [], tombstone written.
    const failedIds: string[] = Array.isArray(fresh.refundFailedIds) ? fresh.refundFailedIds : [];
    if (!failedIds.includes(input.refundId)) {
      await input.tx.orders.updateMany({
        where: { id: input.orderId },
        data: { refundFailedIds: { push: input.refundId }, updatedAt: input.now ?? new Date() },
      });
    }
    if (candidates.length > 0) {
      // A refusal a person has to act on, so it goes on the order's log as well as into the warning
      // the webhook logs: the money is counted and cannot be proven to be this refund's, nothing
      // here releases it, and an admin has to say which entry it was. The kind is the refusal kind -
      // the record was refused - and `reason` is what makes this a different fact from a close that
      // found the refund settled elsewhere; the screen reads the reason, not the kind.
      await recordOrderEventOnly(input.tx, {
        orderId: input.orderId,
        kind: "refund_record_refused",
        actorType: "provider",
        actorId: null,
        // The refund, not the cause. `orderEventKey` is kind + order + discriminator, so a
        // cause-only key would make a second, different unidentified movement on this order find
        // this row and append nothing - the second refund would leave no trace at all.
        discriminator: `stripe:${input.refundId}:unidentified-movement`,
        at: input.now ?? new Date(),
        data: {
          amountMinor: Math.max(0, Math.round(input.amountMinor)),
          refundOutcome: "refunded",
          reason: "unidentified_movement",
          refusedStatus: null,
          refundId: input.refundId,
          paymentIntentId: input.paymentIntentId ?? null,
          // The entries it could not choose between, in the shape the reader guards: the screen can
          // only say what it was told, and the person picking needs the figures.
          candidates: candidates.map((candidate) => ({
            amountMinor: Math.max(0, Math.round(candidate.amountMinor)),
            landedMinor: Math.max(0, Math.round(candidate.landedMinor)),
            paymentIntentId: candidate.paymentIntentId ?? null,
          })),
        },
      });
      return { ok: false, reason: "unidentified_movement", candidates };
    }
    return { ok: false, reason: "nothing_to_release" };
  }
  const marker = Math.max(0, Math.round(Number(fresh?.refundSettledMinor ?? 0)));
  // The money comes off by what the entry moved, not by what the failure says: the entry is what
  // the marker counted, and the two agree except where a case decision recorded a figure the
  // provider never sent. A row with no entry has only the failure's own amount to go on, which is
  // what this arm used before the column existed.
  const releaseAmountMinor = matched ? matched.entry.amountMinor : input.amountMinor;
  const lowered = Math.max(0, marker - Math.max(0, Math.round(releaseAmountMinor)));
  // Exactly the matched entry goes, by position: two entries can carry the same three numbers, and
  // a filter on their contents would take both.
  const remaining = (Array.isArray((fresh as any).refundSettledMovements)
    ? (fresh as any).refundSettledMovements
    : []
  ).filter((_entry: unknown, index: number) => (matched ? index !== matched.index : true));
  // The ids list without the released id. Read here and written as a set, because Prisma's Mongo
  // String[] supports `set` and `push` and not `pull`: the update below threw
  // PrismaClientValidationError with the client's own words, `Unknown argument \`pull\`. Did you
  // mean \`push\`?` (captured from @prisma/client 6.10.1 on 2026-12-16), on every row that still
  // carried an id, so the arm could not release anything and the webhook answered 500.
  //
  // A set is safe under the pins this write already carries, for the reason the movements list
  // above gives: an append that pushes an id is the same write that moves the marker, and the
  // where holds `refundSettledMinor: marker`, so an append landing between this read and this
  // write misses rather than being dropped. The `has` clause pins the same list for the id being
  // released.
  // The drift episode this movement counted, when it counted one. Read off the entry rather than
  // recomputed: the clear that recorded the money is the only writer that knows which episode it
  // was, and the key it wrote is the one the guard will refuse next time.
  //
  // A row whose drift key has no movement behind it - written before the movements column, when the
  // key rode `refundSettledIds` alone - has nothing here to read, so its keys stay exactly where they
  // are. That is today's behaviour, kept deliberately: this release can only drop an identity it can
  // prove is the one the released movement carried, and moving those keys is a backfill rather than a
  // change to this writer.
  const releasedDriftKey = matched?.entry.driftKey ?? null;
  const attributedDriftKeys: string[] = Array.isArray((fresh as any).refundAttributedDriftKeys)
    ? (fresh as any).refundAttributedDriftKeys
    : [];
  const remainingDriftKeys = releasedDriftKey
    ? attributedDriftKeys.filter((key) => key !== releasedDriftKey)
    : attributedDriftKeys;
  // Which list the episode is actually on. The clear writes it to `refundAttributedDriftKeys` and
  // keeps it out of the provider id list on purpose - a drift key is not a refund id, and the failure
  // arm must never try to match one - so a pin that demanded it on `refundSettledIds` could never
  // match a row this deploy wrote, and every release of a drift-attributed refund answered
  // `conflict`. A row written before the list existed keeps its key on `refundSettledIds`, and that
  // copy comes off there.
  const keyOnAttributedList = Boolean(releasedDriftKey && attributedDriftKeys.includes(releasedDriftKey));
  const keyOnLegacyList = Boolean(releasedDriftKey && settledIds.includes(releasedDriftKey));
  // The provider's id and the legacy copy of the episode both come off the same list.
  const remainingIds = settledIds.filter((id) => id !== input.refundId && id !== releasedDriftKey);
  const written = await input.tx.orders.updateMany({
    where: {
      id: input.orderId,
      // The figure read in this transaction. Movements are only ever appended by a write that moves
      // the marker, so this pins the account as well as the number: an append landing in between
      // moves the figure and this write misses rather than dropping the entry it did not see.
      refundSettledMinor: marker,
      ...(namedInIds ? { refundSettledIds: { has: input.refundId } } : {}),
      // A release that only takes a drift key off the legacy list still sets that list, so the same
      // pin applies: the key it is about to remove has to still be there.
      ...(!namedInIds && keyOnLegacyList ? { refundSettledIds: { has: releasedDriftKey } } : {}),
      // And the list this deploy actually writes the episode to. Pinning the wrong list is not a
      // weaker guard, it is a write that can never land: the row carries the key, the where asks for
      // it somewhere it is not, and the release answers `conflict` for ever while the marker stays
      // where it was.
      ...(keyOnAttributedList ? { refundAttributedDriftKeys: { has: releasedDriftKey } } : {}),
    },
    data: {
      refundSettledMinor: lowered,
      ...(matched ? { refundSettledMovements: { set: remaining } } : {}),
      // The provider's own id comes off its list only when it was on it; a movement counted from a
      // figure never was, and pulling an id that is not there would be a claim about a write that
      // did not happen.
      // Written whenever the id was on the list, which now includes the case where the only thing
      // coming off it is a drift key a pre-deploy row kept there.
      ...(namedInIds || keyOnLegacyList ? { refundSettledIds: { set: remainingIds } } : {}),
      ...(keyOnAttributedList ? { refundAttributedDriftKeys: { set: remainingDriftKeys } } : {}),
      refundFailedIds: { push: input.refundId },
      updatedAt: input.now ?? new Date(),
    },
  });
  if ((written?.count ?? 0) === 0) return { ok: false, reason: "conflict" };
  // The movement this write took back off the settled marker, appended here rather than by the
  // webhook that calls it. This function is the recorder: it is what moved the column, so it is what
  // must say so, in the same transaction and only after the write landed - a caller that appended it
  // would leave the next caller free to lower the column and say nothing, which is the defect this
  // arm removes. Two facts go in one event and neither is derivable from the other: the movement,
  // which the fold subtracts, and the id of the refund that failed, which is the only thing that
  // names why.
  //
  // Without it the column goes down while the log can only go up, and `order-events-replay.ts`
  // compares exactly those two - so a release that behaved correctly was reported as a contradiction
  // on every nightly run, for ever.
  await recordOrderEventOnly(input.tx, {
    orderId: input.orderId,
    kind: "refund_unsettled",
    actorType: "system",
    actorId: null,
    // One release per failed refund: a redelivered failure finds this event and appends nothing.
    discriminator: `provider-refund:released:${input.refundId}`,
    at: input.now ?? new Date(),
    data: {
      amountMinor: Math.max(0, Math.round(releaseAmountMinor)),
      refundId: input.refundId,
    },
  });
  // Both figures, because a caller that says what happened has to say what changed to get there:
  // a line that prints only the new marker cannot show an over- or under-release.
  //
  // `releasedMinor` is what the row actually lost, `marker - lowered`, and NOT the amount this call
  // asked to take off. The two differ exactly where the clamp bites - a marker smaller than the
  // entry, which is the disagreement a case decision recording a figure the provider never sent
  // leaves behind - and there the asking figure would make the caller's line report an over-release
  // the row did not have, hiding the one shape that field exists to expose.
  return { ok: true, settledMinor: lowered, releasedMinor: Math.max(0, marker - lowered) };
};

/**
 * How much of an order's committed refund has actually moved.
 *
 * `refundSettledMinor` is the answer and the only column that is: `refundedMinor` counts
 * money committed, and a decision writes the amount it is about to pay before anything
 * leaves. So the marker, and nothing else, is what a reader may treat as settled.
 *
 * The one shape with no marker is a row written before the column existed, and its status
 * is the only evidence on it. That evidence is not this function's invention: it is the
 * rule `settledMarkerFor` above already writes with, where a row whose status says the
 * refund settled gets its whole committed total as the marker, because that is what the
 * status meant when it was the only field there was. This is the rule in one place for the
 * hold decision and for the writer, so the two cannot answer differently about a row neither
 * of them wrote: a missing marker is unknown, and on a status of `refunded` the unknown is
 * the whole committed figure.
 *
 * It is not the rule for every reader of the column. The readers that price a figure from it
 * today are `refundRecordOutcome` in reconciliation-money.ts, and the expiry sweep's own
 * pricing in `settlePendingRefund` in settle-pending-refund.ts, in its day-old branch and its
 * cash branch. They read the raw column and answer 0 for a markerless row. On the statuses
 * they see, 0 is the true answer, so they agree with this function today - and the day this
 * rule widens to another status they keep answering 0 and nothing fails.
 *
 * Three more read it without pricing a figure from it, and none of them is wrong today:
 * `settleManualRefund` in case-decision.ts hands it to caseHandRefundPrice, which answers
 * "unprovable" for a markerless refunded row rather than mispricing it; `decideCase` in the
 * same file takes it as the figure a hand payout has already paid; and `cancelOrderClaim` in
 * order-cancel.ts writes it as a settled base. Named rather than widened: widening a reader
 * changes what a person is shown, which is its own case and its own patch.
 */
export const settledMinorOf = (order: {
  refundSettledMinor?: number | null;
  refundStatus?: string | null;
  refundedMinor?: number | null;
}): number => {
  const marker = order.refundSettledMinor;
  if (marker !== null && marker !== undefined) {
    return Math.max(0, Math.round(Number(marker)));
  }
  if (stateOf(order.refundStatus) === "refunded") {
    return Math.max(0, Math.round(Number(order.refundedMinor ?? 0)));
  }
  return 0;
};

/**
 * The committed column's floor, expressed once.
 *
 * Money that moved is never taken back off this column, and a reservation never leaves the
 * column below it either: the settled marker is what really went back, and a committed figure
 * under it prices a non-refunded row as if that money were still here. `releaseRefundedMinor`
 * and `reservationDelta` are the two movements that meet this floor, from opposite sides.
 */
const atLeastMoved = (candidateMinor: number, movedMinor: number): number =>
  Math.max(Math.round(candidateMinor), Math.round(movedMinor));

/**
 * How much a reservation adds to `refundedMinor`.
 *
 * A reservation is the amount a decision is about to pay, recorded before anything leaves. The
 * column already counts money that arrived, so adding the whole reservation counts again
 * whatever the marker already carries: a provider refund can settle before the decision that
 * reserves it (row 2071), and the order then reads more refunded than ever moved, the shop's
 * revenue subtracts the larger figure, and the cap a later decision reads is short by the same
 * amount.
 *
 * What the marker carries and the column already counts is `min(moved, recorded)`. Everything
 * else in the marker is money the column has not caught up with, and the floor below lifts the
 * column to it rather than leaving it short.
 */
export const reservationDelta = (input: {
  amountMinor: number;
  recordedMinor: number;
  /**
   * The settled marker the row carried when this ran. Null and absent are a population rather
   * than an edge - an order whose refund never settled carries nothing - and the body already
   * prices them as nothing moved, which is what the `?? 0` below says. The signature said
   * `number` until the transaction handle was typed; `recordRefundedMinor` passes
   * `fresh?.refundSettledMinor ?? null` on every call, so the parameter was always nullable and
   * the annotation was the thing that was wrong.
   */
  movedMinor: number | null | undefined;
  /**
   * The settled figure the row recorded when this decision took its base. Money that settled
   * after it arrived toward this commitment; money that settled before it is prior money the
   * column already counts.
   *
   * Absent is a population rather than an edge, and it means nothing to price against - not
   * nothing known. A row whose refund completed clears the base with the cap in the same write
   * (orders.ts:5293, on `refundOutcome === "refunded"`, and the completions at :2534, :6317 and
   * :6482), so the next reservation on that row has no base; the cap writers write base and cap
   * together (orders.ts:2655, :5077, :7404, and the rest of the tree does the same), so a
   * reservation that follows a cap always has one. On those rows the whole amount is added,
   * because absorbing money on a row that cannot say which side it arrived on would
   * under-record what the buyer is owed.
   */
  settledBaseMinor?: number | null;
}): number => {
  const amount = Math.max(0, Math.round(Number(input.amountMinor ?? 0)));
  const recorded = Math.max(0, Math.round(Number(input.recordedMinor ?? 0)));
  const moved = Math.max(0, Math.round(Number(input.movedMinor ?? 0)));
  if (input.settledBaseMinor === null || input.settledBaseMinor === undefined) {
    return atLeastMoved(recorded + amount, moved) - recorded;
  }
  const base = Math.max(0, Math.round(Number(input.settledBaseMinor)));
  // Only money that arrived since the base is inside this commitment; the rest was already
  // counted when it landed, and adding the whole reservation counts it a second time.
  //
  // The `min` is what keeps the delta non-negative, and it is not decoration. The delta is
  // `max(recorded + amount - inside, moved) - recorded`; with `inside <= amount` the first term
  // is never below `recorded`, and where the floor wins, `moved > recorded` is the condition
  // that made it win, so the difference is positive there too. Both branches are therefore at
  // or above zero, and the no-base branch is the same expression with `inside = 0`. A
  // reservation of 10,000 cannot absorb 30,000 of prior arrival: without the `min` this wrote a
  // negative increment and took an earlier decision's outstanding money off the column.
  const insideCommitment = Math.min(amount, Math.max(0, moved - base));
  return atLeastMoved(recorded + amount - insideCommitment, moved) - recorded;
};

/**
 * How much of the money that really moved belongs on `refundedMinor`.
 *
 * The column carries two kinds of figure and only one of them is money that has moved:
 * a decision records the amount it is about to pay as a reservation before anything
 * leaves, and the money then arrives later, from the provider or by hand. When it
 * arrives, the row already counts it - the reservation is that amount - so adding it
 * again counts the same money twice. The order then says more came back than did, the
 * seller's revenue subtracts the larger figure, and the cap a later decision reads
 * (the order total minus `refundedMinor`) is short by the same amount.
 *
 * The row can tell the two cases apart, and this is the fact that separates them: a
 * live commitment covering the money that moved, which is a cap (`refundOwedMinor`)
 * whose base plus settled shows the money inside the decision. On that shape the
 * committed column does not grow, and the part of the movement that falls outside the
 * obligation - if any - is still added, because that part no commitment ever counted.
 *
 * Two fallbacks, both of them today's arithmetic on purpose:
 *
 * - No cap on the row means no commitment, so the add is the only record of the money.
 *   This is every refund on an order that never had a decision.
 * - A cap with no base was written before `refundSettledBaseMinor` existed, and the
 *   obligation it covers cannot be reconstructed from the row. Those rows keep
 *   adding, because a wrong absorption under-records money that really left.
 */
export const committedRefundDelta = (input: {
  movedMinor: number;
  owedMinor: number | null | undefined;
  settledBaseMinor: number | null | undefined;
  settledBeforeMinor: number | null | undefined;
}): { committedMinor: number; insideCommitmentMinor: number } => {
  const moved = Math.max(0, Math.round(Number(input.movedMinor ?? 0)));
  const owed = Math.max(0, Math.round(Number(input.owedMinor ?? 0)));
  if (moved === 0 || owed === 0) return { committedMinor: moved, insideCommitmentMinor: 0 };
  if (input.settledBaseMinor === null || input.settledBaseMinor === undefined) {
    return { committedMinor: moved, insideCommitmentMinor: 0 };
  }
  // What the decision committed: the money already settled when it was taken, plus the
  // cap. What is left of it is the room this movement can occupy.
  const obligation = Math.max(0, Math.round(Number(input.settledBaseMinor))) + owed;
  const settledBefore = Math.max(0, Math.round(Number(input.settledBeforeMinor ?? 0)));
  const room = Math.max(0, obligation - settledBefore);
  const inside = Math.min(moved, room);
  return { committedMinor: moved - inside, insideCommitmentMinor: inside };
};

/**
 * `refundedMinor` has exactly one writer shape, and this is it.
 *
 * The column is a running total, and three callers add to it: a case decision, a
 * case's manual clear, and the webhook. Reading it, computing a sum and assigning
 * that sum back loses whatever another caller wrote in between, and the cap then
 * rises by that amount so the money can be paid a second time. On a card refund
 * the gap is a network round trip to Stripe, which is a long time to hold a stale
 * number.
 *
 * So: read inside the caller's transaction, check the cap against what was read,
 * and add with an increment guarded on the value that was read. A guard that
 * matches nothing means someone else wrote first; the caller's retry re-reads and
 * adds to the fresh value instead of overwriting it.
 */
export type RefundedMinorOutcome =
  | {
      ok: true;
      refundedTotal: number;
      overTotal: boolean;
      /**
       * The commitment this call's amount called for, before the column's own ceiling.
       *
       * Carried because the cap made the note that reports an overshoot name the wrong number: it
       * printed `refundedTotal`, which on a capped write IS the order's total, so a decision that
       * took the order past its total read "80000 minor units is recorded against an order worth
       * 80000" - the claim survived and the figure that demonstrated it did not.
       */
      committedRawMinor: number;
      /**
       * How much of this refund went past the order's total: money that went back over the order's
       * own value. Priced from the commitment the amount called for rather than from what the column
       * could take, so the note says how much of the money is past the total rather than how much of
       * it the column had room for.
       */
      pastTotalMinor: number;
    }
  | {
      ok: false;
      /**
       * The money this refund would record is already on the row, counted as a movement that carries
       * no provider id. Its own reason rather than `conflict`: a conflict means the row moved under
       * the write and a person has to price it again, and this means the opposite - the row did not
       * move, nothing is owed, and no alert belongs on it.
       */
      reason: "nothing_left" | "amount_above_total" | "conflict" | "already_counted";
      alreadyRefunded: number;
      remaining: number;
    };

export const recordRefundedMinor = async (input: {
  tx: Prisma.TransactionClient;
  orderId: string;
  amountMinor: number;
  orderTotalMinor: number;
  /**
   * True when the money has already left, as it has for a decision whose provider
   * call happened before the transaction. The refund is then recorded whatever the
   * total says, because refusing to write it would leave real money unrecorded and
   * payable again; `overTotal` says it went past the order, for the caller to log.
   */
  moneyMoved?: boolean;
  /**
   * Whether the money actually left, when that is a different question from `moneyMoved`.
   *
   * `moneyMoved` answers what the cap needs: the refund exists and the order is owed it, which is
   * true of a provider refund the provider has accepted and not paid out. The settled marker is
   * the figure every hand payout is priced against, so it answers a narrower question - the money
   * left - and a caller that can tell the two apart says so here. Absent, it follows `moneyMoved`,
   * which is what every other caller means by it.
   */
  moneySettled?: boolean;
  /**
   * The provider refund this record counts, when the caller holds one. The case decision passes
   * the provider's own handle for the refund it just asked for; a manual clear and a cash
   * reservation have no provider refund behind them and pass nothing, because naming one would
   * record an identity that nothing else on the row could match.
   */
  refundId?: string | null;
  /**
   * The payment that refund sits on, when the caller holds it. It is the second half of the proof
   * that money already on the row is this refund's: an id-less movement records the payment it was
   * counted against, and the amount alone cannot separate two orders for the same figure with one
   * refunded. A caller that does not bring it is told the match is unproven rather than told there
   * is no movement - see countedMovementClaim.
   */
  paymentIntentId?: string | null;
}): Promise<RefundedMinorOutcome> => {
  const fresh = await input.tx.orders.findUnique({
    where: { id: input.orderId },
    select: {
      refundedMinor: true,
      refundStatus: true,
      refundSettledMinor: true,
      // The commitment, and the base its cap was measured from: what decides whether the
      // money about to be recorded is already counted here. See committedRefundDelta.
      refundOwedMinor: true,
      refundSettledBaseMinor: true,
      // The two id lists, so the claim below is decided from this row rather than in the where:
      // Prisma cannot say "this list does not contain X" against a document whose list field is
      // absent, and an omitted String[] is absent, not empty, which is most rows.
      refundSettledIds: true,
      refundFailedIds: true,
      // And the movements, because an id-less movement is in neither list. A case that clears an
      // unattributed refund records that money as a movement with no refund id and puts its drift
      // key in a list of episodes, so a provider refund of the same money matched nothing here and
      // was counted a second time: 5,000 became 10,000 on a 5,000 order.
      refundSettledMovements: true,
    },
  });
  const alreadyRefunded = Math.max(0, Math.round(Number(fresh?.refundedMinor ?? 0)));
  const remaining = Math.max(0, input.orderTotalMinor - alreadyRefunded);
  // An id already counted, or already reported failed by the provider, must not be counted
  // again. The settled half is belt-and-braces - the allocation plan already excludes ids the
  // marker holds - but the failed half is live: nothing else on this path reads refundFailedIds,
  // so without this a refund the provider failed could be counted by a later charge.refunded.
  if (input.refundId) {
    const settledIds: string[] = Array.isArray((fresh as any)?.refundSettledIds) ? (fresh as any).refundSettledIds : [];
    const failedIds: string[] = Array.isArray((fresh as any)?.refundFailedIds) ? (fresh as any).refundFailedIds : [];
    if (settledIds.includes(input.refundId) || failedIds.includes(input.refundId)) {
      return { ok: false, reason: "conflict", alreadyRefunded, remaining };
    }
    // The lists cannot name an id-less movement, and this is the arm that could count one twice.
    // Only the proven match suppresses - one id-less movement of this amount on this payment - so
    // zero, several or a caller with no payment all leave the count to proceed. Refusing here would
    // mean not recording money that moved, which is the worse direction on the counting arm; the
    // release arm keeps its refusal, where the money points the other way.
    const claim = countedMovementClaim({
      movements: (fresh as any)?.refundSettledMovements,
      refundId: input.refundId,
      amountMinor: input.amountMinor,
      totalMinor: input.orderTotalMinor,
      markerMinor: Math.max(0, Math.round(Number(fresh?.refundSettledMinor ?? 0))),
      paymentIntentId: input.paymentIntentId ?? null,
    });
    logMovementClaim({
      where: "recordRefundedMinor",
      orderId: input.orderId,
      refundIds: [input.refundId],
      amountMinor: input.amountMinor,
      claim,
      decided: claim.arm === "one" ? "suppressed_by_movement" : "counted",
    });
    if (claim.arm === "one") {
      return { ok: false, reason: "already_counted", alreadyRefunded, remaining };
    }
  }
  // Money that arrived against a commitment the row already carries is already in
  // `refundedMinor`. Only what falls outside it is added; the settled marker below still
  // rises by everything that moved, because all of it moved.
  // Destructured on purpose, and the reason is the guard rather than taste: the lowering-write
  // scan reads this write's value and cannot follow a destructured call, so the site is named
  // in its completeness list instead of being silently judged a raiser. What proves the figure
  // non-negative is the `min` inside reservationDelta and the case that walks it, not this
  // expression.
  const { committedMinor: committedMinorRaw } = input.moneyMoved
    ? committedRefundDelta({
        movedMinor: input.amountMinor,
        owedMinor: fresh?.refundOwedMinor ?? null,
        settledBaseMinor: fresh?.refundSettledBaseMinor ?? null,
        settledBeforeMinor: fresh?.refundSettledMinor ?? null,
      })
    : {
        // A reservation adds only what the marker does not already carry: the whole amount
        // was the double count row 2071 names.
        committedMinor: reservationDelta({
          amountMinor: input.amountMinor,
          recordedMinor: alreadyRefunded,
          movedMinor: fresh?.refundSettledMinor ?? null,
          settledBaseMinor: fresh?.refundSettledBaseMinor ?? null,
        }),
      };
  // Whether this refund took the order past its total. Computed from the figure the commitment
  // calls for, before the column's own ceiling below, because the excess is a fact about the money
  // and not about the column.
  const overTotal = alreadyRefunded + committedMinorRaw > input.orderTotalMinor;
  // The column never passes the order's total, so the figure written is the commitment capped at the
  // room left. Money beyond the total is real and is recorded where it belongs - `overTotal` here,
  // and the caller's own warning and `refund_over_total` case event - but `refundedMinor` means money
  // returned against this order's value, and money past the total is not that. A column above the
  // total is also the one state the raise cannot reconcile: its append is bounded by the total and
  // the column is not, so the log and the column could never meet again.
  const committedMinor = Math.min(committedMinorRaw, remaining);

  // A clear that adds nothing is only unmarking the order: an increment of zero is
  // a no-op, so there is no amount to cap. Refusing it with "already refunded in
  // full" answers a question nobody asked, because the admin is not refunding
  // anything here.
  if (input.amountMinor === 0) {
    return {
      ok: true,
      refundedTotal: alreadyRefunded,
      overTotal: false,
      committedRawMinor: 0,
      pastTotalMinor: 0,
    };
  }

  if (!input.moneyMoved) {
    if (remaining <= 0) {
      return { ok: false, reason: "nothing_left", alreadyRefunded, remaining };
    }
    if (input.amountMinor > remaining) {
      return { ok: false, reason: "amount_above_total", alreadyRefunded, remaining };
    }
  }

  // Prisma on Mongo does not match a plain null against a field that was never
  // set, so an order with no amount on record needs its own arm.
  const unset = fresh?.refundedMinor === null || fresh?.refundedMinor === undefined;
  const written = await input.tx.orders.updateMany({
    where: {
      id: input.orderId,
      ...(unset
        ? { OR: [{ refundedMinor: null }, { refundedMinor: { isSet: false } }] }
        : { refundedMinor: alreadyRefunded }),
      // The marker, pinned to the figure this transaction read, on EVERY path that reaches this
      // write. It is not conditional on this write carrying the marker, and an earlier version of
      // this comment said it was: every path here prices its committed figure from
      // `fresh?.refundSettledMinor` - `committedRefundDelta`'s `settledBeforeMinor` on the
      // moneyMoved arm, `reservationDelta`'s `movedMinor` on the other - so a marker that rose in
      // the window makes both figures stale, whether or not the marker itself is written. Measured
      // on the pending-decision shape (`moneyMoved: true, moneySettled: false`) with the marker
      // raised 0 to 20000 inside the window: unpinned, the call answers ok and 5000 of committed
      // money is never counted.
      //
      // A top-level AND beside the OR above, not inside it: `sameNumberAsRead` answers an absent
      // marker with its own `{ OR: [...] }`, and a second top-level OR key would replace the first
      // rather than merge with it - the committed-figure arm would disappear on exactly the rows
      // whose marker is null, which are the ones this pin exists for. That composition is carried
      // by the "keeps the committed-figure arm" case, not by this paragraph.
      AND: [sameNumberAsRead("refundSettledMinor", fresh?.refundSettledMinor)],
      // No id clause: the claim is decided above, from the row this transaction read.
    },
    data: {
      // An increment, never an assignment: it can only add to what the order has
      // already refunded, whoever else is writing.
      refundedMinor: unset ? committedMinor : { increment: committedMinor },
      // The settled marker rides this same guarded write, under this same condition: a
      // refund that moved and a refund that was only committed differ by this field and
      // by nothing else, so writing them apart is how they drift.
      ...((input.moneySettled ?? input.moneyMoved)
        ? settledMarkerFor({
            currentMarker: fresh?.refundSettledMinor ?? null,
            statusBefore: fresh?.refundStatus ?? null,
            amountMovedMinor: input.amountMinor,
            committedTotalAfterMinor: alreadyRefunded + committedMinor,
            now: new Date(),
            refundIds: input.refundId ? [input.refundId] : undefined,
          }).data
        : {}),
      updatedAt: new Date(),
    },
  });
  if (written?.count === 0) {
    return { ok: false, reason: "conflict", alreadyRefunded, remaining };
  }
  return {
    ok: true,
    refundedTotal: alreadyRefunded + committedMinor,
    overTotal,
    committedRawMinor: committedMinorRaw,
    // The figure the caller's own note has to name. The column stops at the total now, so a note
    // that prints the column reports a number that no longer demonstrates the overshoot it claims;
    // this one is priced from what the commitment called for.
    pastTotalMinor: Math.max(0, alreadyRefunded + committedMinorRaw - input.orderTotalMinor),
  };
};

/**
 * Append the movement a writer made to an order's committed refund figure, in that writer's own
 * transaction.
 *
 * The column and the fold are two accounts of one figure: `orders.refundedMinor` is money
 * committed, and the fold's `committedMinor` is the sum of `refund_committed` movements less every
 * `refund_released` movement. A writer that moves the column and appends nothing leaves the fold
 * reporting a figure the row does not hold - more committed after a release, less after a raise -
 * and a later decision capped against the log then reserves against money already released.
 *
 * The direction is the movement's and not the site's, because four of the writers that lower the
 * column can also raise it: the settle's clamp at what moved sets the figure UP to the marker when
 * the marker already stands above the reservation, and the chargeback close's abandoned arm assigns
 * the marker whether it is above or below. A caller therefore hands over what it moved - `after`
 * minus `before`, in the direction the column went - and this picks the kind.
 *
 * A movement of zero appends nothing: nothing moved, and an event saying so would be a fact the
 * row does not carry.
 */
export const recordRefundMovementIn = async (input: {
  tx: Prisma.TransactionClient;
  orderId: string;
  movementMinor: number;
  discriminator: string;
  actorType: OrderEventActor;
  actorId?: string | null;
}): Promise<void> => {
  const movement = Math.round(Number(input.movementMinor));
  if (!Number.isFinite(movement) || movement === 0) return;
  await recordOrderEventOnly(input.tx, {
    orderId: input.orderId,
    kind: movement > 0 ? "refund_committed" : "refund_released",
    actorType: input.actorType,
    actorId: input.actorId ?? null,
    discriminator: input.discriminator,
    data: { amountMinor: Math.abs(movement) },
  });
};

/**
 * Give a reservation back, when the payout it was made for never happens.
 *
 * A decision records what it is about to refund before the money moves, so the cap
 * is right at decision time. If that payout is cancelled or fails, the record has
 * to come back off or the order can never refund that amount again. The decrement
 * is guarded so it cannot take the field below zero and cannot be applied twice: a
 * second release for the same money finds nothing to take and reports that, which
 * is what makes it idempotent.
 */
export const releaseRefundedMinor = async (input: {
  tx: Prisma.TransactionClient;
  orderId: string;
  amountMinor: number;
  /** What makes the release one fact rather than two: the decision, close or case it belongs to. */
  discriminator: string;
  /** Who the release belongs to. The two callers are admin routes, and the log says so. */
  actorType: OrderEventActor;
  actorId?: string | null;
}): Promise<
  // What the column moved by, in the column's own direction: negative when the reservation came
  // off, positive in the one case the floor raises the figure to the marker. Signed because the
  // log carries a signed fact - a `refund_released` for a fall and a `refund_committed` for a rise -
  // and a caller that read only "how much came off" would have to re-derive the direction from a
  // figure it does not have.
  | { ok: true; refundedTotal: number; movementMinor: number }
  // `recordedMinor` is the figure the order carried when the release found less than it was asked
  // to take off. It travels with the refusal because it is the only evidence of what the row
  // actually holds, and the caller's sentence is read by a person deciding whether there is a hold
  // to release: a refusal that says only "nothing to release" leaves them to guess between a row
  // that was already released and a row that never held the amount.
  | { ok: false; reason: "nothing_to_release"; recordedMinor: number }
  // No row to read. It used to arrive as `nothing_to_release` with a recorded figure of zero, which
  // is a statement about a row that does not exist: a caller building a sentence from it says the
  // order records nothing, when the truth is that the order could not be read at all. Orders are
  // soft-deleted so this is rare, and it is the one state a figure-carrying sentence would lie in.
  | { ok: false; reason: "order_missing" }
  // The status the release read, so the caller's refusal can name it: the write below is a
  // compare-and-set on that status, and a conflict means the row is not in a state a
  // reservation sits in. That status is the whole of the condition - the figure half compares
  // the Int it read with the integer it rounds to, so through Prisma that half cannot miss.
  | { ok: false; reason: "conflict"; refundStatus: string | null }
> => {
  // The settled marker is read here, though it is still not written: the premise this comment
  // used to state - "a released reservation is money that never moved" - is only true while
  // nothing settled inside the decision's lifetime. Provider money can settle part of the same
  // obligation before the payout is cancelled: the decision records the whole amount as
  // committed, the provider's refund raises `refundSettledMinor`, and the reservation then
  // contains money that moved. Releasing the whole reservation would take the committed figure
  // below the money that actually went back, which reads as an overstatement of revenue on
  // every reader that prices a non-refunded row from this column.
  const fresh = await input.tx.orders.findUnique({
    where: { id: input.orderId },
    // The status as well as the figures: the clause below is built from the status, so the
    // write is a compare-and-set on the state it read (row 2035), and the marker is in the
    // where so a settle landing between this read and the write cannot be floored against a
    // stale number.
    select: { refundedMinor: true, refundStatus: true, refundSettledMinor: true },
  });
  if (!fresh) return { ok: false, reason: "order_missing" };
  const recorded = Math.max(0, Math.round(Number(fresh?.refundedMinor ?? 0)));
  if (recorded < input.amountMinor) return { ok: false, reason: "nothing_to_release", recordedMinor: recorded };
  // What the release may not go below: money that moved is not releasable.
  const movedMinor = Math.max(0, Math.round(Number(fresh?.refundSettledMinor ?? 0)));
  // The same floor a reservation meets, from the other side: money that moved is not
  // releasable. It is written inline here rather than through `atLeastMoved` because the
  // lowering-write guard reads this expression and cannot follow a helper call
  // (refunded-minor-lowering-writes.spec.ts), and a floor the guard cannot read is a floor
  // nobody checks. The two expressions are the same rule; teaching the guard to follow the
  // helper is its own cut.
  const nextTotal = Math.max(recorded - input.amountMinor, movedMinor);
  // Row 2035: the same status clause the two inline releases in case-decision.ts carry, so
  // the helper cannot be the way around it. Both of its callers release a reservation on a
  // row whose refund status is `manual_pending` - the reopen in cases.ts, which requires the
  // case to be `manual_pending` before it releases, and the lost-chargeback close in
  // reconciliation.ts, whose reservation arm runs only on that state - so no caller needs a
  // state outside the set.
  // Routed through the one writer, which is where the figure's floor lives now. Required lazily
  // rather than imported at the top: this module builds the Prisma client at load, and the writer
  // imports `sameNumberAsRead` from here, so a top-level import would make the cycle resolve
  // against a half-initialised module. Same pattern as `providerRefundWrite` in
  // reconciliation-refund-write.ts.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { writeRefundedMinor } = require("./refunded-minor-write") as typeof import("./refunded-minor-write");
  const written = await writeRefundedMinor({
    tx: input.tx,
    orderId: input.orderId,
    // The figure this release was priced from, moved out of the where and into the writer's own
    // claim; the marker it was floored against is the writer's pin, and `atLeastMinor` is that
    // marker as `whole()` reads it.
    expectMinor: recorded,
    where: { refundStatus: reservationHoldingStatusClause(fresh?.refundStatus) },
    value: nextTotal,
    atLeastMinor: movedMinor,
    data: { updatedAt: new Date() },
  });
  // A conflict can only be the status arm in practice. The figure arm compares an Int with the
  // integer it rounds to, so it misses only for a stored value that is not a whole number -
  // and through Prisma that row cannot be written at all: a raw insert of 3000.5 is data
  // corruption, not a state this app produces. That is why the caller's sentence names the
  // status the row carries and not the figure, and why the figure is not added to this return.
  if (!written.ok) return { ok: false, reason: "conflict", refundStatus: fresh?.refundStatus ?? null };
  // What actually came off, which is not always what the caller asked for: the floor above keeps
  // money that moved on the row, so a release larger than the difference between the reservation and
  // the marker releases only the difference. The log carries the movement for the same reason
  // `refund_committed` does after the sweep's own fix - the fold sums movements, so an event
  // carrying `nextTotal` would be added to the commitments before it and state a figure nobody wrote.
  const movementMinor = nextTotal - recorded;
  // In the caller's transaction, after the write it describes: the append's own claim is the
  // release's compare-and-set above, and the movement writer is the one for a caller that has
  // already moved the row's columns. A second attempt under the same key finds the row and appends
  // nothing, which is why the key names the decision rather than the attempt.
  await recordRefundMovementIn({
    tx: input.tx,
    orderId: input.orderId,
    movementMinor,
    discriminator: input.discriminator,
    actorType: input.actorType,
    actorId: input.actorId,
  });
  return { ok: true, refundedTotal: nextTotal, movementMinor };
};

/**
 * Raise an order's refunded amount to at least its total, and never lower it.
 *
 * Two places that record "the provider has refunded this order" used to write
 * `Math.max(<amount read before a provider round trip>, total)` as an absolute
 * value. That number is not what the row holds: a case decision records what the
 * provider actually paid, which can be more than the order's own total, so an
 * absolute write computed from an older read takes the record down to the total -
 * and the order then reads as less refunded than the money that moved, which is
 * the number the next refund decision caps itself at.
 *
 * This reads the field inside the caller's transaction and adds only the
 * difference, guarded on the value it read and on whatever else the caller needs
 * held still (its status). A row that moved meanwhile loses the match and reports
 * a conflict, and the caller decides; nothing here can lower the field, because
 * the write is an increment or, on a row with no amount yet, the first value.
 *
 * A caller's guard and this helper's own condition are ANDed as two complete
 * objects, never merged as sibling keys: a guard that carries its own `OR` (the
 * absent-field arm a null status needs) is silently overwritten by the amount's
 * own `OR` otherwise, and the guard then matches nothing while every test stays
 * green. That is the shape this helper shipped with for one commit, which is why
 * the merge below builds one object per condition and ANDs them.
 */
/**
 * Whether a raise's miss is one nobody has to price.
 *
 * The three benign shapes are the ones where the money is already on the row and this call found
 * out rather than added it. The two that are not are money a person has to look at: a refund the
 * provider failed that this arm would count again, and a row that moved with nothing recording the
 * money. Every caller asks this rather than listing the reasons itself, so a sixth reason is a
 * compile error at each site instead of a silent extra alert or a silent extra silence.
 */
/**
 * Take the bank's part off a committed refund, on a lost chargeback where the bank took less than
 * the row had already promised.
 *
 * The buyer was given part of this payment directly by their bank. The row's commitment still
 * carries the whole of it, so every reader that prices a remainder from the commitment overstates
 * what is still owed by exactly the bank's part, and a payout of the remainder would send money the
 * buyer already has. What comes off is the MOVEMENT - the figure the bank took - and not the figure
 * left behind, because the fold sums movements: a release of the wrong one leaves a commitment the
 * row does not hold.
 *
 * Three rules, and the first two are the caller's and the writer's as they are everywhere else:
 *
 *   - `committedMinor` is the figure this release was priced from and is pinned into the write
 *     (`expectMinor`), so a second click matches nothing and its own conflict arm runs instead of
 *     releasing the same money twice.
 *   - The write cannot cross the settled marker (`atLeastMinor`), because money that actually moved
 *     is not releasable whatever the commitment says.
 *   - A loss at or above the commitment releases nothing. That is the close arm - the bank took the
 *     whole of what the row promised, so there is no remainder to protect - and a movement of zero
 *     would say something came off a commitment that is entirely the bank's.
 *
 * The settled marker is deliberately not touched: a chargeback is not this platform's refund, the
 * marker is what stops the same money being paid twice, and `chargebackLostMinor` is the loss
 * record. This function moves one column and appends one movement, and nothing else.
 */
export const releaseChargebackLossFromCommitment = async (input: {
  tx: Prisma.TransactionClient;
  orderId: string;
  /** What the bank returned directly: the movement, never the figure it leaves. */
  lossMinor: number;
  /** The committed figure this release was priced from, pinned into the write. */
  committedMinor: number;
  /** The row's settled marker as `whole()` reads it: the floor no lowering may cross. */
  settledMinor: number;
  discriminator: string;
  actorType: OrderEventActor;
  actorId?: string | null;
}): Promise<{ ok: true; releasedMinor: number } | { ok: false; reason: "order_missing" | "conflict" }> => {
  const loss = Math.max(0, Math.round(Number(input.lossMinor)));
  const committed = Math.max(0, Math.round(Number(input.committedMinor)));
  const released = loss < committed ? loss : 0;
  if (released === 0) return { ok: true, releasedMinor: 0 };
  // Required lazily for the reason `releaseRefundedMinor` states: this module builds the Prisma
  // client at load and the writer imports from here, so a top-level import resolves against a
  // half-initialised module.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { writeRefundedMinor } = require("./refunded-minor-write") as typeof import("./refunded-minor-write");
  const written = await writeRefundedMinor({
    tx: input.tx,
    orderId: input.orderId,
    expectMinor: committed,
    value: committed - released,
    atLeastMinor: Math.max(0, Math.round(Number(input.settledMinor))),
    data: { updatedAt: new Date() },
  });
  if (!written.ok) return { ok: false, reason: written.reason === "order_missing" ? "order_missing" : "conflict" };
  await recordRefundMovementIn({
    tx: input.tx,
    orderId: input.orderId,
    // Negative: the column came down, and the fold reads the sign to pick `refund_released`.
    movementMinor: -released,
    discriminator: input.discriminator,
    actorType: input.actorType,
    actorId: input.actorId ?? null,
  });
  return { ok: true, releasedMinor: released };
};

/**
 * The refund figure the order's own log folds to, read inside the caller's transaction.
 *
 * The same fold the replay compares against `orders.refundSettledMinor`, so the raise and the replay
 * cannot disagree about whether the log has named a figure. Both id types are read (see
 * order-log-rows.ts): half a log answers with the state the order had before the refund.
 */
const logRefundedMinorIn = async (client: any, orderId: string): Promise<number> => {
  const events = await readOrderLog(client as OrderLogRowsClient, orderId);
  const derived = deriveOrderState(events.map(storedHeadlineEvent));
  return Math.max(0, Math.round(Number((derived as any)?.refundedMinor ?? 0)));
};

/**
 * The five answers, as one list and one type.
 *
 * The predicate below used to take a plain `string` and answer with a chain of comparisons, and the
 * union at the raise's return was written inline. That reads exhaustive and is not: a sixth reason
 * added to the union compiles everywhere, falls through the chain as `false`, and silently takes the
 * alerting branch - which is the default this row exists to close. Typing the parameter as this
 * union makes a sixth reason a compile error at every call site, and the record below makes it one
 * here as well. The tree already uses this shape for `REFUND_MANUAL_REASONS` in processRefund.ts.
 */
export const REFUND_RAISE_MISSES = [
  "already_counted",
  "already_settled",
  "settled_elsewhere",
  "already_failed",
  "conflict",
] as const;

export type RefundRaiseMiss = (typeof REFUND_RAISE_MISSES)[number];

/**
 * Which of the five a person has to price. A `Record` over the union rather than a chain, so the
 * list and this table cannot drift: a reason added to the list above without an entry here is a
 * missing-property error, and an entry for a reason not in the list is an excess-property error.
 *
 * The first three are the shapes where the money is already on the row and this call found out
 * rather than added it. The last two are money a person has to look at.
 */
const BENIGN_RAISE_MISSES: Record<RefundRaiseMiss, boolean> = {
  already_counted: true,
  already_settled: true,
  settled_elsewhere: true,
  already_failed: false,
  conflict: false,
};

export const isBenignRaiseMiss = (reason: RefundRaiseMiss): boolean => BENIGN_RAISE_MISSES[reason];

/**
 * What the column's ceiling means here, stated because this function leaned on it without saying so.
 *
 * The movement is priced from the MARKER and the order's total, never from the column's shortfall, so
 * a row whose column is already past the total still records the money its marker can account for
 * rather than appending a negative or nothing. Its column is left where it is: there is nothing to add
 * to a column that is already over, and the column is pinned to the value this read saw.
 *
 * That leaves the overshoot in place - the log reaches the total and the column stays above it, so the
 * two still disagree by the excess, which has no movement behind it. This function cannot close that
 * without recording money that never moved, so preventing it belongs to the writer that put the column
 * over. Refusing the raise instead was measured and rejected: the settle path reaches this function on
 * exactly that row and answers a person with the money that went back, and a refusal there turns a
 * recorded payout into an error.
 */
export const raiseRefundedMinorToTotal = async (input: {
  tx: Prisma.TransactionClient;
  orderId: string;
  totalMinor: number;
  /** Extra conditions that must still hold, such as the status the caller read. */
  guard?: Record<string, unknown>;
  /** The provider refunds this raise counts; the write refuses ids already counted or failed. */
  refundIds?: string[] | null;
  /**
   * What the refund itself was for, when the caller knows it.
   *
   * The movement this raise records carries what moved ON THE ORDER, which the room left caps; a
   * failure names the refund's own figure, and the two differ exactly when the refund was larger
   * than the room. Carried so the release can match the failure's number instead of the capped one.
   * Optional, because two of the three callers hold the refund's ids without its amount, and a
   * figure invented there would be worse than an entry that says it does not know.
   */
  refundMinor?: number | null;
  /**
   * The payment the money moved on. The movement this raise records carries it (see
   * settledRefundMovement), as the only identity an entry with no refund id has: the release matches
   * such an entry on payment and amount rather than on the amount alone. The charge's cumulative
   * refunded figure sat beside it until the derived identity was removed (#1947): nothing reads it
   * now, and a field a caller still fills in is a field a later reader will assume is doing
   * something.
   */
  paymentIntentId?: string | null;
}): Promise<
  | { ok: true; refundedTotal: number }
  /**
   * Why a raise wrote nothing, in the five shapes that mean five different things.
   *
   * One word for all of them was the defect: a `charge.refunded` landing during the provider round
   * trip moves the marker, the guarded write misses, and the caller treated that ordinary race
   * exactly as it treated money that moved with nothing recording it - an error and an admin alert.
   * An alert that fires on a race that resolved itself stops being read, and then the one that
   * matters is not read either.
   *
   *   already_counted   the counting claim proved this movement is already on the row
   *   already_settled   the provider's id is already in refundSettledIds: the money is recorded
   *   settled_elsewhere the write missed, the marker now stands at or above the total, and the
   *                     order's log already names that money - so something recorded it while this
   *                     call was in flight, and this call found out rather than added it
   *   already_failed    the provider's id is in refundFailedIds: this arm would count again a
   *                     refund the provider reported failed
   *   conflict          the write missed and the marker is short: money moved and nothing recorded
   *                     it, which is the only one of the five a person has to price
   *
   * The first three are benign and the caller logs them at info; the last two are a person's.
   * `isBenignRaiseMiss` is that split, so the callers cannot each decide it.
   */
  | {
      ok: false;
      reason: RefundRaiseMiss;
    }
> => {
  const fresh = await input.tx.orders.findUnique({
    where: { id: input.orderId },
    select: {
      refundedMinor: true,
      refundStatus: true,
      refundSettledMinor: true,
      refundSettledIds: true,
      refundFailedIds: true,
      // The movements as well as the id lists, for the reason the record above gives: an id-less
      // movement is in neither list, and a raise that cannot see one can count that money again.
      refundSettledMovements: true,
    },
  });
  const recorded = Math.max(0, Math.round(Number(fresh?.refundedMinor ?? 0)));
  // The money this raise moves: what the marker has not yet counted, bounded by the order's total.
  // Not the column's shortfall, which is smaller by whatever a reservation committed without moving
  // it. Computed here so the marker write and the event below cannot state different figures.
  const movedMinor = Math.max(
    0,
    input.totalMinor - Math.max(0, Math.round(Number(fresh?.refundSettledMinor ?? 0))),
  );
  const differenceMinor = Math.max(0, input.totalMinor - recorded);
  // Nothing to do only when the column is already at the total AND the marker has counted it.
  //
  // The early return used to fire on the column alone, and that skipped the two facts that matter on
  // the one shape it catches: a decision can reserve the whole order, which raises `refundedMinor`
  // to the total without any money moving, and then a provider refund of the whole charge arrives.
  // The column needs nothing, the marker needs everything, and the old return wrote neither - the
  // caller marked the row refunded, the marker stayed at nothing, and the order's log said no
  // settlement had happened.
  if (differenceMinor === 0 && movedMinor === 0) return { ok: true, refundedTotal: recorded };
  const unset = fresh?.refundedMinor === null || fresh?.refundedMinor === undefined;
  // The ids this raise would count, refused in code rather than in the where: an id the row
  // already counts, or one the provider already reported failed, must not be counted again.
  // `?? []` is what makes an absent field mean "counts nothing", which is the shape most
  // documents have - see the note on the where.
  const wantedIds = input.refundIds ?? [];
  if (wantedIds.length > 0) {
    const settledIds: string[] = Array.isArray((fresh as any)?.refundSettledIds) ? (fresh as any).refundSettledIds : [];
    const failedIds: string[] = Array.isArray((fresh as any)?.refundFailedIds) ? (fresh as any).refundFailedIds : [];
    // Two lists, two meanings: an id in the settled list is money already recorded and correct,
    // and an id in the failed list is a refund the provider reported failed that this arm is about
    // to count again. One `conflict` for both told the caller they were the same fact.
    if (wantedIds.some((id) => settledIds.includes(id))) return { ok: false, reason: "already_settled" };
    if (wantedIds.some((id) => failedIds.includes(id))) return { ok: false, reason: "already_failed" };
    // The lists cannot name an id-less movement. Only the proven match suppresses; the reasoning is
    // countedMovementClaim's own, and the release arm keeps its refusal because the money points the
    // other way there.
    const claim = countedMovementClaim({
      movements: (fresh as any)?.refundSettledMovements,
      refundId: wantedIds.length === 1 ? wantedIds[0] : null,
      amountMinor: movedMinor,
      totalMinor: input.totalMinor,
      markerMinor: Math.max(0, Math.round(Number(fresh?.refundSettledMinor ?? 0))),
      paymentIntentId: input.paymentIntentId ?? null,
    });
    logMovementClaim({
      where: "raiseRefundedMinorToTotal",
      orderId: input.orderId,
      refundIds: wantedIds,
      amountMinor: movedMinor,
      claim,
      decided: claim.arm === "one" ? "suppressed_by_movement" : "counted",
    });
    if (claim.arm === "one") return { ok: false, reason: "already_counted" };
  }
  // The movement this raise counts, in the one shape a later failure can match on.
  //
  // It used to record a derived name instead - the payment or the order and the figure the marker
  // stood at - and that name cannot say which movement failed: with two derived movements standing
  // on one order the recomputed name can only ever be the last one's, so a failure of the earlier
  // movement released the later one's name and left the dead money counted. The entry carries the
  // provider's id when the caller has one, the amount that moved, and the figure it landed on, and
  // the release matches on the facts the failure itself brings.
  //
  // A raise can name several refunds (the allocation branch places a list), and then no single id
  // belongs to this entry: the ids list carries them and an id-keyed failure releases through that.
  const marker = settledMarkerFor({
    currentMarker: fresh?.refundSettledMinor ?? null,
    statusBefore: fresh?.refundStatus ?? null,
    // The figure this raise moves, computed once above: the marker write and the event both
    // state it, and two inline copies of it are two places for a later edit to leave behind.
    amountMovedMinor: movedMinor,
    committedTotalAfterMinor: input.totalMinor,
    now: new Date(),
  });
  const movement = settledRefundMovement({
    refundId: wantedIds.length === 1 ? wantedIds[0] : null,
    amountMinor: movedMinor,
    refundMinor: input.refundMinor ?? null,
    landedMinor: marker.settledMinor,
    // The payment this money moved on, when the caller brought one. It is the only identity an
    // id-less entry has: this raise names no single refund when the allocation branch placed a
    // list, and the release matches such an entry on payment and amount rather than on the amount
    // alone. The caller already hands this figure in for the drift identity, so an entry that
    // dropped it would leave the two halves of the same write disagreeing about what they know.
    paymentIntentId: input.paymentIntentId ?? null,
  });
  const written = await input.tx.orders.updateMany({
    where: {
      id: input.orderId,
      // The caller's guard and this field's own condition are both ANDed, never
      // merged as sibling keys: a guard that carries its own OR (the absent-field
      // arm a null status needs) would otherwise be overwritten by the amount's.
      AND: [
        ...(input.guard ? [input.guard] : []),
        unset
          ? { OR: [{ refundedMinor: null }, { refundedMinor: { isSet: false } }] }
          : { refundedMinor: recorded },
        // The marker as this transaction read it, because the entry this write appends names the
        // figure the marker stands at once it lands. Without the pin, a marker that moved in
        // between would leave the entry naming a figure the row has already left - a mislabelled
        // movement, which is the quiet kind of wrong. Pinned, that write misses and the caller
        // reports the conflict.
        sameNumberAsRead("refundSettledMinor", fresh?.refundSettledMinor),
        // The refusal is on the ids, never on the figure: a raise that refused because the
        // marker looked wrong would block a legitimate refund, while one that refuses
        // because this refund was already counted or already reported failed is the only
        // refusal that means anything.
        // No id clause in this where, on purpose. Prisma leaves an omitted String[] ABSENT
        // in the document and materialises [] only when the row is read back, and its
        // generated filter for "this list does not contain X" ANDs the $in with a
        // `$ne $$REMOVE` guard that excludes an absent field - so a where-side refusal
        // rejects most real rows. The refusal is decided in code below, from the row this
        // transaction just read, and the write stays a compare-and-set on values every
        // document has.
      ],
    },
    data: {
      // An increment, never an assignment, except on a row that has no amount at
      // all - where there is nothing to lower.
      refundedMinor: unset ? input.totalMinor : { increment: differenceMinor },
      // The settled marker rises by the money that moved, never by the column's shortfall.
      //
      // The two are different figures and the difference is a reservation: `recordRefundedMinor`
      // raises `refundedMinor` without touching the marker when nothing has moved yet, so a case
      // decision that reserved 300 of a 1,000 order leaves the column at 300 and the marker at 0.
      // A provider refund of the whole charge then moves 1,000, and the column's shortfall is 700 -
      // writing 700 to the marker would record 700 of the 1,000 that went back, word the buyer's
      // page "partly refunded" over a fully refunded order, and price a later hand payout from a
      // marker that undercounts the money. So the marker rises to the total, by what the marker has
      // not yet counted: `totalMinor - markerBefore`, which is the money this refund moved and the
      // record had not.
      //
      // It still never assigns the total: a part refund already settled 150 of a 300 order leaves
      // the marker at 150, and the write that settles the rest adds the other 150. Assigning the
      // total here would read 450 settled on a 300 order, which is the arithmetic that goes wrong
      // in a part-then-full sequence.
      ...marker.data,
      // The movement rides the same write as the figure it describes, so the account and the marker
      // cannot drift apart. Only when the figure moved: an entry recorded for money this write did
      // not add is the account and the marker stating different things.
      ...(marker.moved ? { refundSettledMovements: { push: [movement] } } : {}),
      ...(marker.moved && wantedIds.length > 0 ? { refundSettledIds: { push: wantedIds } } : {}),
      updatedAt: new Date(),
    },
  });
  if (written?.count === 0) {
    // The write missed, and the marker's position decides what that means. Read again rather than
    // from the row this call started with: the whole reason it missed is that the row moved.
    const afterMiss = await input.tx.orders.findUnique({
      where: { id: input.orderId },
      select: { refundSettledMinor: true },
    });
    const markerNow = Math.max(0, Math.round(Number(afterMiss?.refundSettledMinor ?? 0)));
    // At or above the total is not enough on its own to call this benign. A marker that reached the
    // total with nothing in the log behind it is what a writer that moves the column and appends no
    // event leaves - the shape the settled-arm guard exists to make loud - so reading the marker
    // alone would quiet the alert on exactly the rows it is for. The log is folded here, in this
    // transaction, and the miss is benign only when the log already names that money.
    const logNamesIt =
      markerNow >= input.totalMinor && (await logRefundedMinorIn(input.tx, input.orderId)) >= markerNow;
    return { ok: false, reason: logNamesIt ? "settled_elsewhere" : "conflict" };
  }

  // The fact this write states, in the order's own log. Until row 1985 both callers - the webhook's
  // refunded-orders loop and the late-settlement route - raised the column and the settled marker and
  // appended nothing, so the buyer's page, which folds the order's log for its money line, still read
  // the refund as pending over money the provider had sent back. The append is inside the caller's
  // transaction, after the write it describes, so the two commit together or not at all.
  //
  // The amount is the money that moved, which is what the marker above was raised by - not the
  // column's shortfall, which is smaller by whatever a reservation had already committed without
  // moving it. On a row where the marker already counted part of this money the figure is smaller
  // than the order's total, and the fold adds it to what the log already carries. `full` is read off
  // the marker this write leaves, against the order's total.
  const after = await input.tx.orders.findUnique({
    where: { id: input.orderId },
    select: { refundSettledMinor: true },
  });

  const markerAfterMinor = Math.max(0, Math.round(Number(after?.refundSettledMinor ?? 0)));
  const ids = (input.refundIds ?? []).filter((id): id is string => typeof id === "string" && id.length > 0).sort();
  const discriminator =
    ids.length > 0
      ? `provider-refund:${ids.join("+")}`
      : `provider-refund:raise:${differenceMinor}:${markerAfterMinor}`;
  const settledInOrderLog = movedMinor > 0 ? await recordOrderEventIn(
    input.tx,
    {
      orderId: input.orderId,
      kind: "refund_settled",
      actorType: "system",
      actorId: null,
      // The provider's refund ids when the charge named them: one refund is the identity of the
      // money, and a list is joined because the event is one fact about one raise. A charge that
      // names none falls back to the figures this write moved, which cannot repeat on this row
      // because the next raise on it returns above rather than writing.
      discriminator,
      at: new Date(),
      data: {
        amountMinor: movedMinor,
        full: input.totalMinor > 0 && markerAfterMinor >= input.totalMinor,
        // No case decided this money: a provider refund moved it.
        caseId: null,
        // Identity kept for a reconciliation that does not read it today. The fold reads only
        // `amountMinor` and `full`, the replay and the jobs do not touch it, and none of the three
        // UIs does either; both writers of this event send it and nothing consumes it yet. On the
        // multi-refund path the payload carries none of the identity: two refunds and zero refunds
        // both write null, there is no id field or list beside it, and the ids live on the order row
        // (`orders.refundSettledIds`, pushed by `settledMarkerFor` in this same write) with only a
        // joined copy in the discriminator, which nothing parses back.
        refundKey: ids.length === 1 ? ids[0] : null,
      },
    },
    {
      // The row this event describes, as this write left it - the figure the write left, not the
      // figure the caller asked for. They are the same on a row this raise took up to the total, and
      // they differ on a row whose record was already ahead of it: the increment there is zero, so
      // the column still holds the row's own larger figure, and a claim naming the total would miss
      // and throw on a paid order the provider had refunded in full. The status is the caller's to
      // move afterwards.
      where: { id: input.orderId, refundedMinor: recorded + differenceMinor },
      data: {},
    },
  ) : { count: 1, seq: null };
  if (settledInOrderLog.count !== 1) {
    // A zero here is two different facts, and this path is reached twice by design now that the
    // whole-reserved row no longer returns early: the writer answers zero for a claim that missed and
    // for a key its log already holds. A redelivered webhook finds its own event and must not fail -
    // the money is recorded, and throwing would roll the marker raise back on every retry. A claim
    // that missed is a row another writer moved, and that must refuse.
    const recorded = await input.tx.order_events.findUnique({
      where: { idempotencyKey: orderEventKey({ kind: "refund_settled", orderId: input.orderId, discriminator }) },
    });
    if (!recorded) {
      // Committing the raise without the event is the defect this append closes, so the transaction
      // rolls back rather than recording money the order's log does not carry.
      throw new Error(
        `order ${input.orderId}: the refunded total could not take its refund event, so nothing was recorded`,
      );
    }
  }
  // The figure the column holds afterwards: the total when this write raised it, and the record it
  // already carried when it was ahead of the total. Answering the total on a row whose record is
  // ahead would report less refunded than the row says (row 1371).
  return { ok: true, refundedTotal: differenceMinor > 0 ? input.totalMinor : recorded };
};

/**
 * Did the database refuse a write because another one got there first?
 *
 * Prisma on Mongo does not report a lost race as a zero-count update: the
 * snapshot inside the transaction still shows the old value, so a guarded write
 * matches and Mongo aborts it at commit as a write conflict, which Prisma throws
 * as P2034. Both shapes mean the same thing, so both take the same retry.
 */


/**
 * Did the database refuse a write because the row it writes is already there?
 *
 * A ledger row is written under a key that identifies the movement, so two admins
 * settling the same cash refund at once both reach the insert and the second one
 * hits the key. That is not an error to show anyone: the money is already
 * settled, and the driver's own message carries a file path and a code excerpt.
 */
// The rule and its arm live in `error-classification.ts` beside the rest of the family. This name
// stays because callers here and in the ledger path take it from this module.
export { isDuplicateKey, duplicateKeyArm } from "@packages/utils/error-classification";

/**
 * The one sentence each refusal says, so a third caller cannot drift back into
 * its own wording. `remaining` is in minor units.
 */
export const refundedMinorRefusal = (outcome: {
  reason: string;
  alreadyRefunded?: number;
  remaining?: number;
}): string => {
  // The shared formatter, so the figure in the refusal reads the way every other amount on
  // the site reads. The currency argument this used to take was never passed by any caller,
  // and a second way to name the currency is a second spelling waiting to happen.
  const already = formatEgp((outcome.alreadyRefunded ?? 0) / 100);
  const remaining = formatEgp((outcome.remaining ?? 0) / 100);
  switch (outcome.reason) {
    case "nothing_left":
      return "This order has already been refunded in full, so there is nothing left to refund.";
    case "amount_above_total":
      return `This order has ${remaining} left to refund, so a partial refund cannot be more than that.`;
    case "conflict":
      return "This order's refund total kept changing while this was saving, so nothing was written. Reload and try again.";
    default:
      return `This order already has ${already} recorded as refunded.`;
  }
};

/**
 * The whole write, with the retry, for callers that are not already inside a
 * transaction: the refundedMinor add and the caller's own writes happen in one
 * transaction, and a lost race re-runs that transaction on the fresh value.
 */
export const withRefundedMinor = async <T>(input: {
  orderId: string;
  amountMinor: number;
  orderTotalMinor: number;
  moneyMoved?: boolean;
  /**
   * The provider's handle for the refund this write counts, and the payment it sits on, for a
   * caller that holds them. The clear and the reservation have neither - nothing moved through
   * a provider on either - so they pass nothing, and `recordRefundedMinor` records the movement
   * without an id. A caller that does hold them must pass them: the id is what a later failure
   * matches on to take the money back off the marker.
   */
  refundId?: string | null;
  paymentIntentId?: string | null;
  attempts?: number;
  /**
   * A condition that must still hold inside the transaction, checked before the
   * add. The clear uses it for the unattributed mark: reading that mark before the
   * transaction lets a second call pass a check the first has already settled, and
   * two concurrent clears then both add and both write their event.
   */
  precondition?: (tx: Prisma.TransactionClient) => Promise<{ reason: string; message: string } | null>;
  write: (tx: Prisma.TransactionClient, refundedTotal: number) => Promise<T>;
}): Promise<
  | { ok: true; result: T; refundedTotal: number; overTotal: boolean }
  | { ok: false; reason: string; message?: string; alreadyRefunded: number; remaining: number }
> => {
  const attempts = input.attempts ?? 3;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let outcome: any;
    try {
      outcome = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        if (input.precondition) {
          const refusal = await input.precondition(tx);
          if (refusal) {
            return { ok: false, reason: refusal.reason, message: refusal.message, alreadyRefunded: 0, remaining: 0 };
          }
        }
        const recorded = await recordRefundedMinor({
          tx,
          orderId: input.orderId,
          amountMinor: input.amountMinor,
          orderTotalMinor: input.orderTotalMinor,
          moneyMoved: input.moneyMoved,
          refundId: input.refundId ?? null,
          paymentIntentId: input.paymentIntentId ?? null,
        });
        if (!recorded.ok) return recorded;
        const result = await input.write(tx, recorded.refundedTotal);
        return { ok: true, result, refundedTotal: recorded.refundedTotal, overTotal: recorded.overTotal };
      });
    } catch (error: any) {
      if (isWriteConflict(error)) {
        // A short backoff: three immediate attempts can collide with the same
        // in-flight writer and lose every one of them.
        await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
        continue;
      }
      throw error;
    }
    if (outcome?.ok) return outcome;
    if (outcome?.reason === "conflict") {
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
      continue;
    }
    return outcome;
  }
  return { ok: false, reason: "conflict", alreadyRefunded: 0, remaining: 0 };
};

/**
 * The refund fields for a provider-confirmed refund of the order's whole share.
 *
 * `refundRecord(true, total)` records the outcome and the committed figure and no
 * settled marker, and `caseHandRefundPrice` refuses exactly that shape as unprovable:
 * a row whose status says the refund settled and whose marker is absent cannot say how
 * much of it moved, so a hand payout on it is refused rather than priced. Four
 * provider-close sites wrote that shape - the replaced-session webhook's claim and its
 * reclaim, the seller-unavailable webhook, and the refused-completion close.
 *
 * The figure is the order's own share less what has already settled on it, which is
 * what an amount-less provider refund moves for this order. That is the rule
 * settle-pending-refund.ts already writes with, so this is not a second definition of
 * "settled": on a row nothing else has settled it lands the marker exactly at the
 * order's total, which is the condition the buyer's page reads (the settled arm of
 * refundViewOf in the buyer app: the settled figure reaching the order's total).
 *
 * The base is 0 rather than null, for the reason that sweep's write states: a null base
 * on a row that has NOT completed its refund means the row was written before the column
 * existed, and caseHandRefundPrice then reads the whole marker as money that settled
 * before the decision and prices the entire decision as still owed. 0 says what is true of
 * this write - the money arrived here - and the cap it clears goes in the same data. (A
 * row whose status says the refund completed is priced from its marker whether or not a
 * base is there, so this is about the rows that are still owed.)
 *
 * Only for a provider answer that the refund settled. A refund the provider accepted
 * and has not settled writes `refundRecord(false, total)` and no marker, because no
 * money has moved yet and a marker would claim it had.
 */
/**
 * The shape this returns, named rather than inferred.
 *
 * `settledMarkerFor` answers `Record<string, unknown>` because the four writers that use it send
 * it to four different models, and a spread of an index-signature type carries no keys: without
 * this annotation the object below has an index signature instead of fields, and every caller
 * that reads `refundSettledMinor` off it is a type error. The keys are the marker's own, so the
 * declaration is the contract rather than a cast at each reader.
 */
export type SettledRefundRecord = {
  refundStatus: string;
  refundedMinor: number;
  // Optional because the writer's own type makes the three it clears conditional on its
  // `refunded` argument, which is always true at this call: they are set, to null.
  refundOwedMinor?: null;
  refundSettledBaseMinor: number;
  refundNote?: null;
  refundSettledMinor: number | { increment: number };
  // Absent when the write changed nothing: the stamp records when the figure last moved, and a
  // zero increment must not restate it.
  refundSettledAt?: Date;
  refundSettledIds?: { push: string[] };
};

export const settledRefundRecord = (
  order: {
    total?: number | null;
    refundStatus?: string | null;
    refundSettledMinor?: number | null;
  },
  now: Date = new Date(),
  /**
   * The provider refunds this record counts, when the caller knows them. The data it returns
   * carries them; the caller's own where has to refuse them too, which is why this is a
   * parameter rather than something the returned object can enforce on its own.
   */
  refundIds?: string[],
): SettledRefundRecord => {
  const committedMinor = orderTotalMinor(order.total);
  const settledBeforeMinor = Math.max(0, Math.round(Number(order.refundSettledMinor ?? 0)));
  // The marker's keys are declared by the return type above, so this cast is the one place the
  // index signature is narrowed rather than a cast at every reader.
  const settled = settledMarkerFor({
    currentMarker: order.refundSettledMinor ?? null,
    statusBefore: order.refundStatus ?? null,
    // An increment of what is left, never the total: a row that already settled part
    // of its money adds the rest, and one that settled all of it adds nothing.
    amountMovedMinor: Math.max(0, committedMinor - settledBeforeMinor),
    committedTotalAfterMinor: committedMinor,
    now,
    refundIds,
  }).data as Pick<SettledRefundRecord, "refundSettledMinor" | "refundSettledAt" | "refundSettledIds">;
  return {
    ...refundRecord(true, order.total),
    ...settled,
    refundSettledBaseMinor: 0,
  };
};

/**
 * Row 4394. The release arm's terminal guard: no order's entries name the refund that failed, so
 * nothing here can take the money off any marker - and until this function existed the only trace
 * was the warning the webhook logs.
 *
 * The fact it records is about the ORDER, not about this refund's apportionment: the order found by
 * the payment counts settled money its own entries do not explain. That is the difference between a
 * row somebody acts on and a false row in a family whose whole value is that its rows are true, so
 * the event is written only where the figure exceeds what the entries account for. An order whose
 * books balance gets nothing; a payment no order carries gets nothing and keeps the warning, because
 * "no order at all" is a different fact and a different row.
 *
 * Not a queue row on purpose: the admin order screen already renders this family and already keys
 * its sentence on `reason`, and the person who has to act is already on this order's page. A queue
 * row would need a selector, a page, an ordering rule among the reconciliation rows and a second
 * place to keep in sync.
 *
 * The payload carries no candidates. Candidates exist for `unidentified_movement` because the person
 * is choosing between entries that exist; here the fact is that no entry names this refund, so an
 * empty list under a sentence that says nothing was found would only be noise.
 *
 * The refund's own amount is NOT an input. The figure the event carries is the excess - settled less
 * what the entries explain - which this function computes from the row; a parameter for the refund's
 * amount would be a figure handed in and never read, which is the shape this row has already removed
 * once (row 4394's dead `where` arm). A caller that wants the refund named has `refundId`.
 *
 * The figure is the row's whole unexplained excess, not this refund's share of it: on an order with
 * two unexplained amounts it is their sum, and this event is about one refund. That is why the
 * sentence may not claim a refund's size, and it is why the amount cannot come back as a parameter.
 */
export const recordSettledMarkerUnexplained = async (
  db: any,
  input: {
    refundId: string;
    paymentIntentId: string | null;
    at?: Date;
  },
): Promise<boolean> => {
  const paymentIntentId = typeof input.paymentIntentId === "string" ? input.paymentIntentId.trim() : "";
  if (!paymentIntentId) return false;
  const order = await db.orders.findFirst({
    where: { paymentIntentId },
    select: { id: true, refundSettledMinor: true, refundSettledMovements: true },
    // A payment can carry more than one order; the first by id is the one this row is about, and
    // picking it deterministically keeps a redelivery on the same row rather than a different one.
    orderBy: { id: "asc" },
  });
  if (!order) return false;
  const settledMinor = Math.max(0, Math.round(Number(order.refundSettledMinor ?? 0)));
  const movements = Array.isArray(order.refundSettledMovements) ? order.refundSettledMovements : [];
  const explainedMinor = movements.reduce(
    (sum: number, entry: any) => sum + Math.max(0, Math.round(Number(entry?.landedMinor ?? 0))),
    0,
  );
  // The figure its entries account for is the whole of what this order can show. A settled figure
  // at or below it is a book that agrees with itself, and writing here would put a row in front of a
  // person about money that is already accounted for.
  if (settledMinor <= explainedMinor) return false;
  // The figure the event carries is the EXCESS, not the refund's own amount: the sentence tells a
  // person to take "that amount" off the order's settled figure, and the amount the order is wrong
  // by is what its entries cannot explain. Carrying the refund's amount here would have them remove
  // more than the error on a screen whose whole job is the number - in the fixture below, 30 000 off
  // a figure that is 10 000 too high leaves it 20 000 under.
  const excessMinor = settledMinor - explainedMinor;
  await db.$transaction(async (tx: Prisma.TransactionClient) =>
    recordOrderEventOnly(tx, {
      orderId: String(order.id),
      kind: "refund_record_refused",
      actorType: "provider",
      actorId: null,
      // The refund, not the cause: the key is kind + order + discriminator, so a second unexplained
      // refund on the same order appends its own row instead of finding this one and adding nothing.
      discriminator: `stripe:${input.refundId}:settled-marker-unexplained`,
      at: input.at ?? new Date(),
      data: {
        // The excess the guard computed, not the refund's amount. See above.
        amountMinor: excessMinor,
        // `failed`, not `refunded`: this arm is reached only when the provider's refund did not go
        // through, and the outcome values exist because an admin acts differently on each. The
        // sentence beside this row says the refund failed, and an event whose data said "refunded"
        // would be the version an admin quotes back when they read the record instead of the words.
        refundOutcome: "failed",
        reason: "settled_marker_unexplained",
        refusedStatus: null,
        refundId: input.refundId,
        paymentIntentId,
      },
    }),
  );
  return true;
};
