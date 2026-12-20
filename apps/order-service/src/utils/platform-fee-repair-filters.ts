// The where clauses the platform-fee repair reads and writes with, and the one line it prints
// for a row it cannot price. The line is here rather than in the script because it is what an
// operator acts on: a printed line nothing tests drifts the first time someone reformats it.
//
// `platformFeeRecordedAt` is optional and no writer ever sets it to null: the only
// orders.create in the app leaves it out, so on a real database every recorded order has
// the key absent rather than null. A plain `platformFeeRecordedAt: null` filter therefore
// matches nothing - measured on a twelve-row database with eleven absent and one hand-made
// explicit null, the filter returned exactly one row, and the repair printed the two
// hand-written nulls as its population while every real orphan stayed invisible. Prisma 6
// does not match `{ field: null }` against an absent field; packages/libs/mongo/unset.ts
// documents the same trap and the three features that shipped dead from it.
//
// So both clauses go through unset(), inside an AND array so they cannot collide with an OR
// the query already has, and their shape is asserted in
// tests/unit/optional-column-filters.spec.ts.
import { unset } from "@packages/libs/mongo/unset";
// The day on the operator's line is the marketplace's day, not the UTC one: this file printed
// `toISOString().slice(0, 10)`, which is the previous day for anything created after local
// midnight in Cairo (00:30 on the 10th is 22:30 on the 9th in UTC). The line is read by someone
// deciding who to ask about money, so the day it names is the day they will look for.
import { formatDay } from "@packages/utils/date";
// The one test for "is this cash on delivery", shared with the paths that decide whether money
// moved, so the report below and the repair's own candidates cannot disagree about a rail.
import { isCashOnDelivery } from "@packages/utils/payment-method";
// The card sweep's window is no longer this refusal's business: the repair earns the row it
// repairs, so the window only decides which rows the sweep finds by itself.

/**
 * The orders the repair reads: card orders with an intent, no recorded fee and no marker.
 *
 * Both halves of "no recorded fee" are required. A zero is the only stored value that means
 * nobody knows - every order paid before the marker column shipped carries a real fee with
 * no marker, and that fee is already recorded.
 */
export const orphanedFeeWhere = (sessionId?: string | null) => ({
  AND: [
    unset("platformFeeRecordedAt"),
    { platformFeeMinor: 0 },
    { paymentIntentId: { not: null } },
    { isDeleted: false },
    ...(sessionId ? [{ sessionId }] : []),
  ],
});

/**
 * The fee-unknown orders no intent can price: paid, no recorded fee, and no intent to read one
 * from.
 *
 * orphanedFeeWhere requires an intent because the intent is where the fee comes from -
 * planFeeRepair reads application_fee_amount, then metadata.platformFeeMinor, and refuses a row
 * whose intent carries neither - so a paid row that never carried one matches nothing the
 * repair walks. It is not a small remainder. feeUnknownForShop counts those rows as unknown into
 * the shop's wallet and nothing else reads them, so the only person who ever saw one was the
 * seller reading their own wallet, who cannot price it either. This clause exists to name them.
 *
 * Report only: no write is derived from it, and none should be. The amount for one of these rows
 * exists nowhere in this database - the order total is not the fee, and splitSessionFee shares a
 * session's fee across its rows against a session total, so one order cannot reconstruct its own
 * share. A person prices each row.
 *
 * Cash on delivery is not excluded here and must be dropped by the caller, with the same
 * isCashOnDelivery the repair uses: a COD order never had a fee to record, so it would otherwise
 * be the bulk of this population.
 */
export const feeUnknownWithoutIntentWhere = (sessionId?: string | null) => ({
  AND: [
    unset("platformFeeRecordedAt"),
    { platformFeeMinor: 0 },
    { status: "Paid" },
    { isDeleted: false },
    unset("paymentIntentId"),
    ...(sessionId ? [{ sessionId }] : []),
  ],
});

/**
 * The guard on one write: still unmarked, still zero.
 *
 * The same two facts the read selected on, re-checked at the write, so a fee the checkout
 * recorded between the read and the write keeps its number and a second run writes nothing.
 */
export const orphanedFeeWriteWhere = (id: string) => ({
  id,
  AND: [unset("platformFeeRecordedAt"), { platformFeeMinor: 0 }],
});

