// One list of refund states, asked two ways.
//
// `DISPUTE_SETTLED_OR_OWED_STATES` is the vocabulary: the refunds a closed dispute decision
// neither overwrites nor plans a wallet sync from, and the ones the handler's notice is
// counted against. The guard that stops a dispute overwriting a refund state asks the same
// question about the same five words, and it used to spell them out a second time. Two copies
// of one list is two answers, and the copy that goes stale is the one nobody reads: a state
// added to the set alone would leave a dispute free to overwrite a refund state somebody had
// just decided was untouchable, and the diff would read as a one-line list change.
//
// So the first case pins the vocabulary deliberately - a change to it should be an edit to
// this case, not a silent one - and the next two pin the guard to the set rather than to a
// copy of it, on both arms that carry it. Mutation: put the five words back in the guard as a
// literal and add a sixth to the set; those two cases red while the vocabulary case passes,
// which is the duplication made visible.

jest.mock("@packages/libs/prisma", () => {
  const calls: any[] = [];
  (global as any).__prismaCalls = calls;
  const model = {
    findUnique: async () => null,
    findFirst: async () => null,
    findMany: async () => [],
    updateMany: async (args: any) => {
      calls.push(args);
      return { count: 0 };
    },
    update: async () => ({}),
    create: async () => ({}),
    createMany: async () => ({ count: 0 }),
  };
  // Any model the event writer reaches for answers with these. Nothing is claimed in these
  // cases - every count is zero - so none of the answers has to carry a fact.
  // The client the close writes through, with the transaction the real client opens: the close hands
  // `recordOrderEventIn` the root, and that call refuses a handle that can neither open one nor be one.
  const client: any = new Proxy({}, {
    get: (_target: any, prop: string) =>
      prop === "$transaction"
        ? async (fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(client))
        : model,
  });
  return { __esModule: true, default: client, prisma: client };
});

import { applyClosedDisputeWrites, DISPUTE_SETTLED_OR_OWED_STATES } from "../../apps/order-service/src/utils/chargeback-order-writes";
import { DISPUTE_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";

const NOW = new Date("2026-12-13T12:00:00Z");

/** The guard's clause, wherever in the calls it was sent: the stamp write comes before it. */
const guardClause = (calls: any[]) => {
  for (const call of calls) {
    for (const clause of call?.where?.AND ?? []) {
      if (clause?.OR?.[0]?.refundStatus?.notIn) return clause;
    }
  }
  return undefined;
};

const prismaCalls = () => (global as any).__prismaCalls as any[];

/** A transaction that records the where clauses it was asked to write with. */
const recordingTx = () => {
  const calls: any[] = [];
  // The row the writes land on, so the re-read after the id write answers what the write did.
  const row: { chargebackLossIds: string[] } = { chargebackLossIds: [] };
  return {
    calls,
    tx: {
      orders: {
        // The decided arms read each order's loss ids before the stamp write, because the stamp
        // overwrites `chargebackDisputeId` and that column is a legacy loss's only identity (row 2054).
        findMany: async () => [],
        // And they re-read the row after naming the dispute, so the figure follows the row rather than
        // the list the arm read (the decided paths run on a bare client, so those are separate commits).
        findUnique: async () => ({ chargebackLossIds: row.chargebackLossIds }),
        updateMany: async (args: any) => {
          calls.push(args);
          const write = args?.data?.chargebackLossIds;
          if (write?.push) row.chargebackLossIds = [...row.chargebackLossIds, ...write.push];
          else if (write?.set) row.chargebackLossIds = [...write.set];
          return { count: 0 };
        },
      },
      // The decided arms write the event that records what they applied; nothing is claimed
      // here (every count is zero), so the stub only has to exist.
      order_events: { createMany: async () => ({ count: 0 }), create: async () => ({}) },
      // And the loss figure is recomputed from the ledger for the disputes the order names.
      ledger_entries: { findMany: async () => [] },
    } as any,
  };
};

beforeEach(() => {
  prismaCalls().length = 0;
});

describe("the refund states a dispute must not overwrite", () => {
  it("is the set the rest of the money path reads, not a second copy of its words", () => {
    // The vocabulary, pinned on purpose: five words, each there for a stated reason.
    expect([...DISPUTE_SETTLED_OR_OWED_STATES].sort()).toEqual([
      "manual",
      "manual_pending",
      "pending",
      "refunded",
      "unverified",
    ]);
  });

  it("carries the set on the open dispute's write", async () => {
    const { tx, calls } = recordingTx();
    await applyClosedDisputeWrites(
      { intentId: "pi_1", dispute: { id: "dp_1" }, decision: "open", now: NOW, disputedOrders: [] },
      tx
    );
    const guard = guardClause(calls);
    expect(guard).toBeDefined();
    // The guard's list is the set's contents. A literal here would pass this until the set
    // changed, which is exactly the failure this asserts against.
    expect(guard?.OR[0].refundStatus.notIn).toEqual([...DISPUTE_SETTLED_OR_OWED_STATES]);
    // And the clause still accepts an absent column, which is the other half of the guard:
    // Prisma on Mongo does not match `not` against a field that was never written.
    expect(guard?.OR[1]).toEqual({ refundStatus: { isSet: false } });
  });

  it("stamps the open arm, which is what puts the row in the queue and gives the refusal a door", async () => {
    // The refusal on a disputed order tells a person to record the bank's decision on the
    // reconciliation queue. That sentence is only true while this write stamps the row: the queue is
    // built from `needsReconciliationAt: { not: null }`, and the close route refuses an order that is
    // not waiting for reconciliation. Nothing held that invariant, so a change that stopped stamping
    // the open arm would leave the sentence pointing at a row that no longer exists, with every case
    // still green - this one is the case that would go red.
    const { tx, calls } = recordingTx();
    await applyClosedDisputeWrites(
      { intentId: "pi_1", dispute: { id: "dp_1" }, decision: "open", now: NOW, disputedOrders: [] },
      tx
    );
    const stamp = calls.find((call: any) => call?.data?.reconciliationKind === "dispute");
    expect(stamp).toBeDefined();
    // The stamp itself, not only its kind: the queue reads the timestamp, and the refusal reads the
    // kind. One without the other is a row that is half in the queue.
    expect(stamp?.data?.needsReconciliationAt).toBe(NOW);
    expect(stamp?.data?.reconciliationReason).toBe(DISPUTE_RECONCILIATION_REASON);
    // And it lands on the payment's orders, which is what makes every order of the payment show the
    // row rather than only the one the dispute named.
    expect(stamp?.where?.paymentIntentId).toBe("pi_1");
  });

  it("carries the same list on a decision's claim", async () => {
    const { tx } = recordingTx();
    await applyClosedDisputeWrites(
      {
        intentId: "pi_1",
        dispute: { id: "dp_1" },
        decision: "lost",
        now: NOW,
        // Already refunded, so the wallet-sync loop skips it and this measures the claim's
        // guard alone. That skip is the set's other use, which is why the two have to agree.
        disputedOrders: [{ id: "order_1", total: 100, refundStatus: "refunded", shop: { sellerId: "seller_1" } }],
      },
      tx
    );
    // The decided arm sends the guard as the projection write of the order's event, which is
    // the write that decides whether the decision lands on this row at all.
    const guard = guardClause(prismaCalls());
    expect(guard).toBeDefined();
    expect(guard?.OR[0].refundStatus.notIn).toEqual([...DISPUTE_SETTLED_OR_OWED_STATES]);
  });
});
