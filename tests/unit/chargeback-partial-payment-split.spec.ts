// A partial dispute debited the seller for their whole earning.
//
// The debit was sized from the order alone - `min(earning, earning - taken)` - and the
// bank's own figure was never part of it, so a bank taking 300.00 on an order whose seller
// earned 450.00 took 450.00 out of the wallet. The seller was short the difference for good,
// and nothing recorded it: the shortfall was computed from what the bank took minus what was
// written, which is zero once the wallet has given up more than the bank asked for.
//
// The figure belongs to the payment, not the order. The provider reports one disputed amount
// and the app copies it onto every order's dispute row that payment carries, so dividing by
// an order's own total would debit the whole figure from every order. The denominator is the
// payment's total, and the split is allocated by largest remainder so the parts add up to
// what the bank took.
//
// These drive the real writer with a stateful fake database, so what they assert is the rows
// it wrote rather than the shape of a plan.
jest.mock("@packages/libs/prisma", () => {
  const state: any = {
    orders: new Map(),
    disputes: new Map(),
    rows: [],
    refusals: [],
    caps: new Map(),
  };
  const api = {
    orders: {
      findUnique: async ({ where }: any) => state.orders.get(where.id) ?? null,
      findMany: async ({ where }: any) =>
        [...state.orders.values()]
          .filter((row: any) => (where?.paymentIntentId ? row.paymentIntentId === where.paymentIntentId : true))
          .map((row: any) => ({ id: row.id, total: row.total, isDeleted: row.isDeleted })),
    },
    shops: { findUnique: async () => ({ sellers: { releaseDelayDays: null } }) },
    chargeback_disputes: {
      findMany: async ({ where }: any) => (state.disputes.get(where.orderId) ?? []).map((row: any) => ({ ...row })),
    },
    chargeback_caps: {
      upsert: async ({ where, create }: any) => {
        if (!state.caps.has(where.orderId)) state.caps.set(where.orderId, { ...create });
        return state.caps.get(where.orderId);
      },
      findUnique: async ({ where }: any) => {
        const row = state.caps.get(where.orderId);
        return row ? { ...row } : null;
      },
      updateMany: async ({ where, data }: any) => {
        const row = state.caps.get(where.orderId);
        if (!row) return { count: 0 };
        const lte = where?.takenMinor?.lte;
        if (lte !== undefined && !(row.takenMinor <= lte)) return { count: 0 };
        const gte = where?.takenMinor?.gte;
        if (gte !== undefined && !(row.takenMinor >= gte)) return { count: 0 };
        if (typeof where?.takenMinor === "number" && row.takenMinor !== where.takenMinor) return { count: 0 };
        if (data?.takenMinor?.increment !== undefined) row.takenMinor += data.takenMinor.increment;
        if (data?.takenMinor?.decrement !== undefined) row.takenMinor -= data.takenMinor.decrement;
        return { count: 1 };
      },
    },
    // The writer inserts with findAndModify on the idempotency key, so the call reports which arm it
    // took instead of leaving the caller to infer it from the row. The double answers the query it was
    // handed: the key comes from `query`, a call carrying no key throws, a row already under the key
    // answers updatedExisting: true, and a new row is written and answers false. The raw command is a
    // member of the client, not of a collection, because that is how the writer calls it.
    $runCommandRaw: async (command: any) => {
      if (command?.findAndModify !== "ledger_entries") {
        throw new Error(`the ledger double does not answer ${JSON.stringify(Object.keys(command ?? {}))}`);
      }
      const key = command?.query?.idempotencyKey;
      if (typeof key !== "string" || !key) {
        throw new Error("ledger_entries.findAndModify was called without a query on idempotencyKey");
      }
      const existing = state.rows.find((row: any) => row.idempotencyKey === key);
      if (existing) return { value: existing, lastErrorObject: { updatedExisting: true, n: 1 }, ok: 1 };
      // The raw command carries ids in Mongo's `{ $oid }` form; the rest of the double, and the
      // writer's own reads, compare them as strings. Storing them as they arrive would make every row
      // this double writes invisible to the reads that follow it.
      const set = command.update.$setOnInsert;
      // Fail closed on the document, not open: a bare Date where the writer sends `{ $date }` is a
      // string by the time the server sees it, and every later read of that column fails on it. A double
      // that accepted both shapes would let the regression back in with every unit case green, which is
      // the one thing this arm exists to prevent.
      if (set?.availableAt !== null && set?.availableAt !== undefined && typeof set.availableAt?.$date !== "string") {
        throw new Error(
          `ledger_entries.findAndModify sent availableAt as ${JSON.stringify(set.availableAt)}; a real write sends { $date: <iso> } because the raw command serialises a Date to a string`,
        );
      }
            if (typeof set?.createdAt?.$date !== "string") {
        throw new Error(`ledger_entries.findAndModify sent createdAt as ${JSON.stringify(set?.createdAt)}; the model defaults it, so a raw insert has to write { $date: <iso> }`);
      }
      if (typeof set?.currency !== "string") {
        throw new Error(`ledger_entries.findAndModify sent currency as ${JSON.stringify(set?.currency)}; the model defaults it to "EGP" and a raw insert has to write it`);
      }
if (set?.orderId !== undefined && typeof set.orderId?.$oid !== "string") {
        throw new Error(`ledger_entries.findAndModify sent orderId as ${JSON.stringify(set.orderId)}; a real write sends { $oid: <id> }`);
      }
      const row = {
        ...set,
        orderId: set?.orderId?.$oid ?? set?.orderId,
        // The raw command carries dates as extended JSON; the rest of the double, and the
        // writer's own reads, want a Date. A string here is a column Prisma cannot convert back.
        availableAt: set?.availableAt?.$date ? new Date(set.availableAt.$date) : set?.availableAt,
        shopId: set?.shopId?.$oid ?? set?.shopId,
        _id: `le_${state.rows.length + 1}`,
      };
      state.rows.push(row);
      return { value: row, lastErrorObject: { updatedExisting: false, upserted: row._id, n: 1 }, ok: 1 };
    },

    ledger_entries: {

      // matched instead of inserted, so no duplicate-key error is left to abort the caller's
      // transaction. It answers the query it was handed, not just the payload - the key comes from
      // `where`, and a call whose where names no key throws rather than writing something
      // plausible. The row it would have created is the row this double's own create writes.
      upsert: async function (this: any, args: any) {
        const key = args?.where?.idempotencyKey;
        if (typeof key !== "string" || !key) {
          throw new Error("ledger_entries.upsert was called without a where on idempotencyKey");
        }
        const existing = state.rows.find((row: any) => row.idempotencyKey === key);
        if (existing) return existing;
        return this.create({ data: args.create });
      },
      findFirst: async () => null,
      findMany: async ({ where }: any = {}) =>
        state.rows
          .filter((row: any) => (where?.orderId ? row.orderId === where.orderId : true))
          .map((row: any) => ({ ...row })),
      create: async ({ data }: any) => {
        if (state.rows.some((row: any) => row.idempotencyKey === data.idempotencyKey)) {
          const error: any = new Error("duplicate key");
          error.code = "P2002";
          throw error;
        }
        state.rows.push({ ...data, orderId: data.orderId ?? "o1" });
        return data;
      },
    },
    ledger_refusals: {
      create: async ({ data }: any) => {
        const duplicate = state.refusals.some(
          (row: any) =>
            row.orderId === data.orderId &&
            row.movementKey === data.movementKey &&
            row.reason === data.reason,
        );
        if (duplicate) {
          const error: any = new Error("duplicate key");
          error.code = "P2002";
          throw error;
        }
        state.refusals.push({ ...data });
        return data;
      },
    },
  };
  (globalThis as any).__split = state;
  return { __esModule: true, default: api };
});

