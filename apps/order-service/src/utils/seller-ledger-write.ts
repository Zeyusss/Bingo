// The only writer of a seller's ledger rows.
//
// The rules live in packages/utils/seller-ledger.ts; this file does three things
// and nothing else: it reads the order the rules need, it writes the rows the
// rules ask for, and it refuses to write a row twice.
//
// "Refuses" is the database's job, not this file's. Every row carries an
// idempotency key that is a function of what happened (`order:<id>:earning`, and
// a refund's key carries the order's cumulative refunded amount), and the column
// is unique. So a delivery confirmed twice, a webhook redelivered, a job that
// overlaps itself and a retry after a timeout all converge on one row: the second
// write fails on the index and this file reads that failure as "already written",
// which is the answer it wanted. There is no read-then-write window to lose.
//
// What this file does not do is decide whether money moved. It cannot: the order
// and the case records decide that, and a ledger that made up its own mind would
// be the second source of truth the wallet exists to avoid. Every amount written
// here is orderMoneyOf(order) at the moment the money became the seller's, and
// tests/integration/seller-wallet-ledger.spec.ts re-derives the whole ledger from
// the orders to prove it.
import { stateOf } from "@packages/utils/refund-in-flight";

import prisma from "@packages/libs/prisma";
import { isCashOnDelivery } from "@packages/utils/payment-method";
import { bumpWalletLock } from "./wallet-lock";
import { releaseTermsForShop } from "@packages/libs/seller-trust";
// The one both-types id match this repository already proved on `order_cases` and `order_events`.
import { orderIdEitherType, orderIdsEitherType, parseMongoValue } from "./order-case-rows";
import { orderMoneyOf } from "@packages/utils/order-money";
import { netRevenueOf } from "@packages/utils/order-status";
import { readPaymentDrifts, withPaymentDrift } from "@packages/utils/payment-drift";
import {
  RESERVATION_REFUND_STATES,
  SELLER_ENTRY,
  SELLER_LEDGER_ACCOUNT,
  chargebackDisputeKeyOf,
  chargebackEntryFor,
  chargebackEntryForDispute,
  chargebackShareMinorOf,
  chargebackWonEntryForDispute,
  chargebackWonKeyOf,
  earningEntryFor,
  legacyChargebackKeyOf,
  legacyChargebackWonKeyOf,
  ledgerDirectionOf,
  reversalEntryFor,
  recordedNetOf,
  rowAmountMinor,
  sellerEarningMinorOf,
  type OrderForLedger,
  type PlannedEntry,
} from "@packages/utils/seller-ledger";
import { findLedgerRowsWithoutCreatedAt, isConversionFailure } from "./seller-ledger-malformed";
import { readPlatformFeeRate } from "./platform-fee-rate";
import {
  feeRateVersionOf,
  feeRestatementKeyOf,
  planFeeRestatement,
} from "@packages/utils/fee-restatement";
import type { Prisma } from "@prisma/client";

/**
 * The columns the planner reads. `orderMoneyOf` answers null for a card order
 * whose fee was never recorded, and it can only say that if the fee column is
 * selected - a narrowed projection would report every order at no fee and hand
 * the platform's cut to the shop. The marker column is here for the same reason
 * and a sharper one: the fee column defaults to 0, so without the marker a
 * waived commission is indistinguishable from a fee nobody wrote, and the one
 * direction that must never happen is a seller who was paid nothing because a
 * column was left out of this list.
 */
/**
 * The same list as a raw `$project`, derived rather than written twice.
 *
 * `reservedRefundHoldMinorForShop` finds a shop's orders through a raw pipeline, because Prisma cannot
 * express `$in: [{ $oid }, string]` against an `@db.ObjectId` field. It used to project `_id` and then
 * read the rows back through a typed select - which casts the ids to ObjectId and therefore misses a
 * row whose `_id` is stored as a plain string, the same two-form problem one level down.
 *
 * So the pipeline carries the columns instead, and this function derives them from the list above: a
 * column added to `ORDER_LEDGER_SELECT` reaches the raw read without a second edit, which is the one
 * direction that must never be missed (see that list's own comment).
 *
 * Valid because the list is flat - every entry is `true`. A nested select or an alias would map to a
 * wrong `$project` and return a shape nothing reds on, so the flatness is asserted in the hold's spec.
 */
export const orderLedgerProjection = (): Record<string, 1> =>
  Object.fromEntries(Object.keys(ORDER_LEDGER_SELECT).map((key) => [key, 1 as const]));

/**
 * The refusal a typed read raises for a row whose `createdAt` the schema cannot read.
 *
 * `ledger_entries.createdAt` is required, so a row written without one made the typed read throw
 * `P2032`, and `readShopLedgerWithGaps` - and `ledgerStartOf`'s own retry - classify that error to
 * name the row instead of failing the screen that shows a seller their money. A raw read hands the
 * absence back as an absence, so the refusal is raised here in the shape `isConversionFailure`
 * reads: the code, and the sentence naming the field and the value. Dropping the row instead would
 * leave money out of a balance, and counting it would sort it by a date it does not have.
 */
const unreadableCreatedAt = (value: unknown): Error => {
  const error = new Error(
    `Error converting field "createdAt" of expected non-nullable type "DateTime", found incompatible value of ${JSON.stringify(value ?? null)}.`,
  ) as Error & { code?: string };
  error.code = "P2032";
  return error;
};

/**
 * A raw `orders` reply decoded into rows, `_id` renamed to `id`.
 *
 * `orders.id` is `@map("_id")`, so a stored document carries `_id` and no `id`, and an inclusion
 * projection hands `_id` back by default. Renamed here so the readers below work on orders rather
 * than on a second shape of order, the way `order-case-rows.ts` does it.
 *
 * A reply that is not a list of rows is a throw and not an empty list: every caller feeds a figure
 * a person reads beside their money, and an empty list is a figure.
 */
const orderRowsFromRaw = (raw: unknown, what: string): Array<Record<string, any>> => {
  if (!Array.isArray(raw)) throw new Error(`${what}: the database reply was not a list of rows`);
  return (raw as any[])
    .map((row) => {
      const parsed = parseMongoValue(row) as Record<string, any>;
      if (parsed && parsed._id !== undefined && parsed.id === undefined) parsed.id = parsed._id;
      return parsed;
    })
    .filter((row) => String(row?.id ?? ""));
};

export const ORDER_LEDGER_SELECT = {
  id: true,
  shopId: true,
  status: true,
  isDeleted: true,
  paymentMethod: true,
  total: true,
  // The payment this order belongs to: one payment can carry several orders, and a
  // chargeback's figure is the payment's, so the share belonging to this order cannot be
  // worked out without the others.
  paymentIntentId: true,
  platformFeeMinor: true,
  platformFeeRecordedAt: true,
  // Which rail moved the money on this order's refund. The planner prices the seller's earning
  // through the money module, and that module reads this column for `feeReturnedByHand`; the fee
  // and the earning are the same numbers with and without it. It is here because the module reads
  // it, which is the rule this select states above, not because the ledger prints the sentence.
  platformFeeKeptAt: true,
  refundedMinor: true,
  // The settled part of that, which is what `netRevenueOf` subtracts: the planner asks the
  // money module what the order is worth now, and a projection that omitted this would ask
  // it a question it answers with the status rule instead.
  refundSettledMinor: true,
  refundStatus: true,
  refundUnattributedAt: true,
  // The order's fold, which is the only place the money that MOVED survives a capped column:
  // `refundedMinor` stops at the order's total, so a refund that settled past it leaves the column
  // short, and the earning this planner turns into a wallet row - and the reversal sized from it -
  // would be short by the same amount. `sellerEarningMinorOf` prices from the fold when the row
  // carries one, so the select is what decides whether it can. `settledViewOf` spreads its subject,
  // so both fields ride through to the reversal and to the `stillOwed` read below unchanged.
  stateProjection: true,
  stateVersion: true,
  fundsHeldBy: true,
  // The loss a person recorded on the order. The chargeback debit is derived from it
  // as well as from the disputed status, so a sync that cannot see it writes nothing.
  chargebackLostAt: true,
  chargebackLostMinor: true,
  deliveryStatus: true,
  deliveredAt: true,
  deliveryConfirmedAt: true,
  // Clock two's anchor, frozen at shipment, and the shipment that starts its fourteen-day cap. A
  // projection that omitted either would make every earning undateable: releaseAtOf answers null
  // without a declaration, and an entry with no date is no entry at all, so the seller's wallet
  // would read empty for every order the ledger ever planned.
  shippedAt: true,
  deliveryDeclaredAt: true,
  cashRemittedAt: true,
  // The SALE, which clock one runs from: the order's own creation, since there is no separate
  // paid-at column and the gap between placing and paying is minutes on every rail. It no longer
  // dates the release - clock two does - but the ship-by deadline is measured from it.
  createdAt: true,
} as const;

/** The currency the schema defaults a ledger row to; a raw insert has to say it itself. */
const LEDGER_CURRENCY = "EGP";

const isDuplicateKey = (error: any): boolean =>
  error?.code === "P2002" ||
  // Prisma reports the Mongo connector's E11000 as a P2002, but a raw write or a
  // future client version may surface the driver's own code. Reading both is the
  // difference between "already written" and a crash on a retry.
  error?.code === 11000;

/**
 * A duplicate key that was caught and dropped.
 *
 * This is the shape that costs a whole transaction without ever being the error a person sees:
 * inside a MongoDB transaction the server aborts on a duplicate key even though the client catches
 * it, so the caller's NEXT statement fails with P2028 "Transaction ... has been aborted" and the
 * message names a read that did nothing wrong. Measured on 2027-01-01: a closed-dispute write failed
 * on `ledger_entries.findMany` with no duplicate-key error anywhere in the log, because the write
 * that caused it had been swallowed here.
 *
 * So each swallow logs the key and whether the read-first had already seen the row, because that
 * second half is what decides whether a retry can ever succeed: a key re-planned against a row that
 * was already committed duplicates on every attempt, while one that lost a race duplicates once.
 *
 * `console.warn` rather than a refusal row: this is instrumentation for a failure that is being
 * diagnosed, it must not itself write inside the transaction it is describing.
 */
const logSwallowedDuplicate = (
  where: string,
  key: string,
  readFirstSawRow: boolean | null,
  error: unknown,
): void => {
  const code = (error as { code?: unknown } | null)?.code ?? null;
  console.warn(
    `[ledger] duplicate key swallowed at ${where} for ${key} (code ${String(code)}); ` +
      `read-first ${
        readFirstSawRow === null
          ? "did not run for this write"
          : readFirstSawRow
            ? "SAW the row before the write, so this key was planned against committed state"
            : "saw no row, so this lost a race"
      }. Inside a transaction this aborts it server-side and the next statement fails with P2028.`,
  );
};

const writePlanned = async (
  shopId: string,
  orderId: string,
  plan: PlannedEntry,
  // The client is a parameter for the same reason `readShopLedger`'s is: a caller inside a
  // transaction must write what that transaction sees and commit with it. A defaulted
  // parameter the body ignored would look transactional and write outside it, which is the
  // window this file is being taught to close.
  client: any = prisma,
): Promise<"written" | "already"> => {
  // The schema types the column as a string, so this is the only place a value that is
  // neither "credit" nor "debit" can be stopped. It has to be stopped rather than
  // corrected: the balance reads anything that is not "debit" as a credit and the order
  // totals read an exact "debit", so a third value would be money the seller can
  // withdraw to one reader and money never reversed to the other.
  //
  // It is raised before the write and not inside a catch, because there is no catch left to
  // confuse it with: the write below is an upsert that cannot raise a duplicate key. A refusal
  // that arrived as "already written" would tell a caller a row exists when nothing was written.
  const direction = ledgerDirectionOf(plan.direction);
  const now = new Date();
  // The insert is `findAndModify` with `upsert`, not a create. A create that loses a race raises a
  // duplicate key, and this function catching it does not save the caller: inside a MongoDB
  // transaction the server aborts the transaction on that error, so the caller's NEXT statement
  // fails with P2028 "Transaction ... has been aborted" - measured through the settle path in
  // tests/integration/settle-refund-duplicate-key-live.spec.ts, where the failure lands on the
  // re-read after the caught duplicate and the settlement is lost with its case event unwritten.
  //
  // `upsert` alone would remove that error and take the answer with it: a Prisma upsert returns the
  // row and does not say whether this call inserted it or matched one another writer stored. That
  // answer is load-bearing. The reversal loop breaks on "written" (a racer's row under the same key
  // with a different amount is a different movement, and treating it as this one's drops the
  // movement owed - seller-ledger-race's two racers are exactly that case), and the chargeback claim
  // keeps or releases its hold on it, where both directions are wrong. So the write has to report
  // which arm it took.
  //
  // `findAndModify` reports it: `lastErrorObject.updatedExisting` is false when this call inserted
  // the row and true when it matched an existing one. That is the fact itself rather than an
  // inference from the row's contents. The shape - a raw command on the client it was handed, a
  // reply checked for a row, and an error that states the double convention - is copied from
  // order-events.ts:355-378, which is the one other place in this service that talks to
  // `$runCommandRaw` inside a transaction.
  const answer: any = await client.$runCommandRaw({
    findAndModify: "ledger_entries",
    query: { idempotencyKey: plan.idempotencyKey },
    update: {
      $setOnInsert: {
        orderId: { $oid: orderId },
        shopId: { $oid: shopId },
        account: SELLER_LEDGER_ACCOUNT,
        entryType: plan.entryType,
        amountMinor: plan.amountMinor,
        direction,
        // The raw command serialises what it is given as JSON, so a Date arrives at the server as a
        // string and every later Prisma read of that column fails with "Failed to convert ... to
        // DateTime". Extended JSON is what the driver understands: `$date` keeps the column a date.
        availableAt: plan.availableAt ? { $date: new Date(plan.availableAt).toISOString() } : null,
        // A raw insert bypasses the Prisma model, so nothing supplies the columns the model
        // defaults: `ledger_entries.createdAt` is `@default(now())` and `currency` is
        // `@default("EGP")`, and a row written without them is a row every later Prisma read
        // refuses ("Error converting field createdAt of expected non-nullable type DateTime, found
        // incompatible value of null"). They are written here explicitly for that reason; if the
        // schema's defaults change, this is the line that has to move with them.
        createdAt: { $date: now.toISOString() },
        currency: LEDGER_CURRENCY,
        memo: plan.memo,
        idempotencyKey: plan.idempotencyKey,
      },
    },
    upsert: true,
    new: true,
  });
  if (!answer || typeof answer.value !== "object" || answer.value === null) {
    throw new Error(
      `order ${orderId}: the ledger write for ${plan.idempotencyKey} answered without a row (${JSON.stringify(answer)}) - a ` +
        `test double has to answer findAndModify with { value: <the row>, lastErrorObject: { updatedExisting: <bool> } }`,
    );
  }
  // false: this call inserted the row. true: a row was already there, so this movement is recorded
  // and this call did not record it. Read from the reply, never inferred from the row's fields.
  return answer.lastErrorObject?.updatedExisting ? "already" : "written";
};