/**
 * The rows the fee is split over: the session's rows with no recorded fee, plus the session's
 * rows that already carry this intent.
 *
 * Two arms, and the second exists for one failure: a partial checkout write. recordPlatformFee
 * writes the shares one updateMany at a time, so a throw on the second share can leave the first
 * row recorded and the second not. A guard-only population would then hand the whole fee to the
 * single unrecorded row - 10000 where the checkout wrote 5000/5000. A row already recorded from
 * this same intent was pending at mint and held a share, so it belongs in the arithmetic even
 * though it is never written again. The arithmetic set and the write set are different sets on
 * purpose: this clause is the denominator, and orphanedFeeWriteWhere is still the guard on every
 * write, so a row this arm pulls in that is already recorded is not written.
 *
 * This is the closest reconstruction available after the fact, not an exact one: the denominator
 * is "rows with no fee plus rows carrying this intent", not "rows that were pending at mint".
 * One limit, found in review: with two genuinely paid intents on one session, the first arm admits any
 * unrecorded row, including one on a different intent, and once intent A's pass has written its row,
 * that row is recorded and on another intent, so it drops out of B's denominator and B's row is split
 * over fewer rows than the checkout used. No checkout path producing two paid intents on one session
 * was found, so this is a limit and not a defect. The replacement-intent case is the same limit in
 * the order the script runs it: after the live intent's pass writes its row, the dead intent's pass
 * no longer counts that row, so its own row is written 5000, not the 2500 it had in the first denominator.
 *
 * No status arm: the checkout filtered on `pending_payment` because it ran at mint, and this
 * repair runs after the buyer paid, so that arm selects nothing for every order it exists for.
 * No isDeleted arm: a sibling deleted since mint held its share when the fee was charged and has
 * to stay in the denominator for the survivor to get its own share, not the whole fee.
 */
export const sessionSplitRowsWhere = (sessionId: string, intentId: string) => ({
  sessionId,
  OR: [
    { AND: [unset("platformFeeRecordedAt"), { platformFeeMinor: 0 }] },
    { paymentIntentId: intentId },
  ],
});

/**
 * Why the fee repair must not record a row's fee, or null when it may.
 *
 * This used to refuse every card row delivered before CARD_EARNING_WINDOW_DAYS, because the
 * repair wrote the fee and nothing else: the ledger's sweep reaches deliveries inside that
 * window, so outside it nothing left in the tree could ever write the seller's earning, and
 * recording the fee took the order out of `feeUnknownForShop` - the one report that names it -
 * while the earning still did not exist. That turned "we know we owe this and cannot compute
 * it" into "settled", the one direction a money repair must not move in.
 *
 * The repair now calls the ledger for the row it repairs (platform-fee-repair-write.ts), and
 * the window is not the ledger's: it is the sweep's candidate query. `syncSellerLedgerForOrder`
 * earns any Paid, Delivered, platform-held card row whose fee is recorded, whatever its delivery
 * date, so the row this refusal used to protect is the row the repair can now finish. What is
 * still refused is what the ledger still cannot earn: a delivered row with no delivery date,
 * because the ledger cannot date the release, and a row the caller could not read at all.
 *
 * Null means the fee may be written:
 *  - a destination charge paid the seller at capture and never had an earning to write, so
 *    recording its fee costs nobody anything;
 *  - an order that is not delivered yet earns at its delivery transition, and the ledger reads
 *    the fee this repair recorded when it does;
 *  - a card order delivered outside the sweep's window, which the repair now settles through the
 *    ledger in the same run.
 */
export const feeRepairRefusal = (
  row: {
    status?: string | null;
    deliveryStatus?: string | null;
    deliveredAt?: Date | string | null;
  },
  fundsHeldBy: string | null,
  _now: Date = new Date(),
): string | null => {
  if (fundsHeldBy !== "platform") return null;
  if (row.status !== "Paid" || row.deliveryStatus !== "Delivered") return null;
  if (!row.deliveredAt) {
    return "delivered with no delivery date, so the ledger cannot date the release and no earning can be written for it";
  }
  return null;
};

export type FeeRepairShare = { id: string; feeMinor: number };

/**
 * Splits one intent's shares into the rows whose fee may be recorded and the rows the repair
 * declines, so the decision is a pure function with a test rather than a condition inside the
 * script's write loop. A row that was not in the candidate read is declined too: its delivery
 * cannot be dated, so it cannot be shown to be inside the sweep's reach.
 */
export const splitFeeRepairWrites = (args: {
  shares: FeeRepairShare[];
  fundsHeldBy: string | null;
  rows: Array<{
    id: string;
    status?: string | null;
    deliveryStatus?: string | null;
    deliveredAt?: Date | string | null;
  }>;
  now?: Date;
}): { writes: FeeRepairShare[]; declined: Array<{ id: string; reason: string }> } => {
  const byId = new Map(args.rows.map((row) => [row.id, row]));
  const writes: FeeRepairShare[] = [];
  const declined: Array<{ id: string; reason: string }> = [];
  for (const share of args.shares) {
    const row = byId.get(share.id);
    const reason = row
      ? feeRepairRefusal(row, args.fundsHeldBy, args.now)
      : "not in the candidate read, so its delivery cannot be dated";
    if (reason) declined.push({ id: share.id, reason });
    else writes.push(share);
  }
  return { writes, declined };
};

