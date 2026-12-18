// Rows 2054 and 2053, at the arm that writes them.
//
// 2054: a second dispute on one payment used to clear the first loss with the same write that named
// itself - one column, one dispute id, and the seller's revenue overstated by the loss it had erased.
// 2053: a provider loss used to leave the columns empty until a person closed the queue row, so the
// seller's own screen said no loss was recorded for as long as that wait lasted.
//
// The arm now names the dispute it is about in `chargebackLossIds` and recomputes the figure from the
// ledger, where every lost dispute is already debited under its own key. These cases pin what it names
// and what it writes, separately, because the two rows fail differently.
jest.mock("@packages/libs/prisma", () => {
  const calls: any[] = [];
  (global as any).__prismaCalls = calls;
  const orders = {
    findMany: async () => (global as any).__priorRows ?? [],
    // The row as it stands when an arm re-reads it after a write: the tests move it here to model a
    // concurrent decision landing between the read and the push (the untransacted path has no transaction
    // to hold them apart).
    findUnique: async () => ((global as any).__rowNow ? { chargebackLossIds: (global as any).__rowNow } : null),
    findFirst: async () => null,
    updateMany: async (args: any) => {
      calls.push(args);
      // Apply the id write to the modelled row, so a re-read after the write sees what the database would.
      const write = args?.data?.chargebackLossIds;
      if (write?.push) {
        (global as any).__rowNow = [...((global as any).__rowNow ?? []), ...write.push];
      } else if (write?.set) {
        (global as any).__rowNow = [...write.set];
      }
      return { count: 1 };
    },
    update: async () => ({}),
    create: async () => ({}),
    createMany: async () => ({ count: 0 }),
  };
  const ledger = {
    findMany: async (args: any) => {
      const wanted: string[] = args?.where?.idempotencyKey?.in ?? [];
      const rows = (global as any).__ledgerRows ?? [];
      return rows.filter((row: any) => wanted.includes(row.idempotencyKey));
    },
  };
  const model = { ...orders, findUnique: async () => null, findFirst: async () => null, findMany: async () => [], updateMany: async () => ({ count: 0 }), update: async () => ({}), create: async () => ({}), createMany: async () => ({ count: 0 }) };
  const client: any = new Proxy(
    {
      orders,
      ledger_entries: ledger,
      // The event writer moves the row's version before it appends, and it says so when it cannot:
      // a double has to answer findAndModify with the version the write lands on.
      $runCommandRaw: async () => ({ value: { stateVersion: 1 } }),
    } as any,
    { get: (target: any, prop: string) => (prop in target ? target[prop] : model) },
  );
  // The transaction the real client opens: the close hands `recordOrderEventIn` the root, and that
  // call refuses a handle that can neither open a transaction nor be one.
  client.$transaction = jest.fn(async (fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(client)));
  return { __esModule: true, default: client, prisma: client };
});

import { chargebackDisputeKeyOf } from "@packages/utils/seller-ledger";
import { chargebackLossRecorded, handPayoutBlockedByDispute } from "@packages/utils/reconciliation-chargeback";
import { applyClosedDisputeWrites } from "../../apps/order-service/src/utils/chargeback-order-writes";

const NOW = new Date("2026-12-16T00:00:00Z");
const ORDER = "o1";

const run = async (decision: "lost" | "won", prior: Record<string, unknown>, ledger: Record<string, number>) => {
  (global as any).__prismaCalls.length = 0;
  (global as any).__priorRows = [{ id: ORDER, ...prior }];
  (global as any).__rowNow = prior.chargebackLossIds ?? [];
  (global as any).__ledgerRows = Object.entries(ledger).map(([disputeId, amountMinor]) => ({
    idempotencyKey: chargebackDisputeKeyOf(ORDER, disputeId),
    amountMinor,
    direction: "debit",
  }));
  await applyClosedDisputeWrites({
    intentId: "pi_1",
    dispute: { id: "dp_2", amount: 25000 } as any,
    decision,
    now: NOW,
    disputedOrders: [{ id: ORDER, refundStatus: "manual", shop: { sellerId: "s1" } }] as any,
  });
  return (global as any).__prismaCalls as any[];
};

const pushes = (calls: any[]) => calls.filter((call) => call.data?.chargebackLossIds);
const figureWrites = (calls: any[]) => calls.filter((call) => "chargebackLostMinor" in (call.data ?? {}));