/**
 * A movement the ledger owes and could not write or compute.
 *
 * The row is the record: it names the order, the key the movement would have
 * carried, the amount when there is one, and why. It is append-only and unique per
 * order, movement and reason, so a sync that runs every few minutes records the gap
 * once rather than on every pass, and a person can find it without reading logs.
 */
export type LedgerRefusal = {
  orderId: string;
  shopId: string;
  movementKey: string;
  entryType: string;
  amountMinor: number;
  /**
   * True when the amount is what could not be computed, so `amountMinor` is a placeholder and
   * not a figure. A refusal collection is a record of money the wallet could not take: an
   * entry that states a number nobody knows is a fabricated figure in a money record, and one
   * that states zero reads as "nothing was lost". This says which it is.
   */
  amountUnknown?: boolean;
  reason:
    | "earning-unknown"
    | "reversal-unwritable"
    | "chargeback-unknown"
    | "chargeback-exceeds-earning"
    /**
     * A debit written under the per-order key before the identity existed, on an order that now
     * carries more than one dispute. It is money the wallet already paid, recorded so it stays
     * visible, and it must not share `chargeback-exceeds-earning`: that reason says the platform
     * carries the loss, and a person summing it by amount would write off money the seller paid.
     */
    | "chargeback-per-order-loss"
    /**
     * A payment carrying more than one order, where the bank's single figure had to be
     * apportioned across them. It is not a loss and must not be summed with
     * `chargeback-exceeds-earning`: it records that the split is the app's own arithmetic,
     * because nothing in the event says which item was disputed.
     */
    | "chargeback-payment-split"
    /**
     * A loss the wallet never held: the order was paid to the seller's own connected
     * account, so the bank took the money there and no row here can debit it. It is not
     * `chargeback-exceeds-earning` and must not be summed with it - that reason says the
     * platform carries a loss the wallet could not cover, and this one says the seller
     * already carried it. It is recorded because `reportedRevenueOf` subtracts the loss
     * from what the seller's screens report whatever the holder, so without this row the
     * seller's revenue drops by a figure that no ledger row anywhere explains.
     */
    | "chargeback-held-by-seller"
    /**
     * The same gap with nobody's name on it: the order does not say who held the funds
     * (paid before the column existed, or a write that never landed), so the wallet was
     * not debited and nothing says where the loss landed. Separate from the reason above
     * because "the seller's own account took it" and "nobody wrote down who took it" are
     * different claims, and a person summing the collection would otherwise be summing two
     * different things under one word.
     */
    | "chargeback-holder-unknown"
    /**
     * A commission restatement whose share cannot be computed: an order of the same payment
     * cannot say what it was worth before its coupon, so the split the charge used cannot be
     * reproduced and the correction has no figure. Separate from the reason below, which has a
     * figure and no money to take it from - a person working the queue does different things
     * with each, and a row that merged them would send them looking for a balance problem on an
     * order whose arithmetic is the problem.
     */
    | "fee-restated-unwritable"
    /**
     * A commission restatement that is a debit the shop's balance cannot cover. This is what a
     * seller who has already been paid out looks like: the money left the wallet, so there is
     * nothing left to take the correction from. The debit is refused whole rather than partly
     * taken, and it is recorded rather than dropped because the fee the platform is owed does not
     * stop existing when the balance empties - it stops being collectable, which is a fact a
     * person has to see and decide about.
     */
    | "fee-restated-unfunded";
  detail: string;
};

const recordRefusal = async (
  refusal: LedgerRefusal,
  client: any = prisma,
): Promise<LedgerRefusal> => {
  // An upsert, not a create, and the difference is a whole transaction.
  //
  // This used to create and catch the duplicate. Inside a MongoDB transaction catching is not
  // enough: the server aborts on the duplicate key regardless, so the client's catch keeps the
  // process alive and the caller's NEXT statement fails with P2028 "Transaction ... has been
  // aborted". Measured on 2027-01-01 on an order whose dispute arm writes one refusal per dispute
  // row it reads: the second event re-planned a key that was already committed, duplicated it here,
  // and the opening's transaction died on the read that followed - so the order was never stamped
  // `disputed` and a payment the bank had clawed back could still have been shipped.
  //
  // An upsert on the row's own unique key matches the existing row instead of inserting, so there
  // is no duplicate-key error left to abort anything, and the row that exists keeps what it says.
  // A read-first would not close this: the window between a read and an insert is the one this
  // file already documents over the earning credit.
  const identity = {
    orderId: refusal.orderId,
    movementKey: refusal.movementKey,
    reason: refusal.reason,
  };
  await client.ledger_refusals.upsert({
    where: { orderId_movementKey_reason: identity },
    create: { ...refusal, at: new Date() },
    // Nothing to change: the first row for this identity is the record, and a later call is the
    // same fact written twice.
    update: {},
  });
  return refusal;
};

export type SyncResult = {
  written: string[];
  skipped: string;
  /**
   * Why there is no earning row, when there is none. An empty `written` list used to be the only
   * answer this could give, and a caller could not tell "the row cannot earn yet" from "the row
   * cannot earn at all" from "something refused" - which is how a repair reported an undelivered
   * order as an order that reads settled with nobody paid (row 1073). Null means an earning was
   * written, or the order already carried one.
   */
  earningWhy?: "not-delivered-yet" | "destination-charge" | "cash-not-remitted" | "no-earning-to-write" | null;
  /**
   * Movements this order owes that the ledger could not compute or write, each one
   * also written to `ledger_refusals`. Never a silent skip: the whole reason the
   * wallet's number went wrong before was a movement nobody could see was missing.
   */
  refusals: LedgerRefusal[];
  /**
   * A debit the ledger owes and could not write, in words. Null when everything
   * owed is written. The loop gives up after three attempts because it can only
   * lose to a finite number of writers - but "gave up" must not look like "nothing
   * to do": the same refund event seen again with a larger amount builds the same
   * key, is refused every time, and would otherwise leave the difference silently
   * unrecorded.
   */
  dropped?: string | null;
};

/**
 * Claim up to `wantMinor` of an order's chargeback cap, and say what was granted.
 *
 * The plan that decides `wantMinor` is a read, and a read another pass can invalidate: two
 * disputes on one payment, synced at the same time, each read nothing charged back and each
 * debited the whole earning under its own key (rows 1434, 1437). A Mongo transaction is not
 * the answer here - the idempotency of this writer is create-then-catch-duplicate, and a
 * duplicate key inside a multi-document transaction can abort it, so "already written"
 * would arrive as "transaction aborted" and the retry would not converge.
 *
 * What bounds it is one document per order and one conditional increment: the filter and the
 * increment are applied as a single atomic write, so the loser's filter no longer matches and
 * it gets nothing. It then re-reads the counter and takes only what is left, which is what
 * lets a partially spent order still take its remainder.
 *
 * The counter is derived state; the ledger is the record of truth. `takenMinor` is the sum of
 * an order's chargeback debits less its chargeback credits - what `recordedRowsOf` computes -
 * so it can be rebuilt from the ledger, and every claim rebuilds it: before the increment, a
 * counter that reads higher than the ledger is corrected down to the ledger, guarded on the
 * value it was read at. That is what makes a leaked claim self-healing rather than permanent,
 * with no repair job to write.
 */
const claimChargebackMinor = async (
  client: any,
  input: { orderId: string; earningMinor: number; wantMinor: number; alreadyTakenMinor: number },
): Promise<number> => {
  const { orderId, earningMinor, wantMinor } = input;
  if (wantMinor <= 0) return 0;
  // The document first, so the conditional increment below has something to match. A create
  // that loses to another pass is fine: the row exists, which is all the increment needs.
  //
  // It is created carrying the money the ledger already shows taken for this order, not zero.
  // Capacity has to count every debit the wallet has given up, whatever wrote it and whatever
  // dispute, or a pass would hand out room another row has already spent - a legacy per-order
  // debit included, which is the one row this writer cannot attribute to a dispute.
  try {
    await client.chargeback_caps.upsert({
      where: { orderId },
      create: {
        orderId,
        earningMinor,
        takenMinor: Math.max(0, Math.min(earningMinor, input.alreadyTakenMinor)),
      },
      update: {},
    });
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    logSwallowedDuplicate("chargeback_caps.upsert", `order:${orderId}`, null, error);
  }
  // Reconcile before claiming. The ledger is the truth and this is the pass that just read
  // it: a counter above the ledger is a claim that was made and never became a row, and
  // trusting it would refuse a dispute the wallet can still cover - for good, because the
  // refusal's unique key swallows every later attempt to record the same thing.
  const observed = await client.chargeback_caps.findUnique({
    where: { orderId },
    select: { takenMinor: true },
  });
  const observedMinor = Math.max(0, Math.round(Number(observed?.takenMinor ?? 0)));
  const ledgerMinor = Math.max(0, Math.min(earningMinor, input.alreadyTakenMinor));
  if (observedMinor > ledgerMinor) {
    await client.chargeback_caps.updateMany({
      where: { orderId, takenMinor: observedMinor },
      data: { takenMinor: ledgerMinor },
    });
  }
  const claimed = await client.chargeback_caps.updateMany({
    where: { orderId, takenMinor: { lte: earningMinor - wantMinor } },
    data: { takenMinor: { increment: wantMinor } },
  });
  if (claimed?.count === 1) return wantMinor;
  // The filter did not match, so the counter moved past what this dispute could take. Read
  // it and take the remainder, guarded on the value just read.
  const row = await client.chargeback_caps.findUnique({
    where: { orderId },
    select: { takenMinor: true },
  });
  const taken = Math.max(0, Math.round(Number(row?.takenMinor ?? earningMinor)));
  const granted = Math.max(0, Math.min(wantMinor, earningMinor - taken));
  if (granted <= 0) return 0;
  const second = await client.chargeback_caps.updateMany({
    where: { orderId, takenMinor: taken },
    data: { takenMinor: { increment: granted } },
  });
  return second?.count === 1 ? granted : 0;
};

/**
 * Give a claim back when the debit it was made for did not land.
 *
 * The counter may only ever carry money the ledger holds: a claim whose write returned
 * "already" (a redelivery) or threw leaves a figure on the counter with no row behind it, and
 * that figure would refuse a later dispute the wallet could still cover. The caller releases
 * from a finally, so both of those paths give the claim back in the same pass; a claim that
 * leaks anyway is corrected by the next claim's reconcile, which reads the ledger.
 */
const releaseChargebackMinor = async (
  client: any,
  orderId: string,
  amountMinor: number,
): Promise<void> => {
  if (amountMinor <= 0) return;
  await client.chargeback_caps.updateMany({
    where: { orderId, takenMinor: { gte: amountMinor } },
    data: { takenMinor: { decrement: amountMinor } },
  });
};

/**
 * Bring one order's ledger rows up to date. Safe to call on every transition and
 * safe to call on a timer: the second call writes nothing.
 *
 * The earning row is the anchor. A refund's reversal is the difference between
 * what that row credited and what the order is worth now, so a reversal cannot be
 * written for an order that never earned.
 */