import { syncSellerLedgerForOrder } from "../../apps/order-service/src/utils/seller-ledger-write";
import { SELLER_ENTRY } from "@packages/utils/seller-ledger";

const state = () => (globalThis as any).__split;

/** A card order the platform collected, with the fee it recorded. */
const makeOrder = (id: string, total: number, feeMinor: number, extra: any = {}) => ({
  id,
  shopId: "shop-1",
  status: "Paid",
  isDeleted: false,
  paymentMethod: "card",
  total,
  platformFeeMinor: feeMinor,
  platformFeeRecordedAt: new Date("2026-11-20T10:00:00Z"),
  refundedMinor: null,
  refundSettledMinor: null,
  refundStatus: null,
  refundUnattributedAt: null,
  fundsHeldBy: "platform",
  chargebackLostAt: null,
  chargebackLostMinor: null,
  deliveryStatus: "Delivered",
  deliveredAt: new Date("2026-11-25T10:00:00Z"),
  deliveryConfirmedAt: new Date("2026-11-25T10:00:00Z"),
  cashRemittedAt: null,
  paymentIntentId: "pi_1",
  ...extra,
});

/** Seed the earning row each order already carries, so the sync only plans the chargeback. */
const seed = (orders: any[], disputesByOrder: Record<string, any[]>) => {
  const s = state();
  s.orders = new Map(orders.map((order) => [order.id, order]));
  s.disputes = new Map(Object.entries(disputesByOrder));
  s.rows = orders.map((order) => ({
    entryType: SELLER_ENTRY.earning,
    direction: "credit",
    amountMinor: Math.round((order.total * 100) - order.platformFeeMinor),
    idempotencyKey: `order:${order.id}:earning`,
    availableAt: new Date("2026-12-02T10:00:00Z"),
    orderId: order.id,
  }));
  s.refusals = [];
  s.caps = new Map();
};