describe("a second dispute keeps the first loss (row 2054)", () => {
  it("names the new dispute beside the one the row already carried, and sums both", async () => {
    const calls = await run(
      "lost",
      { chargebackLossIds: ["dp_1"], chargebackLostMinor: 15000, chargebackLostAt: NOW, chargebackDisputeId: "dp_1" },
      { dp_1: 15000, dp_2: 25000 },
    );

    expect(pushes(calls)).toEqual([
      { where: { id: ORDER }, data: { chargebackLossIds: { push: ["dp_2"] } } },
    ]);
    expect(figureWrites(calls)).toEqual([
      { where: { id: ORDER, chargebackLossIds: { equals: ["dp_1", "dp_2"] } }, data: { chargebackLostMinor: 40000, chargebackLostAt: NOW } },
    ]);
  });

  it("names the id a legacy loss still carries, so that loss is not replaced by this one", async () => {
    // A row written before the list existed: a figure, no ids, and the earlier dispute in
    // `chargebackDisputeId`. Both ids are named, so the recompute sums both losses.
    const calls = await run(
      "lost",
      { chargebackLossIds: [], chargebackLostMinor: 15000, chargebackLostAt: NOW, chargebackDisputeId: "dp_1" },
      { dp_1: 15000, dp_2: 25000 },
    );

    expect(pushes(calls)).toEqual([
      { where: { id: ORDER }, data: { chargebackLossIds: { push: ["dp_1", "dp_2"] } } },
    ]);
    expect(figureWrites(calls)).toEqual([
      { where: { id: ORDER, chargebackLossIds: { equals: ["dp_1", "dp_2"] } }, data: { chargebackLostMinor: 40000, chargebackLostAt: NOW } },
    ]);
  });
});

describe("a provider loss is recorded when it lands (row 2053)", () => {
  it("reads as a loss before any person closes the row", async () => {
    // The ids arm is what makes this true in the window between the id landing and the figure being
    // recomputed; the figure follows in the same call.
    const calls = await run("lost", { chargebackLossIds: [], chargebackDisputeId: null }, { dp_2: 25000 });

    expect(pushes(calls)).toEqual([
      { where: { id: ORDER }, data: { chargebackLossIds: { push: ["dp_2"] } } },
    ]);
    expect(figureWrites(calls)).toEqual([
      { where: { id: ORDER, chargebackLossIds: { equals: ["dp_2"] } }, data: { chargebackLostMinor: 25000, chargebackLostAt: NOW } },
    ]);
    // And the question every reader asks answers true on the identity alone.
    expect(chargebackLossRecorded({ chargebackLossIds: ["dp_2"] })).toBe(true);
  });

  it("leaves the figure alone when the named dispute has no ledger row yet", async () => {
    const calls = await run("lost", { chargebackLossIds: [] }, {});

    expect(pushes(calls)).toEqual([
      { where: { id: ORDER }, data: { chargebackLossIds: { push: ["dp_2"] } } },
    ]);
    // A missing debit is not evidence that nothing was lost: nothing is zeroed.
    expect(figureWrites(calls)).toEqual([]);
  });
});