/**
 * Restate a settled order's commission against the rate now in force.
 *
 * The order's recorded fee is not touched. `platformFeeMinor` says what the platform took when the
 * intent was minted - it is the fee Stripe was told to take and the figure the earning was
 * computed against - and a rate change afterwards does not make that untrue. What changes is what
 * the order should have paid under the rate in force, and the difference is written as its own
 * movement under a key that names the rate it was computed at: a replay of the same settlement is
 * one row, and a second rate change is a second row measured from the first correction rather
 * than from the mint again.
 *
 * It refuses in two cases, and neither is silently absorbed:
 *   - the share cannot be computed, because an order of the same payment cannot say what it was
 *     worth before its coupon, so the split the charge used cannot be reproduced;
 *   - the correction is a debit the shop's balance cannot cover, which is what a paid-out seller
 *     looks like: the money has left the wallet, so there is nothing to take the correction from.
 *     The debit is refused whole rather than partly taken. A correction that took what was left
 *     and forgot the rest would restate the fee by an amount nobody decided, and the platform
 *     would have no row saying the rest was still owed.
 *
 * What it costs: three reads on every sync of an earned card order - the rate, this order's own
 * corrections, and the payment's orders. The rate is read on every pass rather than cached because
 * a cached rate is a second answer to "what is the commission", and the correction it would write
 * would be computed against a number the admin page no longer shows. A sync that finds nothing to
 * do writes nothing, so the steady state is reads and no rows.
 */
const applyFeeRestatement = async (args: {
  order: OrderForLedger;
  shopId: string;
  client: any;
  earning: PlannedEntry | null;
  written: string[];
  refusals: LedgerRefusal[];
}): Promise<void> => {
  const { order, shopId, client, earning, written, refusals } = args;
  // Only an order that has earned has a settlement to restate. A cash order's commission is not a
  // card fee at all, and an order the platform did not hold the money for was paid to the seller
  // directly: the platform took no fee from it, so there is no fee of the platform's to restate.
  if (!earning) return;
  if (isCashOnDelivery(order.paymentMethod)) return;
  if (order.fundsHeldBy !== "platform") return;
  // The marker, not the amount: the fee column defaults to 0, so a waived commission and a fee
  // nobody recorded both read 0. A restatement of an unrecorded fee would be an invented figure,
  // and `platformFeeRecordedAt` is the column that separates the two.
  if (!order.platformFeeRecordedAt) return;
  if (!order.paymentIntentId) return;

  const rateRead = await readPlatformFeeRate();
  // An unknown rate is not a rate. The charge falls back to the default because a buyer must not
  // be refused at the checkout, but a correction computed against a guessed rate is a real debit or
  // credit for a difference nobody decided - and it is keyed under a rate version that is not the
  // rate in force, so the pass that later reads the true rate writes the difference back. Between
  // the two, a seller who withdraws makes the correcting debit unfundable. Nothing is written and
  // the gap is recorded instead, on a key of its own so it can never be mistaken for a correction
  // at a real rate.
  if (!("rate" in rateRead)) {
    refusals.push(
      await recordRefusal(
        {
          orderId: order.id,
          shopId,
          movementKey: `order:${order.id}:fee_restated:rate-unknown`,
          entryType: SELLER_ENTRY.feeRestated,
          amountMinor: 0,
          amountUnknown: true,
          reason: "fee-restated-unwritable",
          detail:
            rateRead.unknown === "out-of-band"
              ? `the stored commission rate is not a rate this platform charges (${String(rateRead.stored)}), so no correction can be computed against it`
              : "the commission rate could not be read, so no correction can be computed against a guessed one",
        },
        client,
      ),
    );
    return;
  }
  const rate = rateRead.rate;
  const key = feeRestatementKeyOf(order.id, rate);
  const priorRows = (await client.ledger_entries.findMany({
    where: {
      orderId: order.id,
      account: SELLER_LEDGER_ACCOUNT,
      entryType: SELLER_ENTRY.feeRestated,
    },
    select: { direction: true, amountMinor: true, idempotencyKey: true },
  })) as Array<{ direction: string; amountMinor: number; idempotencyKey: string }>;
  // This rate's correction is already written. The index would refuse a second one anyway; this
  // read is what keeps the sync from offering it on every pass, for the reason the earning's own
  // read-first gives above: a duplicate inside a transaction aborts the caller.
  if (priorRows.some((row) => row.idempotencyKey === key)) return;

  // Signed as "how much the fee has already been raised": a debit adds, a credit subtracts. The
  // next correction is then the rest of the distance from the recorded fee to the current rate's
  // figure, and the corrections together land on that figure instead of overshooting it.
  const raisedMinor = priorRows.reduce((sum, row) => {
    const amount = rowAmountMinor(row.amountMinor, "applyFeeRestatement");
    return sum + (row.direction === "debit" ? amount : -amount);
  }, 0);

  const siblings = (await client.orders.findMany({
    where: { paymentIntentId: order.paymentIntentId },
    select: { id: true, total: true, discountAmount: true, shippingFeeMinor: true },
  })) as Array<{
    id: string;
    total: number | null;
    discountAmount: number | null;
    shippingFeeMinor: number | null;
  }>;

  const plan = planFeeRestatement({
    orderId: order.id,
    rate,
    siblings,
    recordedFeeMinor: Math.round(Number(order.platformFeeMinor ?? 0)),
    movedMinor: raisedMinor,
  });
  if (!plan.ok) {
    refusals.push(
      await recordRefusal(
        {
          orderId: order.id,
          shopId,
          movementKey: key,
          entryType: SELLER_ENTRY.feeRestated,
          amountMinor: 0,
          amountUnknown: true,
          reason: "fee-restated-unwritable",
          detail: `the commission at ${feeRateVersionOf(rate)} cannot be computed: ${plan.detail}`,
        },
        client,
      ),
    );
    return;
  }
  // The rate has not moved since the mint, or has already been restated: nothing to write. This is
  // the common case on every sync, and it is why the target is computed the way the charge was
  // split rather than per order - an approximation here would write a piastre nobody decided.
  if (plan.deltaMinor === 0) return;

  const debit = plan.deltaMinor > 0;
  if (debit) {
    const held = await shopLedgerNetMinor(shopId, client);
    if (held < plan.deltaMinor) {
      refusals.push(
        await recordRefusal(
          {
            orderId: order.id,
            shopId,
            movementKey: key,
            entryType: SELLER_ENTRY.feeRestated,
            amountMinor: plan.deltaMinor,
            reason: "fee-restated-unfunded",
            detail: `the shop's ledger holds ${held} minor units and the commission correction at ${feeRateVersionOf(rate)} needs ${plan.deltaMinor}: there is no balance to take it from, which is what a paid-out seller looks like`,
          },
          client,
        ),
      );
      return;
    }
  }

  const entry: PlannedEntry = {
    entryType: SELLER_ENTRY.feeRestated,
    direction: debit ? "debit" : "credit",
    amountMinor: Math.abs(plan.deltaMinor),
    // Effective now. The order has settled, so both directions are money the wallet holds today:
    // a debit takes back fee that was already taken, and a credit returns fee that was taken and
    // should not have been.
    availableAt: new Date(),
    memo: debit
      ? `Order ${order.id}: the commission rose to ${feeRateVersionOf(rate)}, so this is the difference`
      : `Order ${order.id}: the commission fell to ${feeRateVersionOf(rate)}, so this is the difference returned`,
    idempotencyKey: plan.key,
  };
  if ((await writePlanned(shopId, order.id, entry, client)) === "written") {
    written.push(entry.idempotencyKey);
  }
};

/**
 * What the shop's ledger holds right now, in minor units: every row's amount, signed by its own
 * direction.
 *
 * This is the position and not `availableMinor`, and the difference is deliberate. A correction is
 * not a withdrawal: it does not wait for a release date, and money a seller cannot withdraw yet is
 * still money the correction can be taken out of. What this figure answers is the question the
 * refusal asks - is there a balance at all - and a shop that has been paid out answers zero.
 *
 * A pending payout request is not a row, so it is not subtracted here; the withdrawal path checks
 * the balance again when it pays, which is where a request that no longer fits is refused.
 */
const shopLedgerNetMinor = async (shopId: string, client: any): Promise<number> => {
  const rows = await readShopLedger(shopId, {}, client);
  return rows.reduce((sum, row) => {
    const amount = rowAmountMinor(row.amountMinor, "shopLedgerNetMinor");
    return sum + (row.direction === "debit" ? -amount : amount);
  }, 0);
};

