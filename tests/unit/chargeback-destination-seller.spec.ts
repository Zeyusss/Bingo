// A loss the wallet never held, and the sentence that explains it.
//
// A destination charge paid the seller's own connected account at capture, so the money
// never entered this marketplace's wallet. The ledger's chargeback debit correctly returns
// null for that order: taking the loss out of a balance that never held the money would
// charge the seller twice for one dispute. That is not the defect and this file asserts it
// stays that way.
//
// The defect is the far side. `reportedRevenueOf` subtracts `chargebackLostMinor` from what
// the seller's screens report whatever `fundsHeldBy` says - and it should, the seller did
// lose the money - so a destination-charge seller's revenue dropped by a figure no ledger
// row recorded anywhere, the platform had no entry saying the loss happened, and the seller
// saw a smaller revenue beside a balance that was never touched with nothing on either
// screen to explain the gap.
//
// So: one refusal row where a person works through the ledger's holes, one carried figure so
// the card can say it, and the two must read the SAME number. That last part is the case's
// subject rather than a nicety - a record saying 100 beside a sentence saying 90 is worse
// than either being absent, because both look authoritative.
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("@packages/libs/prisma", () => {
  const state: any = {
    order: null,
    dashboardOrders: [],
    disputes: [],
    rows: [],
    refusals: [],
    caps: new Map(),
  };
  const api = {
    orders: {
      findUnique: async () => (state.order ? { ...state.order } : null),
      findMany: async () => state.dashboardOrders.map((row: any) => ({ ...row })),
      count: async () => state.dashboardOrders.length,
      // The shop scope's raw read: this shop's orders are all keyed as ObjectId, so the anomalous
      // set is empty. What a shop keyed both ways does is pinned in
      // seller-dashboard-both-shop-key-types.spec.ts.
      aggregateRaw: async () => [],
    },
    shops: {
      // Two readers, two shapes: the dashboard asks for the shop by seller, the ledger asks
      // for the shop's release delay by id.
      findUnique: async (args: any) =>
        args?.where?.sellerId
          ? {
              id: "shop-1",
              isDeleted: false,
              sellers: { isVerified: true, isBlocked: false, isDeleted: false },
            }
          : args?.where?.id === "shop-1"
            ? { ratings: 4.5 }
            : { sellers: { releaseDelayDays: null } },
    },
    products: { count: async () => 3 },
    shopAnalytics: { findUnique: async () => ({ totalVisitors: 10 }) },
    chargeback_disputes: {
      findMany: async () => state.disputes.map((dispute: any) => ({ ...dispute })),
    },
    chargeback_caps: {
      upsert: async ({ where, create }: any) => {
        if (!state.caps.has(where.orderId)) state.caps.set(where.orderId, { ...create });
        return state.caps.get(where.orderId);
      },
      findUnique: async ({ where }: any) => state.caps.get(where.orderId) ?? null,
      updateMany: async () => ({ count: 0 }),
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
      findMany: async () => state.rows.map((row: any) => ({ ...row })),
      create: async ({ data }: any) => {
        if (state.rows.some((row: any) => row.idempotencyKey === data.idempotencyKey)) {
          const error: any = new Error("duplicate key");
          error.code = "P2002";
          throw error;
        }
        state.rows.push({ ...data });
        return data;
      },
    },
    ledger_refusals: {
      // The unique index the service asserts at boot: (orderId, movementKey, reason). A fake
      // that appended every create could not show the redelivery case this file asserts.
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
  (globalThis as any).__ds = state;
  return { __esModule: true, default: api };
});

import { NET_MONEY_SELECT, connectedAccountLossOf, reportedRevenueOf } from "@packages/utils/order-status";
import { moneyStateOfStoredRow } from "@packages/utils/order-state";
import { SELLER_ENTRY, legacyChargebackKeyOf } from "@packages/utils/seller-ledger";
import { syncSellerLedgerForOrder } from "../../apps/order-service/src/utils/seller-ledger-write";
import { fetchShopStats } from "../../apps/seller-service/src/utils/dashboardData";

const state = () => (globalThis as any).__ds;

/** A 500.00 card order paid to the seller's own connected account, with a 100.00 loss on it. */
const order = (over: Record<string, unknown> = {}) => ({
  id: "o1",
  shopId: "shop-1",
  status: "Paid",
  isDeleted: false,
  paymentMethod: "card",
  total: 500,
  platformFeeMinor: 5000,
  platformFeeRecordedAt: new Date("2026-11-20T10:00:00Z"),
  refundedMinor: null,
  refundSettledMinor: null,
  refundStatus: "disputed",
  refundUnattributedAt: null,
  fundsHeldBy: "seller",
  chargebackLostAt: new Date("2026-12-05T10:00:00Z"),
  chargebackLostMinor: 10_000,
  deliveryStatus: "Delivered",
  deliveredAt: new Date("2026-11-25T10:00:00Z"),
  deliveryConfirmedAt: new Date("2026-11-25T10:00:00Z"),
  cashRemittedAt: null,
  ...over,
});

const reset = (over: Record<string, unknown> = {}) => {
  const s = state();
  s.order = order(over);
  // The dashboard reads orders, not ledger rows: the same order, as the screen sees it.
  s.dashboardOrders = [{ ...s.order, createdAt: new Date("2026-12-01T10:00:00Z") }];
  s.disputes = [];
  s.rows = [];
  s.refusals = [];
  s.caps = new Map();
};

beforeEach(() => reset());

it("records the loss where a person can read it, and writes no debit", async () => {
  const result = await syncSellerLedgerForOrder("o1");

  // The debit is still correctly absent: this wallet never held the money.
  expect(result.written).toEqual([]);
  expect(state().rows).toEqual([]);
  // And the loss is recorded rather than dropped, on the key the debit would have carried.
  expect(state().refusals).toHaveLength(1);
  const refusal = state().refusals[0];
  expect(refusal.reason).toBe("chargeback-held-by-seller");
  expect(refusal.movementKey).toBe(legacyChargebackKeyOf("o1"));
  expect(refusal.entryType).toBe(SELLER_ENTRY.chargeback);
  expect(refusal.amountMinor).toBe(10_000);
  expect(refusal.amountUnknown).toBeFalsy();
  expect(refusal.detail).toContain("connected account");
});

it("records the figure the screen subtracts, not a second one", async () => {
  // The case's subject: one number, read from two places. The refusal is the record, the
  // payload is what the seller is told, and they are the same figure in the same units.
  await syncSellerLedgerForOrder("o1");
  const stats = await fetchShopStats("seller-1");

  const recordedMinor = state().refusals[0].amountMinor;
  expect(stats.connectedAccountLossTotal).toBe(100);
  expect(Math.round(stats.connectedAccountLossTotal * 100)).toBe(recordedMinor);
  // And the revenue the seller sees really is lower by exactly that: 500 of orders, 100 of
  // it taken from their own account, no refunds in play.
  expect(stats.totalRevenue).toBe(400);
  expect(stats.totalRevenue).toBe(reportedRevenueOf(state().dashboardOrders[0], moneyStateOfStoredRow(state().dashboardOrders[0])));
});

it("writes one row when the same movement is delivered twice", async () => {
  // The key is what makes this true, and a key is exactly what a later edit changes.
  await syncSellerLedgerForOrder("o1");
  // Far enough apart that a key carrying a clock would differ. Without the wait, a key built
  // from the time of the write passes this case by landing in the same millisecond, which is
  // the fixture agreeing with itself rather than the key doing its job.
  await new Promise((resolve) => setTimeout(resolve, 5));
  await syncSellerLedgerForOrder("o1");

  expect(state().refusals).toHaveLength(1);
  expect(state().refusals[0].movementKey).toBe(legacyChargebackKeyOf("o1"));
});

it("gives an order that does not say who held the funds its own reason", async () => {
  reset({ fundsHeldBy: null });

  await syncSellerLedgerForOrder("o1");
  const stats = await fetchShopStats("seller-1");

  // A different claim: the wallet was not debited either, but nothing says where the loss
  // landed, so it is not printed on the seller's screen as a fact about their bank account.
  expect(state().refusals).toHaveLength(1);
  expect(state().refusals[0].reason).toBe("chargeback-holder-unknown");
  expect(state().refusals[0].detail).toContain("does not say who held the funds");
  expect(stats.connectedAccountLossTotal).toBe(0);
});

it("leaves an order the platform collected to the arms that debit it", async () => {
  reset({ fundsHeldBy: "platform" });

  await syncSellerLedgerForOrder("o1");

  expect(state().refusals.filter((row: any) => row.reason === "chargeback-held-by-seller")).toEqual([]);
  expect(state().refusals.filter((row: any) => row.reason === "chargeback-holder-unknown")).toEqual([]);
});

it("prices a loss nobody recorded an amount for as unknown, not as nothing", async () => {
  reset({ chargebackLostMinor: null });

  await syncSellerLedgerForOrder("o1");

  expect(state().refusals).toHaveLength(1);
  expect(state().refusals[0].amountMinor).toBe(0);
  expect(state().refusals[0].amountUnknown).toBe(true);
  // And the screen claims nothing: a loss with no figure is not a figure to print.
  expect((await fetchShopStats("seller-1")).connectedAccountLossTotal).toBe(0);
});

it("reads the column that decides this from the money select", () => {
  // Pinned as a shape, not as a figure, and the difference is worth stating because this
  // case cannot do more: the fake hands the row over whatever the projection says, so
  // dropping the column reds this case and leaves every behavioural case green. What the
  // drop would actually do is answer `undefined` for every row, and `connectedAccountLossOf`
  // tests `!== "seller"` - so the card's line would disappear on every order that has one,
  // silently, rather than print a wrong number. A missing figure is the harder one to notice.
  expect(NET_MONEY_SELECT.fundsHeldBy).toBe(true);
  expect(NET_MONEY_SELECT.chargebackLostMinor).toBe(true);
});

it("answers only for the seller's own account", () => {
  expect(connectedAccountLossOf({ fundsHeldBy: "seller", chargebackLostMinor: 10_000 })).toBe(100);
  expect(connectedAccountLossOf({ fundsHeldBy: "platform", chargebackLostMinor: 10_000 })).toBe(0);
  expect(connectedAccountLossOf({ fundsHeldBy: null, chargebackLostMinor: 10_000 })).toBe(0);
  expect(connectedAccountLossOf({ fundsHeldBy: "seller", chargebackLostMinor: null })).toBe(0);
});