const debits = (orderId: string) =>
  state().rows.filter(
    (row: any) => row.entryType === SELLER_ENTRY.chargeback && row.orderId === orderId,
  );
const splitRows = () => state().refusals.filter((row: any) => row.reason === "chargeback-payment-split");

describe("a partial dispute debits the seller's share of what the bank took", () => {
  it("debits 300.00 rather than the 450.00 the seller earned", async () => {
    seed([makeOrder("o1", 500, 5000)], { o1: [{ disputeId: "dp_1", state: "lost", providerAmountMinor: 30_000 }] });
    await syncSellerLedgerForOrder("o1");

    // The whole fix in one case: the bank took 300.00, so 300.00 leaves the wallet. Before
    // this it was 450.00, the seller's entire earning, and the 150.00 was recorded nowhere.
    expect(debits("o1").map((row: any) => row.amountMinor)).toEqual([30_000]);
  });

  it("caps at the earning when the bank took more, and records nothing as a shortfall", async () => {
    // This passes before the fix and stays the regression guard: the wallet cannot give up
    // more than it holds, and what the bank took above the earning is the platform's share.
    seed([makeOrder("o1", 500, 5000)], { o1: [{ disputeId: "dp_1", state: "lost", providerAmountMinor: 50_000 }] });
    await syncSellerLedgerForOrder("o1");

    expect(debits("o1").map((row: any) => row.amountMinor)).toEqual([45_000]);
    expect(state().refusals.filter((row: any) => row.reason === "chargeback-exceeds-earning")).toEqual([]);
  });

  it("splits one payment's figure across its three orders by their totals", async () => {
    seed(
      [makeOrder("o1", 200, 0), makeOrder("o2", 300, 0), makeOrder("o3", 500, 0)],
      {
        o1: [{ disputeId: "dp_1", state: "lost", providerAmountMinor: 30_000 }],
        o2: [{ disputeId: "dp_2", state: "lost", providerAmountMinor: 30_000 }],
        o3: [{ disputeId: "dp_3", state: "lost", providerAmountMinor: 30_000 }],
      },
    );
    for (const id of ["o1", "o2", "o3"]) await syncSellerLedgerForOrder(id);

    // 200/300/500 of a 1000.00 payment taking 300.00: 60.00, 90.00 and 150.00, summing to
    // the bank's figure rather than debiting 300.00 from each of the three.
    expect(debits("o1").map((row: any) => row.amountMinor)).toEqual([6_000]);
    expect(debits("o2").map((row: any) => row.amountMinor)).toEqual([9_000]);
    expect(debits("o3").map((row: any) => row.amountMinor)).toEqual([15_000]);
    expect(debits("o1")[0].amountMinor + debits("o2")[0].amountMinor + debits("o3")[0].amountMinor).toBe(30_000);
  });

  it("allocates the remainder so equal orders sum to the bank's figure", async () => {
    // 100 minor units across three equal orders is 33.33 each; the parts have to add up to
    // 100, so the largest remainders take the extra unit and ties go to the lower order id.
    seed(
      [makeOrder("o1", 100, 0), makeOrder("o2", 100, 0), makeOrder("o3", 100, 0)],
      {
        o1: [{ disputeId: "dp_1", state: "lost", providerAmountMinor: 100 }],
        o2: [{ disputeId: "dp_2", state: "lost", providerAmountMinor: 100 }],
        o3: [{ disputeId: "dp_3", state: "lost", providerAmountMinor: 100 }],
      },
    );
    for (const id of ["o1", "o2", "o3"]) await syncSellerLedgerForOrder(id);

    const amounts = ["o1", "o2", "o3"].map((id) => debits(id)[0]?.amountMinor);
    expect(amounts).toEqual([34, 33, 33]);
    expect(amounts.reduce((sum, amount) => sum + amount, 0)).toBe(100);
  });

  it("counts a soft-deleted sibling in the payment's total rather than charging the whole figure", async () => {
    // Nothing produces this state today - the drain that sets isDeleted clears the intent -
    // but excluding the deleted order would leave this order dividing by a total that omits
    // it, so this order's share and the deleted one's share would both be the whole 300.00
    // and the payment would be debited twice. Counting it cannot double anything.
    seed(
      [makeOrder("o1", 500, 0), makeOrder("o2", 500, 0, { isDeleted: true })],
      {
        o1: [{ disputeId: "dp_1", state: "lost", providerAmountMinor: 30_000 }],
        o2: [{ disputeId: "dp_2", state: "lost", providerAmountMinor: 30_000 }],
      },
    );
    await syncSellerLedgerForOrder("o1");
    await syncSellerLedgerForOrder("o2");

    expect(debits("o1").map((row: any) => row.amountMinor)).toEqual([15_000]);
    expect(debits("o2").map((row: any) => row.amountMinor)).toEqual([15_000]);
    expect(debits("o1")[0].amountMinor + debits("o2")[0].amountMinor).toBe(30_000);
  });

  it("writes one debit when the same order syncs twice", async () => {
    seed([makeOrder("o1", 500, 5000)], { o1: [{ disputeId: "dp_1", state: "lost", providerAmountMinor: 30_000 }] });
    await syncSellerLedgerForOrder("o1");
    await syncSellerLedgerForOrder("o1");

    expect(debits("o1").map((row: any) => row.amountMinor)).toEqual([30_000]);
  });

  it("records the apportionment once for a payment carrying several orders, and never for one order", async () => {
    seed(
      [makeOrder("o1", 200, 0), makeOrder("o2", 300, 0)],
      {
        o1: [{ disputeId: "dp_1", state: "lost", providerAmountMinor: 30_000 }],
        o2: [{ disputeId: "dp_2", state: "lost", providerAmountMinor: 30_000 }],
      },
    );
    await syncSellerLedgerForOrder("o1");
    await syncSellerLedgerForOrder("o1");
    await syncSellerLedgerForOrder("o2");

    const rows = splitRows();
    expect(rows.map((row: any) => row.orderId)).toEqual(["o1", "o2"]);
    // The split is the app's arithmetic and it says so, including that nothing can correct it.
    expect(rows[0].detail).toContain("no ledger adjustment endpoint");
    expect(rows[0].amountMinor).toBe(12_000);
  });

  it("writes no apportionment line when the share came from the order's recorded loss", async () => {
    // A multi-order payment whose dispute row carries no figure: the share is this order's own
    // recorded loss, nothing was apportioned, and a line saying "the bank took null ... so this
    // order's share of it is 30000, apportioned by each order's total" would be three
    // falsehoods in one sentence a person reads.
    seed(
      [makeOrder("o1", 500, 5000, { chargebackLostMinor: 30_000 }), makeOrder("o2", 500, 5000)],
      { o1: [{ disputeId: "dp_1", state: "lost", providerAmountMinor: null }] },
    );
    await syncSellerLedgerForOrder("o1");

    expect(debits("o1").map((row: any) => row.amountMinor)).toEqual([30_000]);
    expect(splitRows()).toEqual([]);
  });

  it("writes no apportionment line for a single-order payment", async () => {
    seed([makeOrder("o1", 500, 5000)], { o1: [{ disputeId: "dp_1", state: "lost", providerAmountMinor: 30_000 }] });
    await syncSellerLedgerForOrder("o1");

    expect(splitRows()).toEqual([]);
  });

  it("uses the loss a person recorded when the dispute row carries no figure", async () => {
    // The reconciliation close writes a dispute row from a decision the provider reported
    // and does not always carry an amount; the figure a person entered lands on the order as
    // chargebackLostMinor. A recorded figure beats an assumption, so the debit is 300.00 and
    // not the 450.00 earning - the same defect from the other side.
    seed([makeOrder("o1", 500, 5000, { chargebackLostMinor: 30_000 })], {
      o1: [{ disputeId: "dp_1", state: "lost", providerAmountMinor: null }],
    });
    await syncSellerLedgerForOrder("o1");

    expect(debits("o1").map((row: any) => row.amountMinor)).toEqual([30_000]);
    expect(state().refusals.filter((row: any) => row.reason === "chargeback-exceeds-earning")).toEqual([]);
  });

  it("caps the per-order arm at the recorded loss too", async () => {
    // The arm that runs when the order carries no dispute row at all: the status says the
    // payment was pulled back and the person recorded 300.00, so the wallet gives up 300.00
    // rather than the whole earning.
    seed([makeOrder("o1", 500, 5000, { refundStatus: "disputed", chargebackLostMinor: 30_000 })], {});
    await syncSellerLedgerForOrder("o1");

    const legacy = state().rows.filter(
      (row: any) => row.entryType === SELLER_ENTRY.chargeback && row.idempotencyKey === "order:o1:chargeback",
    );
    expect(legacy.map((row: any) => row.amountMinor)).toEqual([30_000]);
  });

  it("keeps the earning-based cap when the event carried no figure", async () => {
    seed([makeOrder("o1", 500, 5000)], { o1: [{ disputeId: "dp_1", state: "lost", providerAmountMinor: null }] });
    await syncSellerLedgerForOrder("o1");

    // Unknown stays unknown: the share is null, the earning stands in for it, and the refusal
    // says the figure could not be priced rather than inventing one.
    expect(debits("o1").map((row: any) => row.amountMinor)).toEqual([45_000]);
  });
});