export const syncSellerLedgerForOrder = async (
  orderId: string,
  options: {
    refundEventId?: string;
    refundSettled?: boolean;
    refundSettledFromMarker?: boolean;
    barrier?: boolean;
    /**
     * The caller knows the release ANCHOR moved - the buyer's receipt was recorded, by them or by an
     * admin - so an earning row that already exists may have to be re-dated.
     *
     * Opt-in rather than always-on, because the cost property this file holds is that a re-sync of
     * an order that already earned reads no trust facts at all: every webhook and every sweep
     * touches orders that earned days ago, and reading the ladder on each of them to discover that
     * nothing moved is the cost this option exists to avoid. The confirmation paths are the only
     * callers that can move an anchor, and they say so.
     */
    reanchor?: boolean;
  } = {},
  client: any = prisma,
): Promise<SyncResult> => {
  const order = (await client.orders.findUnique({
    where: { id: orderId },
    select: ORDER_LEDGER_SELECT,
  })) as OrderForLedger | null;

  if (!order) return { written: [], skipped: "order-not-found", dropped: null, refusals: [] };
  if (!order.shopId) return { written: [], skipped: "order-has-no-shop", dropped: null, refusals: [] };

  const written: string[] = [];
  const shopId = String(order.shopId);

  // The shop's barrier, when this writer is running inside the caller's transaction. The
  // order read above is this transaction's first read, so the snapshot is already taken:
  // taking the barrier now means a payout that committed after it will make this write
  // conflict, and the caller's retry re-reads the balance and refuses. Without it a reversal
  // and a payout touch no common document and both commit from one snapshot.
  if (options.barrier === true) {
    await bumpWalletLock(client, shopId);
  }

  // The earning first, and its row is read back rather than assumed: an order that earned last week
  // under a different wait keeps the date it earned under, because the amount this file compares
  // against has to be the amount the ledger actually holds.
  //
  // The wait is read twice-on-purpose, in two steps. The entry's identity - its idempotency key and
  // its amount - does not depend on the wait, so this first build asks only "does this order earn at
  // all", and the trust ladder is read below, only when the row is genuinely going to be written. A
  // re-sync of an order that already earned therefore costs no trust reads: the common case is every
  // webhook, every sweep and every repair touching orders that earned days ago.
  const earning = earningEntryFor(order);
  // The named reason this order has no earning row, so a caller can say "waiting for its
  // delivery transition" instead of reporting a miss. The order is the same order the earning
  // was built from, so the two cannot disagree.
  let earningWhy: SyncResult["earningWhy"] = null;
  if (!earning) {
    if (isCashOnDelivery(order.paymentMethod)) {
      earningWhy = order.cashRemittedAt ? "no-earning-to-write" : "cash-not-remitted";
    } else if (order.fundsHeldBy !== "platform") {
      earningWhy = "destination-charge";
    } else if (order.status !== "Paid" || order.deliveryStatus !== "Delivered") {
      // Not a miss: the row earns at its delivery transition, and the ledger reads the fee by
      // then.
      earningWhy = "not-delivered-yet";
    } else if (!order.deliveredAt) {
      // Delivered with no date: the release cannot be dated, so nothing can be written until a
      // person or a backfill gives it one.
      earningWhy = "no-earning-to-write";
    } else {
      earningWhy = "no-earning-to-write";
    }
  }
  if (earning) {
    // Read first only so a row that is already there is not offered again. The index is
    // still the guard - the insert below is what refuses a second credit - but a duplicate
    // key inside a Mongo transaction aborts the whole transaction server-side, even though
    // the client catches it, and the caller's next statement then fails with
    // "Transaction ... has been aborted". Outside a transaction that costs nothing; inside
    // one, every later sync of an order that has already earned aborted its caller - which
    // is what stopped a second hand-settled refund on a partly refunded order from being
    // recorded at all (the settle's own sync, case-decision.ts).
    //
    // What this does NOT cover: it narrows that window and does not close it. A concurrent
    // writer can still make the insert duplicate between this read and the write, and that
    // aborts the caller's transaction exactly as it did before. A native upsert filtered on
    // idempotencyKey with $setOnInsert would close it - it matches the existing row instead
    // of inserting, so there is no duplicate-key error left to abort anything - and that is
    // the shape this should eventually take. It is not this cut: it changes writePlanned's
    // contract for every caller, which is a bigger change than a settlement key. Until then
    // this is a guard against the replay that happens every time, not a promise about the
    // race.
    //
    // And the hazard is not the earning credit's alone. The reversal loop below calls
    // writePlanned directly, and a duplicate reversal insert inside a transaction aborts its
    // caller the same way - which is why the paragraph over that loop says an event id has to
    // identify the movement.
    const already = await client.ledger_entries.findFirst({
      where: { idempotencyKey: earning.idempotencyKey },
      // The date comes back with the id, at no extra read: a row that is already there is the one
      // case where the release date can still have to move, and the move is decided here.
      select: { id: true, availableAt: true },
    });
    if (!already) {
      // The release date is decided once, here, and written onto the row: it is the date the seller
      // declared at shipment plus the buffer, both fixed by the time this runs, so a later change to
      // the shop's record or the admin's thresholds cannot restate a release that already happened.
      // That is the same property the schema comment on `releaseDelayDays` describes.
      const terms = await releaseTermsForShop(shopId, client);
      const planned =
        earningEntryFor(order, { bufferDays: terms.thresholds.releaseBufferDays }) ?? earning;
      if ((await writePlanned(shopId, order.id, planned, client)) === "written") {
        written.push(planned.idempotencyKey);
      }
    } else if (options.reanchor) {
      // THE ROW IS ALREADY THERE, AND THE ANCHOR JUST MOVED. `availableAt` is written only in the
      // upsert's `$setOnInsert`, so before this the buyer's confirmation recomputed a release date
      // and nothing wrote it: the row kept the date it was born with and the confirmation changed
      // nothing. That is the finding on this cut's first hand - five surfaces said the tap releases
      // the shop's money and the ledger never heard about it.
      //
      // The buffer is read for the same reason it is read on the insert arm, and the plan is the one
      // that arm would have written. What differs is the direction the write is allowed to take:
      //   - only earlier. A plan later than the stored date is not applied, because a later date is
      //     the platform holding money a rule has already released;
      //   - only while the stored date is still in the future. Once the money is available the date
      //     it became available is a fact, and restating it would rewrite a seller's statement.
      // The filter is the server's, so a concurrent writer cannot slip between the read and the
      // write; the local test only avoids sending a command that cannot match.
      const terms = await releaseTermsForShop(shopId, client);
      const replanned =
        earningEntryFor(order, { bufferDays: terms.thresholds.releaseBufferDays }) ?? earning;
      const stored = (already as { availableAt?: Date | null }).availableAt ?? null;
      const wanted = replanned.availableAt ? new Date(replanned.availableAt) : null;
      if (wanted && stored && wanted.getTime() < stored.getTime() && stored.getTime() > Date.now()) {
        await client.$runCommandRaw({
          update: "ledger_entries",
          updates: [
            {
              q: {
                idempotencyKey: replanned.idempotencyKey,
                $and: [
                  // Not yet available: a date the money has reached is history.
                  { availableAt: { $gt: { $date: new Date().toISOString() } } },
                  // And strictly later than the plan, so this can only ever move a release closer.
                  { availableAt: { $gt: { $date: wanted.toISOString() } } },
                ],
              },
              u: { $set: { availableAt: { $date: wanted.toISOString() } } },
              multi: false,
            },
          ],
        });
        written.push(`${replanned.idempotencyKey}:released-earlier`);
      }
    }
  }

  // What this order's rows currently say the seller kept: the credit, less every
  // reversal already written. A second refund compares against that and not
  // against the original credit, or it would take back the first refund's share
  // again and leave the wallet short by it.
  // The key comes back with the row because the chargeback arms are keyed per dispute:
  // the credit a won dispute writes is sized from the debit written under that
  // dispute's own key, and a debit written before the identity existed is found under
  // the legacy key instead. Reading the amount back rather than recomputing it is the
  // rule the per-order arm already states - a credit is what the ledger holds, never a
  // second opinion about what the order was worth.
  const recordedRowsOf = async () =>
    (await client.ledger_entries.findMany({
      where: { orderId: order.id, account: SELLER_LEDGER_ACCOUNT },
      select: { entryType: true, direction: true, amountMinor: true, idempotencyKey: true },
    })) as Array<{
      entryType: string;
      direction: string;
      amountMinor: number;
      idempotencyKey: string;
    }>;

  const totalsOf = (
    rows: Array<{ entryType: string; direction: string; amountMinor: number }>,
  ) => ({
    credited: rows
      .filter((row) => row.entryType === SELLER_ENTRY.earning && row.direction === "credit")
      .reduce((sum, row) => sum + row.amountMinor, 0),
    reversed: rows
      .filter((row) => row.entryType === SELLER_ENTRY.reversal && row.direction === "debit")
      .reduce((sum, row) => sum + row.amountMinor, 0),
    reversals: rows.filter((row) => row.entryType === SELLER_ENTRY.reversal).length,
    chargedBack: rows
      .filter((row) => row.entryType === SELLER_ENTRY.chargeback && row.direction === "debit")
      .reduce((sum, row) => sum + row.amountMinor, 0),
    chargebackReversed: rows
      .filter(
        (row) =>
          row.entryType === SELLER_ENTRY.chargebackReversal && row.direction === "credit",
      )
      .reduce((sum, row) => sum + row.amountMinor, 0),
  });

  // What the order is worth now. `netRevenueOf` only takes a refund off the
  // order's worth when its status says "refunded", and a partial refund leaves the
  // status where it was - so a settled partial refund would read as money the
  // seller still has, and the difference against the ledger would be zero. When the
  // caller has watched the money move, the order is viewed with the status its
  // refund has earned: the same rule a full refund uses, not a second one.
  const settledViewOf = (subject: OrderForLedger): OrderForLedger => {
    if (stateOf(subject.refundStatus) === "refunded") return subject;
    if (options.refundSettledFromMarker) {
      const settled = Math.round(Number(subject.refundSettledMinor ?? 0));
      return settled > 0 ? { ...subject, refundStatus: "refunded", refundedMinor: settled } : subject;
    }
    return options.refundSettled === true && Math.round(Number(subject.refundedMinor ?? 0)) > 0
      ? { ...subject, refundStatus: "refunded" }
      : subject;
  };

  // The reversal's key carries how many reversals this order already has, not a
  // value read off the order: the refunded amount can come back down when a case
  // is reopened, and a key built from it would collide with a later, genuine
  // refund and be mistaken for one already written.
  //
  // A count is not enough on its own. Two runs syncing the same order at the same
  // moment both read the same count and both compute the same next number; the
  // loser's insert hits the unique index, and if that were read as "already
  // written" its debit would be dropped - the same silent loss the old key caused,
  // moved from a value that decreases to a count that races. So the number is
  // allocated by the database: on a collision the rows are read again, which both
  // shows the winner's row and, because the amount owed is the difference against
  // them, usually leaves nothing left to write. The loop is bounded because it can
  // only lose to a finite number of concurrent writers.
  //
  // That re-read leaves nothing only when the colliding row is the same movement. A
  // caller that hands two different movements the same event id gets the loser's amount
  // back unchanged on every pass, and the loop ends by recording it as a refusal - which
  // is how a second hand-settled refund on one order lost its debit while the key was the
  // constant "case-settled". So an event id has to identify the movement, not the kind of
  // movement.

  // A chargeback is not a refund and is written whether or not the order ever
  // earned: if the bank takes money the platform collected before delivery, the
  // seller's wallet still carries the loss, and it may take the balance negative.
  // A chargeback may only take back money this wallet credited. `fundsHeldBy`
  // says the platform collected it, but collection is not the same as the seller
  // having earned it: an order disputed before it was delivered has no earning row,
  // and debiting the wallet for it would charge the seller for money that was never
  // theirs and is not in the balance. The test is the row, not the intent.
  //
  // Both arms are planned per dispute, from the disputes the provider reported on this
  // order. One key per order could not tell a second chargeback from a redelivery: the
  // second dispute's debit was read as already written (the bank took the money twice
  // and the wallet carried it once), and the single credit the old key allowed was
  // sized from whatever debit the order held, which on a second dispute is the first
  // dispute's - so a win on the second handed back money the bank had kept on the
  // first. An order with no dispute record keeps the per-order arm, and that arm still mints
  // the per-order key: a person who records a loss on an order before the provider reports the
  // dispute gets `order:<id>:chargeback` on an order that is days old, so these rows are not a
  // historical population and the keys written under that shape stay valid.
  const refusals: LedgerRefusal[] = [];
  const disputes = (await client.chargeback_disputes.findMany({
    where: { orderId: order.id },
    // The provider's own amount rides along: the shortfall a person reads has to say what
    // the bank took on this dispute, not only what the wallet could not give up.
    select: { disputeId: true, state: true, providerAmountMinor: true },
    orderBy: { openedAt: "asc" },
  })) as Array<{ disputeId: string; state: string; providerAmountMinor?: number | null }>;
  const chargebackRows = await recordedRowsOf();
  const chargebackTotals = totalsOf(chargebackRows);

  if (chargebackTotals.credited > 0) {
    if (disputes.length === 0) {
      const chargeback = chargebackEntryFor(order);
      if (chargeback && (await writePlanned(shopId, order.id, chargeback, client)) === "written") {
        written.push(chargeback.idempotencyKey);
      }

      // No credit is written here, and that is the fix this arm carries rather than an
      // omission. On this branch the order has no dispute row at all, so nothing on it says
      // the dispute was won: the only evidence available is the order's own markers, and the
      // case-reservation flow - the one this arm was written for - never stamps "disputed",
      // so those markers read clear on an order whose chargeback is still live. A credit on
      // them pays back money the bank may have kept, and it used to be written in the same
      // pass that booked the debit, so the wallet netted to zero and the statement showed a
      // loss and its reversal that both existed because nothing had said anything.
      //
      // The repair arm already judges this shape and refuses it: a per-order debit is
      // credited only when every dispute on the order is won, and with no dispute row it
      // logs that nothing says whether it was won and leaves it for a person
      // (seller-ledger-repair.job.ts, the legacy-key arm). That pass already judges every one
      // of these rows - its sixth arm selects exactly these debit rows, with no settle window -
      // and this arm no longer undoes that judgment on the next transition of the order.
      //
      // The debit above still stands: the bank did take the money, and the row is the record
      // of it. What is withheld is only the guess that it came back.
    } else {
      // Debits first, oldest dispute first, each capped by what the wallet still holds for
      // this order. The cap is claimed, not read: the plan below is a read, and a read
      // another pass can invalidate, so the conditional increment on the order's cap
      // document decides how much this dispute may actually debit (claimChargebackMinor).
      const earningMinor = Math.max(0, Math.round(Number(orderMoneyOf(order).sellerEarning ?? 0) * 100));
      // The orders sharing this payment, read once per sync rather than once per dispute:
      // the bank's figure is the payment's, so an order's share of it is its total over the
      // payment's total. A row with no payment intent - cash, or one written before the
      // column - reads nothing, and the share falls back to the order's own total.
      const paymentOrders =
        typeof order.paymentIntentId === "string" && order.paymentIntentId.length > 0
          ? ((await client.orders.findMany({
              where: { paymentIntentId: order.paymentIntentId },
              select: { id: true, total: true, isDeleted: true },
            })) as Array<{ id: string; total?: number | null; isDeleted?: boolean | null }>)
          : [];
      // Every order that carries the intent, deleted or not: the denominator must not omit one
      // the split would otherwise charge the whole figure to (see chargebackShareMinorOf).
      const livePaymentOrders = paymentOrders;
      // One row for a per-order loss, however many disputes the order carries: the second
      // dispute that finds the earning gone is the same loss, and a row per dispute is the
      // refusal collection counting it twice.
      let perOrderLossRecorded = false;
      // And one row per payment saying how its figure was split, because the split is the
      // app's arithmetic and nothing in the event says which item was disputed.
      let paymentSplitRecorded = false;
      for (const dispute of disputes) {
        if (dispute.state === "won") continue;
        const beforeRows = await recordedRowsOf();
        const beforeDebit = totalsOf(beforeRows);
        const takenMinor = Math.max(0, beforeDebit.chargedBack - beforeDebit.chargebackReversed);
        const ownKey = chargebackDisputeKeyOf(order.id, dispute.disputeId);
        // This dispute's own debit is already in the wallet. Then its share is recorded,
        // the "already taken" the plan reads is this row, and a shortfall would report the
        // same loss twice on a dispute that is fully accounted for.
        const ownDebitWritten = beforeRows.some((row) => row.idempotencyKey === ownKey);
        const shareMinor = chargebackShareMinorOf({
          orderId: order.id,
          orderTotal: order.total,
          providerAmountMinor: dispute.providerAmountMinor,
          orderChargebackLostMinor: order.chargebackLostMinor,
          paymentOrders,
        });
        const plan = chargebackEntryForDispute(order, {
          disputeId: dispute.disputeId,
          alreadyTakenMinor: takenMinor,
          shareMinor,
        });
        // A debit written before the identity existed is this dispute's own when the order
        // has one dispute and no per-dispute debit: the legacy key was the only key then, so
        // the row that took the earning was this dispute's. Without this the shortfall below
        // records the whole earning as a loss the platform carried, when the wallet gave it
        // up on this very dispute - a phantom loss in the collection a person works through
        // and may write off.
        const legacyRow = beforeRows.find(
          (row) => row.idempotencyKey === legacyChargebackKeyOf(order.id),
        );
        const legacyRowPresent = legacyRow !== undefined;
        const legacyDebitMinor = Math.round(Number(legacyRow?.amountMinor) || 0);
        const legacyDebitCoversThisDispute =
          disputes.length === 1 && !ownDebitWritten && legacyRowPresent;
        // What this dispute is asking the wallet for: the plan's capped amount, or, when the
        // plan found nothing left to take, what the bank says it took on this dispute.
        // What the bank says it took, or null when the event carried no figure at all.
        // Number(undefined) is NaN and NaN compares false against every bound, so a want built
        // from it made the shortfall below read as zero and vanish: a figure that disappears
        // without an error, in a money record. Unknown has to stay unknown here and reach the
        // refusal as unknown, not as the earning this service guessed at.
        const bankTookMinor =
          typeof dispute.providerAmountMinor === "number" && Number.isFinite(dispute.providerAmountMinor)
            ? Math.max(0, Math.round(dispute.providerAmountMinor))
            : null;
        // The split itself is the app's arithmetic: the provider reports one figure for the
        // payment, and nothing in the event says which of the payment's orders carried the
        // disputed item. Recorded once per order per payment - the collection's key makes a
        // second pass write nothing - with the error it carries stated plainly, and with the
        // fact that nothing in this tree can move money between shops.
        // Only when the share came from the apportionment. A dispute row with no figure takes
        // its share from the loss recorded on the order, which is this order's own amount and
        // was never split, so the sentence below would be false and would print "null" for the
        // bank's figure. The split exists for a payment figure spread across orders, and that
        // is exactly when the event carried a finite one.
        const splitApportioned =
          typeof dispute.providerAmountMinor === "number" && Number.isFinite(dispute.providerAmountMinor);
        if (!paymentSplitRecorded && livePaymentOrders.length > 1 && splitApportioned && shareMinor !== null) {
          paymentSplitRecorded = true;
          refusals.push(
            await recordRefusal({
              orderId: order.id,
              shopId,
              movementKey: `payment:${String(order.paymentIntentId)}:chargeback-split`,
              entryType: SELLER_ENTRY.chargeback,
              amountMinor: shareMinor,
              reason: "chargeback-payment-split",
              detail: `the bank took ${bankTookMinor} on a payment carrying ${livePaymentOrders.length} orders, so this order's share of it is ${shareMinor} minor units, apportioned by each order's total; the provider does not say which order's item was disputed, so the seller whose order carried it is under-charged by this split and the others are over-charged, while the platform's total loss stays right. There is no ledger adjustment endpoint in this tree: this row makes the split visible, it does not correct it`,
            }, client),
          );
        }
        const wantMinor = plan.entry
          ? plan.entry.amountMinor
          : Math.min(earningMinor, shareMinor ?? earningMinor);
        const granted =
          plan.entry && !ownDebitWritten
            ? await claimChargebackMinor(client, {
                orderId: order.id,
                earningMinor,
                wantMinor,
                alreadyTakenMinor: takenMinor,
              })
            : 0;
        let wroteMinor = 0;
        if (plan.entry && granted > 0) {
          let becameDebit = false;
          try {
            const outcome = await writePlanned(
              shopId,
              order.id,
              { ...plan.entry, amountMinor: granted },
              client,
            );
            if (outcome === "written") {
              wroteMinor = granted;
              becameDebit = true;
              written.push(plan.entry.idempotencyKey);
            }
          } finally {
            // The row was already there, or the write threw: give the claim back now. In a
            // finally rather than an else, because writePlanned rethrows anything that is not
            // a duplicate key, and a claim that outlived a thrown write would refuse this
            // dispute for good - the counter may only ever carry money the ledger holds.
            if (!becameDebit) await releaseChargebackMinor(client, order.id, granted);
          }
        }
        // A debit written under the per-order key on an order that now carries more than one
        // dispute belongs to none of them. Its loss is recorded once for the order and names no
        // dispute: a person reading it learns the wallet gave up money before either dispute
        // existed, which is true, and neither dispute is blamed for it.
        if (legacyRowPresent && !legacyDebitCoversThisDispute && !perOrderLossRecorded) {
          perOrderLossRecorded = true;
          // The per-order row's own amount, read off that row. `takenMinor` is the order's
          // whole chargeback total less its reversals, which on this order also carries a
          // per-dispute debit that is in the wallet and is nobody's loss: stating it here
          // would put a fabricated figure in a money record, and ledger_refusals is
          // append-only with a unique key, so the first figure written is the figure kept.
          const perOrderLossMinor = Math.max(
            0,
            Math.min(earningMinor, legacyDebitMinor),
          );
          refusals.push(
            await recordRefusal({
              orderId: order.id,
              shopId,
              movementKey: legacyChargebackKeyOf(order.id),
              entryType: SELLER_ENTRY.chargeback,
              amountMinor: perOrderLossMinor,
              reason: "chargeback-per-order-loss",
              detail:
                `this order's wallet had already given up ${perOrderLossMinor} of its ${earningMinor} minor-unit earning under the per-order key, before it carried more than one dispute, so no dispute on it can be named for that loss`,
            }, client),
          );
        }
        // Nothing left to debit is not nothing to record: the dispute took money the wallet
        // could not give up, and the platform carries it. Written where a person works
        // through the ledger's holes rather than dropped because the balance was empty.
        //
        // The figure is what this dispute took from the wallet, subtracted from what the bank
        // took - capped at the seller's earning, because the wallet cannot give up more than it
        // held. What the bank took above that earning is the platform's share of the loss and
        // is not recorded here; nothing in this writer records it.
        //
        // When the event carried no figure and nothing could be taken, the row still goes in
        // with no amount on it, because a dispute that took money nobody can price is what a
        // person needs to look at, and a number invented for it is a fabricated figure in a
        // money record. This arm does not cover every unpriced dispute: when the wallet still
        // has capacity, the plan sizes the debit at the remaining earning, nothing is refused,
        // and no row is written - the wallet gives up a figure nobody knows without a word.
        if (!ownDebitWritten && !legacyDebitCoversThisDispute) {
          const shortfallMinor =
            shareMinor === null ? null : Math.max(0, Math.min(earningMinor, shareMinor) - wroteMinor);
          const unquantified = shortfallMinor === null && wroteMinor === 0;
          if (unquantified || (shortfallMinor !== null && shortfallMinor > 0)) {
            refusals.push(
              await recordRefusal({
                orderId: order.id,
                shopId,
                movementKey: chargebackDisputeKeyOf(order.id, dispute.disputeId),
                entryType: SELLER_ENTRY.chargeback,
                amountMinor: shortfallMinor ?? 0,
                ...(unquantified ? { amountUnknown: true } : {}),
                reason: "chargeback-exceeds-earning",
                detail: unquantified
                  ? `dispute ${dispute.disputeId} took money the wallet could not give up, and neither the event nor the order carried an amount for it, so this loss cannot be priced: the order's ${earningMinor} minor-unit earning was already given up when it arrived`
                  : bankTookMinor === null
                    ? `the event carried no figure for dispute ${dispute.disputeId}, so this order's share came from the ${shareMinor} minor units recorded on the order; this dispute took ${wroteMinor} of the order's ${earningMinor} minor-unit earning, so ${shortfallMinor} minor units is the platform's share of it`
                    : `the bank took ${bankTookMinor} on dispute ${dispute.disputeId}, this order's share of it is ${shareMinor} minor units, and this dispute took ${wroteMinor} of the order's ${earningMinor} minor-unit earning, so ${shortfallMinor} minor units is the platform's share of it - the figure is capped at the seller's earning, and anything the bank took above that earning is not recorded here`,
              }, client),
            );
          }
        }
      }

      // Then the credits, one per won dispute, each sized by that dispute's own debit.
      const afterDebits = await recordedRowsOf();
      const rowsByKey = new Map(afterDebits.map((row) => [row.idempotencyKey, row]));
      // A debit written before the identity existed can be claimed by one win and one
      // only. That is not a flag any more: the legacy credit's key is per order, so a
      // second claim in the same pass writes the same key and `writePlanned` answers
      // "already" - and a flag would be re-initialised by a retry, which is a claim that
      // cannot carry across attempts. The guard that survives is the legacy credit row
      // itself, read below.
      for (const dispute of disputes) {
        if (dispute.state !== "won") continue;
        const ownDebit = rowsByKey.get(chargebackDisputeKeyOf(order.id, dispute.disputeId));
        let debitMinor = ownDebit ? Math.round(Number(ownDebit.amountMinor) || 0) : 0;
        let creditKey = chargebackWonKeyOf(order.id, dispute.disputeId);
        if (debitMinor <= 0) {
          const legacyDebit = rowsByKey.get(legacyChargebackKeyOf(order.id));
          const legacyCredit = rowsByKey.get(legacyChargebackWonKeyOf(order.id));
          // One debit keyed per order is claimed by one win, and only when the order's
          // disputes can attribute it: every dispute on the order has to be won. A key with
          // no dispute in it cannot say which chargeback the debit belongs to, so while any
          // dispute on the order is still open or was lost, crediting it would return money
          // for a chargeback the bank kept. Between crediting on a guess and not crediting
          // when it cannot tell, this does not credit - wherever the sync is called from,
          // which is why the count is here rather than in the repair arm that noticed it.
          const everyDisputeWon = disputes.length > 0 && disputes.every((other) => other.state === "won");
          if (legacyDebit && !legacyCredit && everyDisputeWon) {
            // Sized against what the wallet already holds back, not against the debit alone.
            // A credit a person wrote under their own key, or one written before the
            // disputes carried identity, is money already returned; crediting the debit a
            // second time would pay the seller twice for one chargeback, and the key this
            // path writes cannot see those rows because it is not the key they were written
            // under. A credit that belongs to a dispute's own debit is that dispute's, so it
            // is not netted here - netting it would under-credit a second dispute's win.
            const disputeCreditKeys = new Set(
              disputes.map((other) => chargebackWonKeyOf(order.id, other.disputeId)),
            );
            const alreadyBack = chargebackRows
              .filter(
                (row) =>
                  row.direction === "credit" &&
                  row.entryType === SELLER_ENTRY.chargebackReversal &&
                  !disputeCreditKeys.has(row.idempotencyKey),
              )
              .reduce((sum, row) => sum + Math.round(Number(row.amountMinor) || 0), 0);
            const remaining = Math.round(Number(legacyDebit.amountMinor) || 0) - alreadyBack;
            if (remaining > 0) {
              debitMinor = remaining;
              creditKey = legacyChargebackWonKeyOf(order.id);
            }
          }
        }
        const credit = chargebackWonEntryForDispute(order, { idempotencyKey: creditKey, debitMinor });
        if (credit && (await writePlanned(shopId, order.id, credit, client)) === "written") {
          written.push(credit.idempotencyKey);
        }
      }
    }
  }

  // The reversal is priced HERE, after this sync's chargeback movements, and the position is the
  // point. The net it is measured from is the credits less the bank's debits, and a won dispute is
  // a credit: priced before the chargeback block, a win this same sync writes was missing from the
  // net, so the reversal read as owed against a wallet that was about to hold more than it showed.
  // That is the safe direction of the same error the netting fixed - the seller under-reversed for
  // one pass and the next sweep corrected it - but a money figure that is right only after a second
  // pass is a figure two screens can disagree about. After the movements, the net is the one the
  // wallet will hold when this commit lands.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const rows = await recordedRowsOf();
    const totals = totalsOf(rows);
    if (totals.credited <= 0) break;
    // The net of every debit the order already carries, the bank's included: a chargeback debit is
    // not a refund, so it is not in `totals.reversed`, and pricing the reversal off the credits alone
    // wrote a second debit for money the bank had already taken.
    const reversal = reversalEntryFor(settledViewOf(order), recordedNetOf(totals), {
      reversalSeq: totals.reversals + 1,
      refundEventId: options.refundEventId,
    });
    if (!reversal) break;
    const outcome = await writePlanned(shopId, order.id, reversal, client);
    if (outcome === "written") {
      written.push(reversal.idempotencyKey);
      break;
    }
    // "already" means another run took this number first. The next pass re-reads
    // what it wrote; if its row already covers the money owed, nothing is left to
    // write and the loop ends with no second debit.
  }

  // Whatever is still owed after the attempts is a movement this run could not
  // write: named with the key and the amount so it can be repaired by hand.
  const afterTotals = totalsOf(await recordedRowsOf());
  const stillOwed =
    recordedNetOf(afterTotals) - (sellerEarningMinorOf(settledViewOf(order)) ?? 0);
  const dropped =
    afterTotals.credited > 0 && stillOwed > 0
      ? `reversal of ${stillOwed} minor units on order ${order.id} could not be written` +
        `${options.refundEventId ? ` under order:${order.id}:reversal:${options.refundEventId}` : ""}`
      : null;

  // A loss this wallet never held, recorded where a person can read it.
  //
  // Everything above plans a debit out of the seller's wallet, and the planner refuses one
  // for an order the platform did not collect: a destination charge paid the seller's
  // connected account at capture, so the money never entered this wallet and taking the
  // loss back here would charge the seller twice for one dispute. That refusal is right and
  // is not what this arm changes.
  //
  // What was missing is its other side. `reportedRevenueOf` subtracts `chargebackLostMinor`
  // from what the seller's screens report whatever `fundsHeldBy` says, and it should: the
  // seller did lose the money. But on an order whose funds the platform never held, no row
  // anywhere said the loss happened, so the seller saw a revenue lower than a balance that
  // was never touched, with nothing on either screen to explain the gap - and a person
  // reading the ledger found no entry for a loss the business had already taken.
  //
  // The row is not a debit and carries no money: it names the order, the key the debit would
  // have carried, the figure a person recorded, and where the money was taken instead. The
  // amount is `chargebackLostMinor`, the same column the screens subtract, so the record and
  // the sentence a seller reads cannot state different numbers.
  //
  // The holder comes from this file's own select (ORDER_LEDGER_SELECT, `fundsHeldBy`), and the
  // test below is the wider one on purpose: an order that does not say who held the funds is
  // not the platform's, so it is recorded rather than debited. Here a projection that dropped
  // the column would fall through to a wrong answer rather than a missing one - `undefined` is
  // not "platform", so every card order would get a holder-unknown row - which is why the
  // column is in that select and not left to arrive by accident.
  const holder = order.fundsHeldBy;
  const recordedLossMinor = Math.max(0, Math.round(Number(order.chargebackLostMinor ?? 0)));
  // What says a loss happened: a figure a person recorded, the stamp they left with it, or
  // the provider's own word that the payment was pulled back. Any of the three, because a
  // dispute that took money nobody priced is still a loss the wallet was not the place for.
  const lossSaidSo =
    recordedLossMinor > 0 || Boolean(order.chargebackLostAt) || stateOf(order.refundStatus) === "disputed";
  if (holder !== "platform" && lossSaidSo) {
    // One row per movement, keyed exactly as the debit above would have been: a redelivery
    // of the same dispute writes nothing new, and a second dispute on the same order is a
    // second loss rather than one already recorded.
    const openDisputes = disputes.filter((dispute) => dispute.state !== "won");
    const lossKeys = openDisputes.length
      ? openDisputes.map((dispute) => chargebackDisputeKeyOf(order.id, dispute.disputeId))
      : [legacyChargebackKeyOf(order.id)];
    // Two claims, two sentences. "The seller's own account took it" is a fact about where the
    // money was; "nobody wrote down who held it" is the absence of that fact, and a reader who
    // cannot tell the two apart cannot act on either.
    const detail =
      holder === "seller"
        ? recordedLossMinor > 0
          ? `a person recorded that ${recordedLossMinor} minor units were taken on this order, which was paid to the seller's own connected account, so nothing here debits it and the seller's balance does not show the loss`
          : `this order is marked as a loss and carries no amount, and it was paid to the seller's own connected account, so nothing here debits it and the loss cannot be priced from this record`
        : recordedLossMinor > 0
          ? `a person recorded that ${recordedLossMinor} minor units were taken on this order, and it does not say who held the funds, so nothing here debits it and nothing here says where the loss landed`
          : `this order is marked as a loss and carries no amount, and it does not say who held the funds, so neither the amount nor the place is recorded`;
    for (const movementKey of lossKeys) {
      refusals.push(
        await recordRefusal({
          orderId: order.id,
          shopId,
          movementKey,
          entryType: SELLER_ENTRY.chargeback,
          amountMinor: recordedLossMinor,
          ...(recordedLossMinor > 0 ? {} : { amountUnknown: true }),
          reason: holder === "seller" ? "chargeback-held-by-seller" : "chargeback-holder-unknown",
          detail,
        }, client),
      );
    }
  }

  // What is still owed and cannot be computed. Each of these is recorded rather than
  // skipped: a refund or a chargeback whose seller share cannot be sized is money
  // that moved with nothing in the wallet to show it, which is exactly the shape the
  // balance went wrong in before.
  const settledOrder = settledViewOf(order);
  // Not gated on a credit having been written: an order whose fee was never
  // recorded wrote no earning row at all, and that is the case this exists for. A
  // refund settled on it moved the buyer's money back and the wallet cannot say what
  // share of it was the seller's, so the gap is recorded whether or not anything was
  // credited.
  if (stateOf(settledOrder.refundStatus) === "refunded" && sellerEarningMinorOf(settledOrder) === null) {
    refusals.push(
      await recordRefusal({
        orderId: order.id,
        shopId,
        movementKey: `order:${order.id}:reversal`,
        entryType: SELLER_ENTRY.reversal,
        amountMinor: 0,
        reason: "earning-unknown",
        detail:
          "the platform fee was never recorded on this order, so neither the earning nor a settled refund's share can be computed",
      }, client),
    );
  }
  if (order.fundsHeldBy === "platform" && orderMoneyOf(order).sellerEarning === null) {
    // The row the debit would have been keyed on, so a second dispute on the same order
    // is a second hole rather than one already recorded: the same reason and a different
    // key is a different movement.
    const unknownKeys = disputes.length
      ? disputes
          .filter((dispute) => dispute.state !== "won")
          .map((dispute) => chargebackDisputeKeyOf(order.id, dispute.disputeId))
      : stateOf(order.refundStatus) === "disputed"
        ? [`order:${order.id}:chargeback`]
        : [];
    for (const movementKey of unknownKeys) {
      refusals.push(
        await recordRefusal({
          orderId: order.id,
          shopId,
          movementKey,
          entryType: SELLER_ENTRY.chargeback,
          amountMinor: 0,
          reason: "chargeback-unknown",
          detail:
            "the platform fee was never recorded on this order, so the chargeback's debit cannot be computed",
        }, client),
      );
    }
  }
  if (dropped) {
    refusals.push(
      await recordRefusal({
        orderId: order.id,
        shopId,
        movementKey: `order:${order.id}:reversal`,
        entryType: SELLER_ENTRY.reversal,
        amountMinor: Math.max(0, stillOwed),
        reason: "reversal-unwritable",
        detail: dropped,
      }, client),
    );
  }

  // The commission, last of all: every arm above can move what the shop's ledger holds, and the
  // refusal below reads that balance before it decides whether a debit can be taken.
  await applyFeeRestatement({ order, shopId, client, earning, written, refusals });

  return { written, skipped: "", earningWhy, dropped, refusals };
};