describe("a win takes off only the loss it is about", () => {
  it("writes the list without that dispute and recomputes the rest", async () => {
    const calls = await run(
      "won",
      { chargebackLossIds: ["dp_1", "dp_2"], chargebackLostMinor: 40000, chargebackLostAt: NOW },
      { dp_1: 15000 },
    );

    expect(pushes(calls)).toEqual([
      { where: { id: ORDER, chargebackLossIds: { equals: ["dp_1", "dp_2"] } }, data: { chargebackLossIds: { set: ["dp_1"] } } },
    ]);
    expect(figureWrites(calls)).toEqual([
      { where: { id: ORDER, chargebackLossIds: { equals: ["dp_1"] } }, data: { chargebackLostMinor: 15000, chargebackLostAt: NOW } },
    ]);
  });

  it("writes nothing to the list when the row moved, and the figure it writes still counts every loss", async () => {
    // The removal is a `set` guarded by the list it read, because this client has no `pull` on a list. When
    // the guard misses, the row moved: the list this arm read is not the list on the row, so the arm re-reads
    // it and recomputes from what the row actually names. Here the row now names only `dp_1`, so the figure
    // follows the row (15000) rather than the arm's intent (both losses) - which is the whole point: a figure
    // computed from a stale list reports a loss the row no longer carries.
    (global as any).__prismaCalls.length = 0;
    (global as any).__priorRows = [
      { id: ORDER, chargebackLossIds: ["dp_1", "dp_2"], chargebackLostMinor: 40000, chargebackLostAt: NOW },
    ];
    (global as any).__ledgerRows = [
      { idempotencyKey: chargebackDisputeKeyOf(ORDER, "dp_1"), amountMinor: 15000, direction: "debit" },
      { idempotencyKey: chargebackDisputeKeyOf(ORDER, "dp_2"), amountMinor: 25000, direction: "debit" },
    ];
    const calls: any[] = (global as any).__prismaCalls;
    const missed: any[] = [];
    // The guarded write is the one carrying `equals`; make it miss, the way a concurrent move would.
    const client: any = require("@packages/libs/prisma").default;
    const realUpdate = client.orders.updateMany;
    // Restore what was there, not a hard-coded null: a stub left behind outlives this test and every later
    // case in the file then re-reads a row that answers nothing.
    const realFindUnique = client.orders.findUnique;
    client.orders.findUnique = async () => ({ chargebackLossIds: ["dp_1"] });
    client.orders.updateMany = async (args: any) => {
      // Only the guarded list write misses: the figure write is guarded on the same column now, and making
      // that miss too would model a row moving twice rather than once.
      if (args?.data?.chargebackLossIds?.set) {
        missed.push(args);
        return { count: 0 };
      }
      return realUpdate(args);
    };
    try {
      await applyClosedDisputeWrites({
        intentId: "pi_1",
        dispute: { id: "dp_2", amount: 25000 } as any,
        decision: "won",
        now: NOW,
        disputedOrders: [{ id: ORDER, refundStatus: "manual", shop: { sellerId: "s1" } }] as any,
      });
    } finally {
      client.orders.updateMany = realUpdate;
      client.orders.findUnique = realFindUnique;
    }

    expect(missed).toEqual([
      { where: { id: ORDER, chargebackLossIds: { equals: ["dp_1", "dp_2"] } }, data: { chargebackLossIds: { set: ["dp_1"] } } },
    ]);
    // The figure follows the row, not the list the arm meant to write: the row now names `dp_1` alone, so
    // that is what the sum is over.
    expect(calls.filter((call) => "chargebackLostMinor" in (call.data ?? {}))).toEqual([
      { where: { id: ORDER, chargebackLossIds: { equals: ["dp_1"] } }, data: { chargebackLostMinor: 15000, chargebackLostAt: NOW } },
    ]);
  });

  it("clears a legacy loss by the dispute id it carries, because the ids column is absent", async () => {
    // The row was stamped before the ids column existed: it carries a figure, an empty id list and the
    // dispute it belongs to in the scalar column. The rollup's `equals: []` guard cannot reach an absent
    // field, so without this clear a matching win leaves the figure and the dispute id standing on every
    // row that held a loss at deploy time - the stamp comes off and the hand-payout guard keeps blocking
    // a payout the bank has already handed back.
    const calls = await run(
      "won",
      { chargebackLossIds: [], chargebackLostMinor: 15000, chargebackLostAt: NOW, chargebackDisputeId: "dp_2" },
      { dp_2: 25000 },
    );

    const clears = calls.filter((call) => call?.data?.chargebackLossIds?.set);
    expect(clears).toEqual([
      {
        where: { id: ORDER, chargebackDisputeId: "dp_2" },
        data: {
          chargebackLossIds: { set: [] },
          chargebackLostMinor: null,
          chargebackLostAt: null,
          chargebackDisputeId: null,
        },
      },
    ]);
  });

  it("clears the columns when no dispute is left, which is what a win means", async () => {
    const calls = await run(
      "won",
      { chargebackLossIds: ["dp_2"], chargebackLostMinor: 25000, chargebackLostAt: NOW },
      {},
    );

    expect(figureWrites(calls)).toEqual([
      { where: { id: ORDER, chargebackLossIds: { equals: [] } }, data: { chargebackLostMinor: null, chargebackLostAt: null, chargebackDisputeId: null } },
    ]);
  });
});

// The hand-payout guard, after the loss columns became a roll-up (row 2054).
//
// The guard asks `chargebackLossRecorded`, which now answers on the sum of every dispute the order names, so a
// loss recorded on any dispute of the order blocks a hand payout. That is deliberate and it is the conservative
// direction: the bank took the payment once, and a second payout takes it again. The block is the default answer
// for a row carrying a recorded loss, not a wall - row 1298 ruled that such a row gets an exit through a settle
// route behind an explicit confirmation that names the loss, and nothing here closes that door: the guard is still
// a predicate a caller consults, and the refusal it returns is the sentence a person reads before using that
// override.
describe("the hand-payout guard on a rolled-up loss", () => {
  it("blocks by default when any dispute of the order has a loss recorded", () => {
    expect(handPayoutBlockedByDispute({ chargebackLossIds: ["dp_1"] })).toEqual({
      blocked: true,
      lost: true,
      message: expect.stringContaining("pay them twice"),
    });
    // And on the figure, which is the half a legacy row carries.
    expect(handPayoutBlockedByDispute({ chargebackLostMinor: 15000 }).blocked).toBe(true);
  });
});