/** A row the repair cannot price, as the script read it. */
export type UnpricedRow = {
  id: string;
  shopId?: string | null;
  total?: number | null;
  createdAt?: Date | null;
};

/** How many of them the line names before it counts the rest. */
/**
 * The run's summary line.
 *
 * It lives here for the same reason the unpriced population line does: an operator acts on it, so
 * a reformat must not be free, and a number in it has to mean one thing. "Earnings written" once
 * counted every row whose fee landed - an undelivered row waiting for its delivery transition, a
 * destination charge that never had an earning, a row the ledger already held - while the per-row
 * lines above it said "no earning yet". A summary that disagrees with its own rows is worse than no
 * summary (row 1073).
 */
export type FeeRepairCounts = {
  repairable: number;
  unrepairable: number;
  written: number;
  /** Rows where this run wrote the seller's earning. */
  earned: number;
  /** Rows whose earning the ledger already held. */
  alreadyEarned: number;
  /** Rows not delivered yet, which earn at their delivery transition. */
  waitingForDelivery: number;
  /** Rows the ledger had nothing to earn on - a destination charge. */
  nothingToEarn: number;
  declined: number;
  unpriced: number;
  apply: boolean;
};

export const feeRepairSummaryLine = (counts: FeeRepairCounts): string =>
  `Repairable ${counts.repairable}, unrepairable ${counts.unrepairable}, rows written ${counts.written}, ` +
  `earnings written ${counts.earned}, earnings already held ${counts.alreadyEarned}, ` +
  `waiting for delivery ${counts.waitingForDelivery}, nothing to earn ${counts.nothingToEarn}, ` +
  `fees without an earning ${counts.written - counts.earned - counts.alreadyEarned - counts.waitingForDelivery - counts.nothingToEarn}, ` +
  `rows declined ${counts.declined}, rows unpriced without an intent ${counts.unpriced}` +
  (counts.apply ? "" : " (nothing written: report only)");

export const UNPRICED_NAMED_LIMIT = 20;

/**
 * The line naming one row an operator has to price by hand.
 *
 * The shop is here because the population has no shop scope: a list of order ids with no shop
 * is not something a person can act on, and the field is on the row the pass already reads.
 * Absent values print as words rather than as "null", because this line is read by someone
 * deciding who to ask about money.
 */
export const unpricedRowLabel = (row: UnpricedRow): string =>
  `${row.id} (shop ${row.shopId ?? "unknown"}, ${row.total ?? "no total"} on ${
    row.createdAt ? formatDay(row.createdAt) : "no date"
  })`;

/**
 * The closing line of the fee repair's unpriced pass, whole.
 *
 * A function with a test rather than a template string in the script: this is the line an
 * operator acts on, and a printed line nothing tests drifts the first time someone reformats it.
 * The cap is here rather than at the call site so the "and N more" tail is decided by the same
 * number that decided how many were named - a limit read in two places is how a count and a
 * list come to disagree.
 */
export const unpricedPopulationLine = (rows: UnpricedRow[]): string => {
  if (rows.length === 0) {
    return "No paid order carries a missing fee with no intent: nothing to price by hand.";
  }
  const named = rows.slice(0, UNPRICED_NAMED_LIMIT).map(unpricedRowLabel);
  const more = rows.length - named.length;
  return (
    `${rows.length} paid order(s) carry no recorded fee and no payment intent, so no intent ` +
    `holds their fee and this run cannot plan them: ${named.join(", ")}` +
    (more > 0 ? `, and ${more} more` : "") +
    // The wallet's own bound, said exactly: feeUnknownForShop reads ledgerStartOf and returns
    // zero when the shop has no ledger entries, then counts only rows created at or after that
    // first entry. This report has no date bound, so it names rows the wallet never counts - the
    // ones placed before the shop's ledger began, and every row of a shop whose ledger has not
    // started. The ask is the same for all of them, and the reason has to survive those two
    // cases rather than describe the ordinary shop.
    ". The seller's wallet counts an order placed since the shop's ledger began as an " +
    "unknown fee, counts none before that, and counts none at all for a shop with no ledger " +
    "entries yet. The order total does not answer what the fee was, so each row needs a " +
    "person to price it."
  );
};

/**
 * The rows from an unpriced read that a person actually has to price: everything but cash on
 * delivery.
 *
 * A COD order never had a fee to record, so it is not a row anyone can price and it would
 * otherwise be the bulk of the list. That is the decision this pass makes, so it is a function
 * with a test rather than a filter written inline where the report is printed - the same reason
 * the line itself lives here: the reviewer's point is that the code decides something and the
 * sentence only describes it, and both have to be held.
 */
export const unpricedRowsOf = <T extends { paymentMethod?: string | null }>(rows: T[]): T[] =>
  rows.filter((row) => !isCashOnDelivery(row.paymentMethod));