/**
 * The same sync, for a caller that is already inside the transaction that moved the money.
 *
 * This is the entry point the refund paths use, and the difference from the quiet one is the
 * whole point: it does not catch. A reversal that cannot be written throws, the transaction
 * that wrote the order's refunded state rolls back with it, and the caller's retry (or the
 * provider-backed sweep that re-reads the order) runs the pair again. The ledger and the
 * order therefore commit together or not at all, and the window where a shop's reservation
 * hold has stopped but the debit it becomes has not been written does not exist.
 *
 * What it costs: the transaction now carries the writer's reads (the order, the seller's
 * release delay, the order's own rows) and its insert, so it holds a snapshot for longer and
 * can lose a write conflict it would previously have won - and a ledger failure now fails a
 * refund record instead of being logged and skipped. The money has already moved at the
 * provider in every refunding path, so the failing side is the record, and the record is
 * what re-runs: nothing is paid twice, because the keys are the database's.
 */
export const syncSellerLedgerInTransaction = async (
  orderId: string,
  tx: Prisma.TransactionClient,
  options: { refundEventId?: string; refundSettled?: boolean; refundSettledFromMarker?: boolean } = {},
): Promise<SyncResult> => syncSellerLedgerForOrder(orderId, { ...options, barrier: true }, tx);