describe("a loss arm whose row emptied before it wrote", () => {
  it("writes zero rather than leaving the figure the row no longer deserves", async () => {
    (global as any).__prismaCalls.length = 0;
    // The arm read a row naming dp_2 and has nothing to push for it, and a win on that dispute emptied
    // the row between the read and the write. The figure the row now deserves is zero: leaving 25000
    // standing would report a loss on an order that names none, and no later decision is coming to fix it.
    (global as any).__priorRows = [
      { id: ORDER, chargebackLossIds: ["dp_2"], chargebackLostMinor: 25000, chargebackLostAt: NOW },
    ];
    (global as any).__rowNow = [];
    (global as any).__ledgerRows = [
      { idempotencyKey: chargebackDisputeKeyOf(ORDER, "dp_2"), amountMinor: 25000, direction: "debit" },
    ];

    await applyClosedDisputeWrites({
      intentId: "pi_1",
      dispute: { id: "dp_2", amount: 25000 } as any,
      decision: "lost",
      now: NOW,
      disputedOrders: [{ id: ORDER, refundStatus: "manual", shop: { sellerId: "s1" } }] as any,
    });

    const figures = (global as any).__prismaCalls.filter((call: any) => "chargebackLostMinor" in (call.data ?? {}));
    expect(figures).toEqual([
      {
        where: { id: ORDER, chargebackLossIds: { equals: [] } },
        data: { chargebackLostMinor: null, chargebackLostAt: null, chargebackDisputeId: null },
      },
    ]);
  });
});

// The untransacted path, which is the one that matters: `applyClosedDisputeWrites` takes `openingTx ?? prisma`,
// and the won and lost decisions are called with no client (`orders.ts:2145`, `chargeback-writes-sweep.ts`). The
// prior read, the id write and the recompute are therefore three separate commits, so a concurrent decision can
// land between them. Both arms now re-read the row after writing and recompute from what it names, so the figure
// follows the row rather than the list the arm read. These two interleavings fail in opposite directions.
describe("a loss arm on the untransacted path, with a decision landing in between", () => {
  it("follows the row when another loss was named in between, so the figure is not understated", async () => {
    (global as any).__prismaCalls.length = 0;
    (global as any).__priorRows = [{ id: ORDER, chargebackLossIds: ["dp_1"], chargebackLostMinor: 15000, chargebackLostAt: NOW }];
    // The row moved on: another loss was recorded between this arm's read and its push.
    (global as any).__rowNow = ["dp_3", "dp_4"];
    (global as any).__ledgerRows = [
      { idempotencyKey: chargebackDisputeKeyOf(ORDER, "dp_3"), amountMinor: 7000, direction: "debit" },
      { idempotencyKey: chargebackDisputeKeyOf(ORDER, "dp_4"), amountMinor: 9000, direction: "debit" },
      { idempotencyKey: chargebackDisputeKeyOf(ORDER, "dp_2"), amountMinor: 25000, direction: "debit" },
    ];

    await applyClosedDisputeWrites({
      intentId: "pi_1",
      dispute: { id: "dp_2", amount: 25000 } as any,
      decision: "lost",
      now: NOW,
      disputedOrders: [{ id: ORDER, refundStatus: "manual", shop: { sellerId: "s1" } }] as any,
    });

    // The push names dp_2 on the row that moved, and the figure is the sum of what the row now carries - not of
    // the list this arm read, which would have counted dp_1 and missed dp_3 and dp_4.
    const figures = (global as any).__prismaCalls.filter((call: any) => "chargebackLostMinor" in (call.data ?? {}));
    expect(figures).toEqual([{ where: { id: ORDER, chargebackLossIds: { equals: ["dp_3", "dp_4", "dp_2"] } }, data: { chargebackLostMinor: 41000, chargebackLostAt: NOW } }]);
  });

  it("follows the row when a win took every other loss off, so the figure is not overstated", async () => {
    (global as any).__prismaCalls.length = 0;
    (global as any).__priorRows = [{ id: ORDER, chargebackLossIds: ["dp_1"], chargebackLostMinor: 15000, chargebackLostAt: NOW }];
    // A win on the other dispute cleared the row before this push landed.
    (global as any).__rowNow = [];
    (global as any).__ledgerRows = [
      { idempotencyKey: chargebackDisputeKeyOf(ORDER, "dp_2"), amountMinor: 25000, direction: "debit" },
    ];

    await applyClosedDisputeWrites({
      intentId: "pi_1",
      dispute: { id: "dp_2", amount: 25000 } as any,
      decision: "lost",
      now: NOW,
      disputedOrders: [{ id: ORDER, refundStatus: "manual", shop: { sellerId: "s1" } }] as any,
    });

    // dp_1's loss is gone from the row, so the figure is dp_2's alone. Summing the list this arm read would
    // have kept a loss the row no longer carries.
    const figures = (global as any).__prismaCalls.filter((call: any) => "chargebackLostMinor" in (call.data ?? {}));
    expect(figures).toEqual([{ where: { id: ORDER, chargebackLossIds: { equals: ["dp_2"] } }, data: { chargebackLostMinor: 25000, chargebackLostAt: NOW } }]);
  });

});
