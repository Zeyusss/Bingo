// The loss columns, derived from the per-dispute facts rather than written as one fact.
//
// `orders.chargebackLostMinor` and `chargebackLostAt` are the roll-up every reader consults - the
// seller dashboard, the reconciliation money view, the hand-payout guard. What they are the sum of is
// `orders.chargebackLossIds`, one id per dispute whose loss this order carries (row 2054: a second
// dispute on one payment used to clear the first loss with the same write that named itself, and the
// seller's revenue then overstated by it).
//
// The amount behind each id is not stored a second time: the seller ledger already debits every lost
// dispute under `order:<id>:chargeback:<disputeId>` (seller-ledger.ts), which is the same identity the
// wallet's balance is a sum over. So the column is derivable from the ledger for any row whose ids are
// present, and this module is that derivation.
//
// Two rules make it safe to run inside a retried transaction:
//
//   - it recomputes rather than increments. Applied twice it lands on the same number, where an
//     increment applied twice is a figure nobody can see is wrong.
//   - a listed id with no ledger row leaves the columns alone. A missing row is not evidence that
//     nothing was lost - it is a write that has not landed yet, or a loss recorded before the ledger
//     carried the dispute's identity - and dropping the figure to zero would report the seller's
//     revenue as whole on the strength of a row that is simply absent.
import type { Prisma } from "@prisma/client";
import { chargebackDisputeKeyOf } from "@packages/utils/seller-ledger";
import { chargebackLossIdsOf } from "@packages/utils/reconciliation-chargeback";

/** What the recompute did, so a caller can say so rather than guess. */
export type ChargebackLossRollup = "written" | "no-ids" | "missing-ledger-row" | "cleared" | "stale";

type RollupClient = Pick<Prisma.TransactionClient, "orders" | "ledger_entries">;

/**
 * Write the loss columns from the disputes this order names, or leave them as they are.
 *
 * `ids` is the list the row carries after the caller's write, and the callers re-read it to get it. The
 * earlier version of this sentence claimed the read and the write shared a transaction. That holds on the
 * open-dispute path alone, and it is not made true by wrapping the decided paths: their claim - the event
 * that says the decision was applied - is written on the bare client, so a transaction around the writes
 * would roll the stamp and this figure back while the event stood, and a redelivery would then find its own
 * event and never re-apply the decision. So the decided paths and the sweep run on a bare client, re-read
 * the row. The window between that re-read and the write below is not left to a next decision to close: the
 * write is guarded on the ids it summed, so it only lands while the row still names them, and a miss re-reads
 * the row and recomputes from what it names now, a bounded number of times. A row that gets no further
 * decision therefore still converges, because the write that lands is the one whose list was still on the row.
 * (The version of this paragraph before the guard said the next decision would recompute it and the figure
 * would converge. Convergence needs a next decision, and a row whose last decision has already landed never
 * gets one - which is why the guard is there and this sentence no longer promises it.)
 *
 * `no-ids` is the legacy row: a figure with no ids is one loss nobody can name, and it keeps its figure
 * until an arm records a dispute against it. It is not what a caller that read the row gets - see
 * `emptyIsAFact`, which clears. `missing-ledger-row` is the half-written case: a named
 * dispute whose debit has not landed. Neither clears anything.
 */