/** What a finished sync has to say to a person: its refusals, and any movement it lost. */
const reportSyncOutcome = (
  orderId: string,
  result: SyncResult,
  log: { error: (message: string) => void },
): void => {
  for (const refusal of result.refusals) {
    log.error(
      `[seller-ledger] REFUSED MOVEMENT: order ${orderId} owes ${refusal.entryType} under ${refusal.movementKey} and it cannot be written: ${refusal.reason} - ${refusal.detail}. Recorded in ledger_refusals; a person has to settle it.`,
    );
  }
  if (result.dropped) {
    log.error(
      `[seller-ledger] LOST MOVEMENT: ${result.dropped}. The repair sweep (jobs/seller-ledger-repair.job.ts) rewrites the rows it can derive from the order record; a movement it cannot derive still needs a person.`,
    );
  }
};

/**
 * Sync without ever failing the caller. Every caller of this is a request or a
 * job that has already done the thing the money is about: a delivery is marked, a
 * refund has settled. A 500 there would leave the seller unable to mark anything
 * delivered because the books were briefly unreachable, so the failure is logged
 * instead - and logged loudly, naming the order and the movement, because the row is
 * lost until something rewrites it. Two things can. This writer will, on the order's
 * next transition, and the repair sweep in jobs/seller-ledger-repair.job.ts will
 * whether or not there is one: it re-derives the rows an order record implies and
 * writes the ones that are missing. A movement the order record cannot derive is
 * still a person's problem, and the log line says which one it was.
 *
 * One path writes a refund and never calls this file at all: `decideCase`
 * (utils/case-decision.ts:662) refunds at the provider, turns the answer into
 * `refundStatus` at :901 and writes it at :1099-1110, and the sync at :536 in that
 * module is the completion path's, not the decision's. The reversal that decision owes
 * is written by the sweep's reversal arm.
 */
export const syncSellerLedgerQuietly = async (
  orderId: string,
  log: { error: (message: string) => void },
  options: { refundEventId?: string; refundSettled?: boolean; refundSettledFromMarker?: boolean; reanchor?: boolean } = {},
): Promise<void> => {
  try {
    const result = await syncSellerLedgerForOrder(orderId, options);
    reportSyncOutcome(orderId, result, log);
  } catch (error: any) {
    // Loud, and specific enough to repair by hand: there is no sweep that walks
    // orders into this ledger yet, and for a refunded order nothing transitions
    // again, so a lost reversal stays lost until somebody acts on this line. The
    // order id and the refund event are the two things needed to find it.
    log.error(
      `[seller-ledger] LOST MOVEMENT: could not write the ledger for order ${orderId}` +
        `${options.refundEventId ? ` (refund event ${options.refundEventId})` : ""}: ${error?.message}. ` +
        `The repair sweep (jobs/seller-ledger-repair.job.ts) rewrites what the order record can derive; a movement it cannot derive still needs a person.`,
    );
  }
};

export type LedgerRowForBalance = {
  orderId: string | null;
  entryType: string;
  direction: string;
  amountMinor: number;
  availableAt: Date | null;
  memo: string | null;
  createdAt: Date;
};

/** Every row of a shop's wallet, newest first. The balance is a sum over these. */
export const readShopLedger = async (
  shopId: string,
  options: { limit?: number } = {},
  // The client is a parameter, not the module's, because a caller inside a transaction
  // must read what that transaction sees. A defaulted parameter that the body ignored
  // would look transactional and read outside it, which is the read-decide-write shape
  // this exists to avoid.
  client: any = prisma,
): Promise<LedgerRowForBalance[]> => {
  // Both id types on the shop column, for the reason `reservedRefundHoldMinorForShop` gives in its
  // own comment: `ledger_entries.shopId` is `@db.ObjectId` and live rows hold the plain string too,
  // while Prisma casts every 24-hex string it is handed to an ObjectId before sending the filter.
  // A typed read saw only the half of a shop the app itself wrote, so every figure summed from
  // these rows was summed over part of the shop - and the balance is what a withdrawal is priced
  // from, so a missing row is a wrong figure and not a short list.
  const raw = await client.ledger_entries.aggregateRaw({
    pipeline: [
      { $match: { account: SELLER_LEDGER_ACCOUNT, shopId: orderIdEitherType(shopId) } },
      { $sort: { createdAt: -1 } },
      ...(options.limit ? [{ $limit: options.limit }] : []),
      {
        $project: {
          orderId: 1,
          entryType: 1,
          direction: 1,
          amountMinor: 1,
          availableAt: 1,
          memo: 1,
          createdAt: 1,
        },
      },
    ],
  });
  if (!Array.isArray(raw)) {
    throw new Error(`ledger for shop ${shopId}: the database reply was not a list of rows`);
  }
  return (raw as any[]).map((row) => {
    const parsed = parseMongoValue(row) as Record<string, any>;
    // The typed read refused an undated row with `P2032`, and the gap read beside this one exists
    // to name it. Reproduced rather than dropped, so an undated row cannot quietly leave a balance.
    if (!(parsed?.createdAt instanceof Date)) throw unreadableCreatedAt(parsed?.createdAt);
    return {
      orderId: (parsed.orderId ?? null) as string | null,
      entryType: String(parsed.entryType ?? ""),
      direction: String(parsed.direction ?? ""),
      amountMinor: parsed.amountMinor as number,
      availableAt: (parsed.availableAt ?? null) as Date | null,
      memo: (parsed.memo ?? null) as string | null,
      createdAt: parsed.createdAt as Date,
    };
  });
};

/**
 * Money a case is holding: the seller's share of every frozen order whose money
 * has already matured into the wallet.
 *
 * A hold is a state and not a movement, so it is not a ledger row and it is not
 * written here - the case record owns it. It is computed from the rows that exist
 * (never from the order's total) so the figure can only ever be money the wallet
 * already counts: holding a release that has not happened yet would take the same
 * money off twice.
 */
export const heldMinorForShop = async (
  shopId: string,
  client: any = prisma,
): Promise<number> => {
  // One read for both halves, the shape `reservedRefundHoldMinorForShop` already uses: the shop's
  // frozen orders, and each order's ledger rows hanging off it through a `$lookup`. Both id types
  // on every column that can hold one, because `orders.shopId`, `ledger_entries.shopId` and
  // `ledger_entries.orderId` are `@db.ObjectId` and live rows hold the plain string too, while a
  // typed filter is cast to an ObjectId before it is sent. A typed read saw only the half of a shop
  // the app itself wrote, so the hold was computed over part of the shop - and the hold is money
  // subtracted from what a seller may withdraw, so a frozen order it could not see was money the
  // wallet offered to pay out while a case was holding it.
  //
  // `fundsFrozenAt: { $ne: null }`, not `{ $exists: true }`: the release writes an explicit null
  // (case-decision.ts sets fundsFrozenAt: null), and a released case kept its earning in this
  // figure for the life of the order. Measured on a real mongod: `$ne: null` answers the typed
  // `not: null` exactly - present and dated, never absent and never null.
  const rawOrders = await client.orders.aggregateRaw({
    pipeline: [
      { $match: { shopId: orderIdEitherType(shopId), fundsFrozenAt: { $ne: null } } },
      { $project: { _id: 1 } },
      {
        $lookup: {
          from: "ledger_entries",
          let: { orderKey: "$_id" },
          pipeline: [
            {
              $match: {
                account: SELLER_LEDGER_ACCOUNT,
                shopId: orderIdEitherType(shopId),
                entryType: {
                  $in: [
                    SELLER_ENTRY.earning,
                    SELLER_ENTRY.reversal,
                    SELLER_ENTRY.chargeback,
                    // A restated commission is a movement on this order's money: a debit when the
                    // rate rose takes part of the hold with it, and leaving it out would report a
                    // hold on money the wallet no longer holds - the same over-release this arm
                    // exists to prevent, arriving from the fee side.
                    SELLER_ENTRY.feeRestated,
                  ],
                },
              },
            },
            {
              // Both sides of each frozen order's credit, because a hold is money the wallet still
              // counts: a reversal already written on the same order took that money back, and
              // holding it as well would show a seller holding what they no longer have. Measured
              // on a real store: earning 9000 matured, release, reopen, refund settles as a 9000
              // reversal - the raw credits alone read held 9000 on a credit whose net is 0.
              //
              // The row's `orderId` in both forms against the order's own `_id`, so a row stored the
              // other way from its order is reached: a typed re-read lost exactly that row (3396),
              // and `$ifNull` because the column is nullable - a withdrawal's debit belongs to no
              // order, and `$toString` of a missing value must answer "no match" rather than fail.
              $match: {
                $expr: {
                  $or: [
                    { $eq: ["$orderId", "$$orderKey"] },
                    {
                      $eq: [
                        { $toString: { $ifNull: ["$orderId", ""] } },
                        { $toString: "$$orderKey" },
                      ],
                    },
                  ],
                },
              },
            },
            { $project: { orderId: 1, entryType: 1, direction: 1, amountMinor: 1, availableAt: 1 } },
          ],
          as: "rows",
        },
      },
    ],
  });
  const frozen = orderRowsFromRaw(rawOrders, `frozen orders for shop ${shopId}`);
  if (frozen.length === 0) return 0;

  const now = Date.now();
  const held = new Map<string, number>();
  for (const stored of frozen) {
    const orderId = String(stored.id);
    const rows = stored.rows;
    // A reply whose `rows` is not a list is a reply this reader cannot read, which is a throw and
    // not an empty hold - an empty hold is a figure a payout decision would spend.
    if (!Array.isArray(rows)) {
      throw new Error(`ledger rows for order ${orderId}: the database reply was not a list of rows`);
    }
    for (const row of rows as Array<Record<string, any>>) {
      const amount = rowAmountMinor(row.amountMinor, "heldMinorForShop");
      // The row's own direction, not its type. An earning is a debit when a coupon took
      // the order's charge to zero and left it owing the platform's fee, so a reader that
      // added every sale_earning row would add the fee the shop owes - reporting a hold on
      // an order whose net is negative. Read from the row, the same figure the balance
      // reads, so the two cannot disagree about which way a movement went.
      // The bank taking the order's money is the same shape as a refund taking it back:
      // both are money the order no longer has, so a hold that ignored the chargeback would
      // report a debt on an order whose net is zero - the mirror of the over-release.
      if (row.entryType === SELLER_ENTRY.reversal || row.entryType === SELLER_ENTRY.chargeback) {
        // A reversal is money already gone, so it nets whether or not the credit matured.
        held.set(orderId, (held.get(orderId) ?? 0) - amount);
        continue;
      }
      // A restated commission has no release date of its own: it is a correction to a fee, decided
      // after the order settled, so it nets whatever its date says - and its direction, because a
      // rate that fell hands money back and must not be subtracted like a debit.
      if (row.entryType === SELLER_ENTRY.feeRestated) {
        const signed = row.direction === "debit" ? -amount : amount;
        held.set(orderId, (held.get(orderId) ?? 0) + signed);
        continue;
      }
      // An earning row's own direction, because it is not always a credit: a coupon that
      // took the order's charge to zero leaves it owing the platform's fee, and that row
      // is a debit. Adding it reported a hold on an order whose net is negative, and this
      // figure is what a payout decision reads.
      const signed = row.direction === "debit" ? -amount : amount;
      const at = row.availableAt ? new Date(row.availableAt as any).getTime() : null;
      if (at === null || Number.isNaN(at) || at > now) continue;
      held.set(orderId, (held.get(orderId) ?? 0) + signed);
    }
  }

  let total = 0;
  for (const amount of held.values()) total += Math.max(0, amount);
  return total;
};

/**
 * The seller's share of every refund that is committed but has not settled.
 *
 * A reservation is not a movement: `refundStatus` sits in one of
 * `RESERVATION_REFUND_STATES` and `refundedMinor` already carries the amount, but the
 * buyer does not have the money back yet and the reversal row is not written. The order
 * is still worth its full amount to the seller, so that share is in `availableMinor` and
 * a seller can ask for it - and when the refund settles the reversal takes it back, out
 * of money that may already be on its way out of the platform.
 *
 * So the share the reversal will take is held from the moment the reservation exists.
 * The figure is not a second formula for that share: it is `reversalEntryFor`'s own
 * answer for the order, asked with the status its refund has earned (the same
 * `refundStatus: "refunded"` view `settledViewOf` builds when a caller has watched the
 * money move), against the rows the order has already put in the wallet. When the refund
 * settles, the hold leaves the sum in the same read that the reversal row joins it, so
 * the seller's available figure does not move: the money was held, then it was taken.
 *
 * Only money the wallet counts can be held - the same rule `heldMinorForShop` follows.
 * The rows counted here are the order's matured earning credits less every reversal
 * already written, so an order whose earning is still inside its release delay
 * contributes nothing: its share is not in `availableMinor` yet, and holding it would
 * take the seller's other money instead.
 */
export const reservedRefundHoldMinorForShop = async (
  shopId: string,
  client: any = prisma,
): Promise<number> => {
  // One read for both halves of the figure. This used to be two raw aggregations: the shop's
  // refund-populated orders, then their ledger rows, with the second match built in JavaScript from
  // the ids the first one returned. Two reads on a money path are two chances to disagree - the
  // second match was a list of ids assembled between the two replies, so the two reads could see
  // different rows - and the server can run both matches itself, per order, in one pipeline.
  //
  // Both types on both shop columns, and for the same reason: `orders.shopId` and
  // `ledger_entries.shopId` are `@db.ObjectId` and live rows hold the plain string too. For one shop
  // in the scratch database that is 40 refund-ish orders split 34 objectId-typed and 6 string-typed,
  // so a typed read sees one half of the shop - and the hold is then computed correctly over the
  // wrong population. Prisma cannot express `$in: [{ $oid }, string]` against an `@db.ObjectId`
  // field, so both matches are the raw form `orderIdEitherType` builds, the idiom this service
  // already uses on order_cases and order_events.
  //
  // The order's columns come from one list: the outer `$project` is `orderLedgerProjection()`,
  // derived from ORDER_LEDGER_SELECT, so a column added to that list reaches the raw read without a
  // second edit - the one direction that must never be missed. The ledger rows project the five
  // fields the hold reads and nothing else.
  //
  // The join key is the order's own `_id`, matched against both forms a ledger row's `orderId` holds:
  // the value itself, and its text form. Both arms are needed whichever way the order is keyed,
  // because the read this replaces matched every id in both forms unconditionally - a row stored the
  // other way from its order is the same two-form problem one level down, and the one a typed re-read
  // lost (row 3396).
  const rawOrders = await client.orders.aggregateRaw({
    pipeline: [
      {
        $match: {
          shopId: orderIdEitherType(shopId),
          refundStatus: { $in: [...RESERVATION_REFUND_STATES] },
        },
      },
      { $project: orderLedgerProjection() },
      {
        $lookup: {
          from: "ledger_entries",
          let: { orderKey: "$_id" },
          pipeline: [
            {
              $match: {
                account: SELLER_LEDGER_ACCOUNT,
                shopId: orderIdEitherType(shopId),
              },
            },
            {
              $match: {
                $expr: {
                  $or: [
                    // The row's `orderId` stored the same way the order's `_id` is.
                    { $eq: ["$orderId", "$$orderKey"] },
                    // The row's `orderId` stored the other way. The read this replaces matched every
                    // id in both forms unconditionally, so a ledger row written as an ObjectId under
                    // a string-keyed order - and the mirror - was reached; matching only the order's
                    // own form would drop exactly the rows row 3396 is about. `$ifNull` because the
                    // column is nullable: a withdrawal's debit belongs to no order, and `$toString`
                    // of a missing value must answer "no match" rather than fail the read.
                    {
                      $eq: [
                        { $toString: { $ifNull: ["$orderId", ""] } },
                        { $toString: "$$orderKey" },
                      ],
                    },
                  ],
                },
              },
            },
            {
              $project: {
                orderId: 1,
                entryType: 1,
                direction: 1,
                amountMinor: 1,
                availableAt: 1,
              },
            },
          ],
          as: "rows",
        },
      },
    ],
  });
  if (!Array.isArray(rawOrders)) {
    throw new Error(`orders for shop ${shopId}: the database reply was not a list of rows`);
  }
  // `orders.id` is `@map("_id")`, so a stored document carries `_id` and no `id`, and an inclusion
  // projection hands `_id` back by default. Renamed here, the way `order-case-rows.ts` does it, so
  // the rows below are `OrderForLedger` and not a second shape of order.
  const orders = (rawOrders as any[])
    .map((row) => {
      const parsed = parseMongoValue(row) as Record<string, any>;
      if (parsed && parsed._id !== undefined && parsed.id === undefined) parsed.id = parsed._id;
      return parsed;
    })
    .filter((row) => String(row?.id ?? "")) as Array<Record<string, any>>;
  if (orders.length === 0) return 0;

  const now = Date.now();
  return orders.reduce((sum, stored) => {
    const order = stored as OrderForLedger;
    const mine = ledgerRowsOf(stored, shopId);
    // What this order has already put in the wallet, which is what a reversal could take
    // back: its earning credits once their release has matured, less the reversals it
    // already carries. A credit still waiting for its release is not available money and
    // is not held here - when it matures it enters this sum, and by then the reservation
    // is either settled or still standing.
    const credited = mine
      .filter((row) => row.entryType === SELLER_ENTRY.earning && row.direction === "credit")
      .reduce((total, row) => {
        const at = row.availableAt ? new Date(row.availableAt).getTime() : null;
        if (at === null || Number.isNaN(at) || at > now) return total;
        return total + rowAmountMinor(row.amountMinor, "reservedRefundHoldMinorForShop");
      }, 0);
    const reversed = mine
      .filter((row) => row.entryType === SELLER_ENTRY.reversal && row.direction === "debit")
      .reduce(
        (total, row) =>
          total + rowAmountMinor(row.amountMinor, "reservedRefundHoldMinorForShop"),
        0,
      );
    const recordedNet = credited - reversed;
    if (recordedNet <= 0) return sum;

    const reversal = reversalEntryFor(
      { ...order, refundStatus: "refunded" },
      recordedNet,
      { reversalSeq: mine.filter((row) => row.entryType === SELLER_ENTRY.reversal).length + 1 },
    );
    return sum + (reversal ? reversal.amountMinor : 0);
  }, 0);
};

/**
 * The ledger rows a `$lookup` hung off one order, decoded.
 *
 * A raw read is exactly where a missing column would otherwise become 0, so the amount goes through
 * the same reader the typed path used: `rowAmountMinor` refuses a row whose amount was never read
 * rather than counting it as zero, and `seller-held-netting.spec.ts` pins that refusal. A reply whose
 * `rows` is not a list is a reply this function cannot read, which is a throw and not an empty hold -
 * an empty hold is a figure a payout decision would spend.
 */
const ledgerRowsOf = (
  stored: Record<string, any>,
  shopId: string,
): Array<{
  orderId: string;
  entryType: string;
  direction: string;
  amountMinor: number;
  availableAt: Date | null;
}> => {
  const raw = stored?.rows;
  if (!Array.isArray(raw)) {
    throw new Error(`ledger rows for shop ${shopId}: the database reply was not a list of rows`);
  }
  return raw.map((row) => {
    const decoded = parseMongoValue(row) as Record<string, any>;
    return {
      orderId: String(decoded.orderId ?? ""),
      entryType: String(decoded.entryType ?? ""),
      direction: String(decoded.direction ?? ""),
      amountMinor: rowAmountMinor(decoded.amountMinor, "reservedRefundHoldMinorForShop"),
      availableAt: (decoded.availableAt ?? null) as Date | null,
    };
  });
};

/**
 * What the wallet deliberately leaves out: orders whose money Stripe transferred
 * straight to the seller's own connected account at capture.
 *
 * These are not a balance and nothing may withdraw them - the seller already has
 * them - but a screen that shows a smaller number than the seller expects has to
 * say why, and this is the why. Once no order can be paid this way the figure
 * goes to zero on its own.
 */