export const recomputeChargebackLoss = async (
  client: RollupClient,
  input: {
    orderId: string;
    ids: readonly string[];
    now: Date;
    /**
     * What to do when the order names no dispute at all. A win clears the columns, because the money came
     * back and nothing is owed; a lost stamp leaves them, because a figure with no id is a loss nobody can
     * name and clearing it would report the seller's revenue as whole.
     */
    clearWhenNoIds?: boolean;
    /**
     * Set by a caller whose empty list is a fact it read off the row rather than a list it computed: an arm
     * that re-read the row and found it naming nothing. Then the empty list clears the figure under the same
     * guard the sum uses, because the row has legitimately emptied and the old number is stale.
     */
    emptyIsAFact?: boolean;
  },
): Promise<ChargebackLossRollup> => {
  // The figure is written under a guard on the ids it summed, because it is derived from them. Without
  // one, a computation over an older list lands on top of a newer one: loss(B) sums [C, B] and recomputes
  // 300, win(C) pulls C and writes 100, and loss(B)'s write then puts 300 back over a row that names [B]
  // alone. The pull's guard protects the list and would have left the figure beside it unprotected, which
  // is the same lost update this row exists to stop, one step later.
  //
  // A miss means the row moved, so the sum is recomputed from what the row names now rather than from the
  // list this call was given. Three tries, then `stale`: a row still moving after three is one under
  // contention, and the next decision on it recomputes - a slow figure, not a wrong one.
  const tries = 3;
  let ids = dedupeIds(input.ids);
  for (let attempt = 0; attempt < tries; attempt++) {
    if (ids.length === 0) {
      // An empty list is a value, not an absence, when the caller read it off the row: a loss arm that
      // re-reads and finds the row emptied by a concurrent win must write the figure the row now deserves,
      // which is zero. Left as "write nothing" the guarded write below would leave a stale figure on a row
      // that has legitimately emptied, which is the one way the guard could make things worse than the
      // unguarded write it replaces. `clearWhenNoIds` is the win arm's answer; `emptyIsAFact` is the answer
      // of a caller that read the empty list rather than computing one.
      if (!input.clearWhenNoIds && !input.emptyIsAFact) return "no-ids";
      // The guard is `equals: []` and nothing else, because it is the only shape this column's filter
      // accepts and the only shape that means what this branch means. `isSet` is a scalar-filter argument
      // and does not exist on `StringNullableListFilter`, and the column is a required `String[]`, so a
      // `null` filter is refused too - the whole write throws, on the ordinary win, if either is written
      // here.
      //
      // A column that is absent - a row written before this change - does not match `equals: []` either.
      // On the win path that row is cleared by the arm itself, scoped to `chargebackDisputeId`, before this
      // is reached, so what arrives here is an empty array and the guard matches. The absent shape is still
      // reachable: a win on one dispute must not clear a loss another dispute recorded, so that row reaches
      // this call with no ids and no match - it misses, the re-read reads nothing, and the call answers
      // `no-ids` and keeps the figure, which is the legacy reading. `stale` is the other answer and means
      // contention: three guarded attempts each found the row naming something else.
      const cleared = await client.orders.updateMany({
        where: { id: input.orderId, chargebackLossIds: { equals: [] } },
        data: { chargebackLostMinor: null, chargebackLostAt: null, chargebackDisputeId: null },
      });
      if (Number(cleared?.count ?? 0) === 1) return "cleared";
      const nowEmpty = await client.orders.findUnique({
        where: { id: input.orderId },
        select: { chargebackLossIds: true },
      });
      ids = dedupeIds(chargebackLossIdsOf(nowEmpty ?? {}));
      // Still nothing to clear against: the row's column does not answer `equals: []` - an absent field,
      // or a shape this filter does not match - and writing anything here would be writing over a row
      // this call cannot describe. `no-ids` keeps the figure, which is the legacy reading.
      if (ids.length === 0) return "no-ids";
      continue;
    }

    const keys = ids.map((disputeId) => chargebackDisputeKeyOf(input.orderId, disputeId));
    const entries = (await client.ledger_entries.findMany({
      where: { idempotencyKey: { in: keys } },
      select: { idempotencyKey: true, amountMinor: true, direction: true },
    })) as Array<{ idempotencyKey: string; amountMinor: number; direction: string }>;

    // Every named dispute has to have its own row. One missing and the sum would understate the loss,
    // which is the direction this row exists to stop.
    const byKey = new Map(entries.map((entry) => [entry.idempotencyKey, entry]));
    if (keys.some((key) => !byKey.has(key))) return "missing-ledger-row";

    const total = keys.reduce((sum, key) => {
      const entry = byKey.get(key)!;
      // The debit is the loss; a credit under the same key is the win that handed it back, and a key
      // carrying only that has nothing to add to what the bank took.
      const minor = Math.max(0, Math.round(Number(entry.amountMinor ?? 0)));
      return sum + (entry.direction === "debit" ? minor : 0);
    }, 0);

    const written = await client.orders.updateMany({
      where: { id: input.orderId, chargebackLossIds: { equals: ids } },
      data: {
        chargebackLostMinor: total,
        // The marker follows the figure: a loss still standing keeps the row in "a loss was recorded", and
        // the date is when the recompute ran. The row's own age for the queue is `needsReconciliationAt`.
        chargebackLostAt: input.now,
      },
    });
    if (Number(written?.count ?? 0) === 1) return "written";

    // The list on the row is no longer the one this attempt summed. Read what it names and go again.
    const fresh = await client.orders.findUnique({
      where: { id: input.orderId },
      select: { chargebackLossIds: true },
    });
    ids = dedupeIds(chargebackLossIdsOf(fresh ?? {}));
  }
  return "stale";
};

const dedupeIds = (ids: readonly string[]): string[] => [
  ...new Set(ids.filter((id) => typeof id === "string" && id.length > 0)),
];