export const paidDirectlyToSellerMinor = async (shopId: string): Promise<number> => {
  // The absence is tested here and not in the where clause on purpose: an order
  // paid before the switch has no `fundsHeldBy` field at all, and a filter cannot
  // be trusted to match a field that is not there - this repository has already
  // been bitten by that on a required column (packages/libs/mongo/unset.ts). The
  // population is a shop's paid orders, which the wallet's own read already
  // covers, and the figure falls to zero on its own once no order can be paid
  // this way.
  // Both id types on the shop, for the reason the hold gives in its own comment: a typed filter is
  // cast to an ObjectId before it is sent, so the orders written by a hand seed or a restore were
  // outside the population and this figure named money the seller does not hold.
  const orders = orderRowsFromRaw(
    await prisma.orders.aggregateRaw({
      pipeline: [
        { $match: { shopId: orderIdEitherType(shopId), status: "Paid", isDeleted: false } },
        { $project: orderLedgerProjection() },
      ],
    }),
    `paid orders for shop ${shopId}`,
  ) as unknown as OrderForLedger[];

  return orders.reduce((sum, order) => {
    // Cash is not in this figure at all. A cash order's money is the courier's
    // until it is remitted, so it is waiting on a remittance rather than paid
    // out by Stripe, and the wallet reports it as money that is not a promise
    // yet rather than as money somebody else is holding for the seller.
    if (isCashOnDelivery(order.paymentMethod)) return sum;
    // Only an order that says the money went to the seller counts as paid to the
    // seller. An absent value is not that answer: it is an order whose fee write
    // failed, and calling it "already yours" tells the seller they hold money the
    // platform may be sitting on. Those are counted by `unattributedMinorForShop`
    // instead, and the wallet says it does not know.
    if (order.fundsHeldBy !== "seller") return sum;
    const earning = sellerEarningMinorOf(order);
    // A negative share is money the shop owes on a coupon-zeroed order, so it comes
    // off the figure rather than being dropped: dropping it made the shop's balance
    // read higher than the money that exists.
    return typeof earning === "number" ? sum + earning : sum;
  }, 0);
};

/**
 * Money the wallet cannot place: orders whose destination was never recorded.
 *
 * `fundsHeldBy` is written with the fee, inside the try/catch that lets a failed
 * fee write go on with the checkout. An order that survived that catch has no
 * destination on it, and no read can recover which side holds its money without
 * asking Stripe for the intent. Rather than guess in either direction - counting
 * it as the seller's, which would pay out money the platform holds, or as already
 * paid, which would tell the seller they have money they may not - the wallet
 * excludes it from both figures and reports it here as a gap, with the orders
 * named so somebody can go and look.
 */
/**
 * When this shop's ledger began: the oldest row it has.
 *
 * The oldest row can be one the driver cannot convert, and this read is the start of two
 * other figures (`unattributedMinorForShop`, `feeUnknownForShop`), so a malformed row here
 * would have kept the wallet answering 500 after the balance itself was fixed. When the
 * first read fails on a conversion it finds the rows that cannot be read and asks again for
 * the oldest of the rest: the ledger begins at the oldest row it can date.
 */
export const ledgerStartOf = async (shopId: string): Promise<Date | null> => {
  // Both id types on the shop, for the reason `readShopLedger` gives: the ledger's first row bounds
  // two figures, and a row the typed filter could not see moved the bound forward - so orders paid
  // before the shop's real first row fell inside a window that starts too late.
  const oldest = async (exclude: string[] = []) => {
    const raw = await prisma.ledger_entries.aggregateRaw({
      pipeline: [
        {
          $match: {
            account: SELLER_LEDGER_ACCOUNT,
            shopId: orderIdEitherType(shopId),
            ...(exclude.length ? { _id: { $nin: orderIdsEitherType(exclude).$in } } : {}),
          },
        },
        { $sort: { createdAt: 1 } },
        { $limit: 1 },
        { $project: { createdAt: 1 } },
      ],
    });
    if (!Array.isArray(raw)) {
      throw new Error(`the first ledger row for shop ${shopId}: the database reply was not a list of rows`);
    }
    const first = (raw as any[])[0];
    if (!first) return null;
    const parsed = parseMongoValue(first) as Record<string, any>;
    // An undated row sorts first and is not a date; the retry below exists to step over it.
    if (!(parsed?.createdAt instanceof Date)) throw unreadableCreatedAt(parsed?.createdAt);
    return { createdAt: parsed.createdAt as Date };
  };
  let first: { createdAt: Date } | null;
  try {
    first = await oldest();
  } catch (error) {
    if (!isConversionFailure(error)) throw error;
    const unreadable = await findLedgerRowsWithoutCreatedAt(shopId);
    first = await oldest(unreadable.ids);
  }
  return first?.createdAt ? new Date(first.createdAt) : null;
};

/**
 * What the shop's discounts cost it, in piastres, over the orders it earned on.
 *
 * A coupon comes out of the seller's money, not the platform's: the buyer pays the
 * discounted total, the commission is taken from that, and the seller's earning is
 * what is left. So the discount belongs in the wallet as its own line. Folding it
 * into a figure called "earned" would hide the seller's largest deduction on the
 * orders where it happened, and a seller reading only the net has no way to see
 * whether a coupon campaign paid for itself.
 */
export const discountMinorForShop = async (shopId: string): Promise<number> => {
  // One read, both id types on both columns, for the reason the sibling hold gives in its own
  // comment: `orders.shopId`, `ledger_entries.shopId` and `ledger_entries.orderId` are
  // `@db.ObjectId` and live rows hold the plain string as well - a hand seed, a restore or a
  // one-off script writes it - while Prisma casts every 24-hex string it is handed to an ObjectId
  // before it sends the filter. The cast normalises the query, not the stored value, and MongoDB
  // compares types as well as values, so the typed read saw only the half of a shop written the
  // way the app writes it, and the coupon line was then computed correctly over the wrong
  // population: a seller's wallet showing less discount than the shop gave, in the direction
  // nobody can see. Measured on Prisma 6.10.1 against a real single-node `rs0` replica set: a
  // shop whose orders are stored as strings came back 0 of 2, a shop whose ledger rows carry a
  // string `shopId` 0 of 1, and a shop holding both forms 1 of 3.
  //
  // The order's columns come from the list the sibling projects, `orderLedgerProjection()`, so a
  // column added to `ORDER_LEDGER_SELECT` reaches this read without a second edit. The coupon
  // column is the one addition, because the ledger's own list does not price a discount.
  //
  // The population is the orders this shop has an earning row on, and the join key is the order's
  // own `_id` matched against both forms a ledger row's `orderId` holds, so a row stored the other
  // way from its order is reached as well - the two-form problem one level down (row 3396).
  const rawOrders = await prisma.orders.aggregateRaw({
    pipeline: [
      { $match: { shopId: orderIdEitherType(shopId) } },
      { $project: { ...orderLedgerProjection(), discountAmount: 1 } },
      {
        $lookup: {
          from: "ledger_entries",
          let: { orderKey: "$_id" },
          pipeline: [
            {
              $match: {
                account: SELLER_LEDGER_ACCOUNT,
                shopId: orderIdEitherType(shopId),
                entryType: SELLER_ENTRY.earning,
              },
            },
            {
              $match: {
                $expr: {
                  $or: [
                    // The row's `orderId` stored the same way the order's `_id` is.
                    { $eq: ["$orderId", "$$orderKey"] },
                    // The row's `orderId` stored the other way. `$ifNull` because the column is
                    // nullable: a withdrawal's debit belongs to no order, and `$toString` of a
                    // missing value must answer "no match" rather than fail the read.
                    {
                      $eq: [
                        { $toString: { $ifNull: ["$orderId", ""] } },
                        { $toString: "$$orderKey" },
                      ],
                    },
                  ],
                },
              },
            },
            { $project: { _id: 1 } },
          ],
          as: "earningRows",
        },
      },
      // An order with no earning row for this shop is not one the shop was paid on, so a coupon
      // it carried is not the seller's cost. Dropped here rather than in JavaScript afterwards,
      // so the read answers the population itself rather than a superset of it.
      { $match: { "earningRows.0": { $exists: true } } },
      // The rows are not read; only their existence was the question.
      { $project: { earningRows: 0 } },
    ],
  });
  const orders = orderRowsFromRaw(rawOrders, `orders for shop ${shopId}`) as Array<{
    discountAmount: number | null;
    total: number | null;
    refundedMinor: number | null;
    refundStatus: string | null;
    refundSettledMinor: number | null;
    refundUnattributedAt: Date | null;
    paymentIntentId?: string | null;
  }>;
  if (orders.length === 0) return 0;

  // Prorated by what the seller kept, and the kept fraction is `netRevenueOf`'s answer -
  // the same function the revenue line is built from, read the same way
  // `product-line-totals.ts` reads it. `refundedMinor` alone cannot say what the seller
  // kept: it is the commitment column, written at the full total the moment a refund is
  // committed or reserved, so prorating on it cut the coupon line for a refund nobody had
  // sent yet - and on a full reservation it dropped the line to zero while the order still
  // counted at full value on the revenue line beside it. A settled partial now cuts the
  // line in proportion, a reservation leaves it at full, and a fully refunded order
  // contributes nothing because nothing stayed with them.
  return withPaymentDrift(orders, await readPaymentDrifts(prisma)).reduce((sum, order) => {
    const discount = Math.round(Number(order.discountAmount ?? 0) * 100);
    if (discount <= 0) return sum;
    const totalMinor = Math.round(Number(order.total ?? 0) * 100);
    // An order worth nothing contributes nothing. The coupon line exists to show the
    // discount the seller carried on orders it earned on; a zero-total order earned
    // nothing - the whole entitlement was clamped to zero, and that clamp is the
    // platform's cost, not the seller's. The kept fraction is 0 here by definition,
    // which is also why this branch cannot use the const below it.
    if (totalMinor <= 0) return sum;
    const keptFraction = Math.max(0, Math.min(1, netRevenueOf(order) / (totalMinor / 100)));
    return sum + Math.round(discount * keptFraction);
  }, 0);
};

export const unattributedMinorForShop = async (
  shopId: string,
): Promise<{ minor: number; count: number; orderIds: string[] }> => {
  // Scoped to the ledger's own start. The ledger begins when the platform started
  // collecting the money, so an order paid before that is out of scope by
  // definition rather than a gap - and without this bound every pre-switch card
  // order in the shop's history would land in the report on day one, which would
  // make the figure useless and the read unbounded.
  const since = await ledgerStartOf(shopId);
  // No ledger rows means this shop's wallet has never counted anything, so there
  // is no scope to report a gap against and the read would be every Paid order the
  // shop ever had. Nothing to place, nothing to report.
  if (!since) return { minor: 0, count: 0, orderIds: [] };
  // Both id types on the shop, and the bound in the pipeline, for the reason the hold gives: a
  // typed filter is cast to an ObjectId before it is sent, so the orders a hand seed or a restore
  // wrote were outside the population - and this figure is money the wallet cannot place, which a
  // missing order reads as "nothing unplaced".
  const orders = orderRowsFromRaw(
    await prisma.orders.aggregateRaw({
      pipeline: [
        {
          $match: {
            shopId: orderIdEitherType(shopId),
            status: "Paid",
            isDeleted: false,
            createdAt: { $gte: { $date: since.toISOString() } },
          },
        },
        { $project: orderLedgerProjection() },
      ],
    }),
    `unattributed orders for shop ${shopId}`,
  ) as unknown as OrderForLedger[];

  const orderIds: string[] = [];
  let minor = 0;
  let count = 0;
  for (const order of withPaymentDrift(orders, await readPaymentDrifts(prisma))) {
    if (isCashOnDelivery(order.paymentMethod)) continue;
    if (order.fundsHeldBy === "platform" || order.fundsHeldBy === "seller") continue;
    const earning = sellerEarningMinorOf(order);
    if (!earning || earning <= 0) continue;
    minor += earning;
    // `count` is every match; `orderIds` is a sample an admin can act on. Capping
    // the list keeps one shop with a bad week from turning a response into
    // thousands of ids, and counting the capped list would have reported 20 for a
    // shop with 500.
    count += 1;
    if (orderIds.length < 20) orderIds.push(order.id);
  }
  return { minor, count, orderIds };
};

/**
 * Orders the wallet leaves out because the platform's own cut was never recorded.
 *
 * A delivered card order whose platformFeeMinor was never written earns nothing:
 * `recordedFeeMinor` answers null rather than 0 for it, so `earningEntryFor` returns
 * null and no row is written. `unattributedMinorForShop` does not catch these - it
 * needs an earning above zero to have something to place - so this money appeared in
 * no figure anywhere. It is a report, not a repair: nothing here writes a fee or a
 * row. The list is capped the way the unattributed one is, and `count` is every match.
 */
export const feeUnknownForShop = async (
  shopId: string,
): Promise<{ count: number; orderIds: string[] }> => {
  const since = await ledgerStartOf(shopId);
  if (!since) return { count: 0, orderIds: [] };
  const orders = (await prisma.orders.findMany({
    where: { shopId, status: "Paid", isDeleted: false, createdAt: { gte: since } },
    select: ORDER_LEDGER_SELECT,
  })) as OrderForLedger[];
  const orderIds: string[] = [];
  let count = 0;
  for (const order of orders) {
    if (isCashOnDelivery(order.paymentMethod)) continue;
    const money = orderMoneyOf(order) as { feeRecorded?: boolean };
    if (money.feeRecorded !== false) continue;
    count += 1;
    if (orderIds.length < 20) orderIds.push(order.id);
  }
  return { count, orderIds };
};
