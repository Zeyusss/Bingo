// A release date, once written, does not move.
//
// Zeyad's condition on the trust ladder: an order already in flight when a seller crosses the
// threshold must not restate a release that already happened. The date lives on the earning row, not
// on the seller, and the writer reads the ladder only when it is about to insert - so a seller who
// becomes established this afternoon does not shorten the hold on this morning's orders, and a
// threshold an admin moves tomorrow does not reach back into money the platform has already promised.
//
// The second half of the same property is the cost: a re-sync of an order that already earned reads
// no trust facts at all. That is the common path - every webhook and every sweep touches orders that
// earned days ago - and it is why the entry is built twice rather than once.
jest.mock("@packages/libs/prisma", () => {
  const { ledgerRefusalsDouble } = require("../helpers/ledger-refusals-double");
  const state: any = { rows: [] as any[], order: null as any, refusals: [] as any[] };
  const api = {
    orders: { findUnique: async () => state.order, findMany: async () => [] },
    // The ladder itself is doubled below; this collection is here because the writer reads the shop
    // for the wallet lock and for nothing else on this path.
    shops: { findUnique: async () => ({ sellers: { releaseDelayDays: null } }) },
    wallet_locks: { upsert: async () => ({ shopId: "shop-1", serial: 1 }) },
    chargeback_disputes: { findMany: async () => [] },
    $runCommandRaw: async (command: any) => {
      const key = command?.query?.idempotencyKey;
      const existing = state.rows.find((row: any) => row.idempotencyKey === key);
      if (existing) return { value: existing, lastErrorObject: { updatedExisting: true, n: 1 }, ok: 1 };
      const set = command.update.$setOnInsert;
      const row = {
        ...set,
        orderId: set?.orderId?.$oid ?? set?.orderId,
        shopId: set?.shopId?.$oid ?? set?.shopId,
        availableAt: set?.availableAt?.$date ? new Date(set.availableAt.$date) : set?.availableAt,
        _id: `le_${state.rows.length + 1}`,
      };
      state.rows.push(row);
      return { value: row, lastErrorObject: { updatedExisting: false, upserted: row._id, n: 1 }, ok: 1 };
    },
    // A write the writer refuses lands here rather than throwing, so a case that trips a refusal
    // reads the reason instead of a TypeError.
    ledger_refusals: ledgerRefusalsDouble(() => state.refusals),
    ledger_entries: {
      findFirst: async ({ where }: any) =>
        state.rows.find((row: any) => row.idempotencyKey === where?.idempotencyKey) ?? null,
      findMany: async () => state.rows,
      create: async ({ data }: any) => {
        state.rows.push(data);
        return data;
      },
      upsert: async () => null,
    },
    __state: state,
  };
  (globalThis as any).__ledgerState = state;
  return { __esModule: true, default: api };
});
// The ladder, doubled so a case can move the seller from one rung to the other between two syncs.
jest.mock("@packages/libs/seller-trust", () => ({
  __esModule: true,
  releaseTermsForShop: jest.fn(),
}));

import { releaseTermsForShop } from "@packages/libs/seller-trust";
import { syncSellerLedgerForOrder } from "../../apps/order-service/src/utils/seller-ledger-write";

const state = () => (globalThis as any).__ledgerState;
const ORDER_ID = "0123456789abcdef01234567";
const DAY = 24 * 60 * 60 * 1000;
// Sold on 1 November, delivered on 1 December: the new rung's fourteen days are already spent, so
// the delivery floor is what dates this earning.
const SOLD = new Date("2026-11-01T10:00:00Z");
const DELIVERED = new Date("2026-12-01T10:00:00Z");

const terms = (over: Record<string, unknown> = {}) => ({
  days: 14,
  rung: "new",
  facts: null,
  thresholds: { minDeliveredOrders: 20, maxCaseRateBps: 300, minAccountAgeDays: 90, releaseBufferDays: 3 },
  shortfall: [],
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  state().rows = [];
  state().refusals = [];
  state().order = {
    id: ORDER_ID,
    shopId: "shop-1",
    status: "Paid",
    isDeleted: false,
    paymentMethod: "Card",
    total: 500,
    platformFeeMinor: 5000,
    refundedMinor: 0,
    refundStatus: null,
    refundUnattributedAt: null,
    refundSettledMinor: null,
    fundsHeldBy: "platform",
    deliveryStatus: "Delivered",
    createdAt: SOLD,
    deliveredAt: DELIVERED,
    deliveryConfirmedAt: null,
    cashRemittedAt: null,
  };
  (releaseTermsForShop as jest.Mock).mockResolvedValue(terms());
});

it("writes the release date the new rung gives it, and keeps it when the seller crosses", async () => {
  const first = await syncSellerLedgerForOrder(ORDER_ID);
  expect(first.written).toEqual([`order:${ORDER_ID}:earning`]);
  const row = state().rows[0];
  // The delivery floor decided this one: three days after the parcel arrived.
  expect(row.availableAt).toEqual(new Date(DELIVERED.getTime() + 3 * DAY));

  // The seller is established by the next sync. The order has already earned, so the date it earned
  // under is the date it keeps.
  (releaseTermsForShop as jest.Mock).mockResolvedValue(
    terms({ days: 2, rung: "established", shortfall: [] }),
  );
  const second = await syncSellerLedgerForOrder(ORDER_ID);

  expect(second.written).toEqual([]);
  expect(state().rows).toHaveLength(1);
  expect(state().rows[0].availableAt).toEqual(new Date(DELIVERED.getTime() + 3 * DAY));
});

it("reads no trust facts at all when the order has already earned", async () => {
  await syncSellerLedgerForOrder(ORDER_ID);
  expect(releaseTermsForShop).toHaveBeenCalledTimes(1);

  // The ladder is a read of the shop's whole record: two aggregations and an account age. On a
  // re-sync there is nothing to decide, so there is nothing to read.
  (releaseTermsForShop as jest.Mock).mockClear();
  await syncSellerLedgerForOrder(ORDER_ID);
  expect(releaseTermsForShop).not.toHaveBeenCalled();
});

it("dates a different order by the rung in force when it earns, not by the earlier one", async () => {
  await syncSellerLedgerForOrder(ORDER_ID);

  // A second order, sold later and delivered later, earns under the fast rung: two days from the
  // sale is 4 December and the floor is 4 December, so the row is dated by whichever is later - and
  // it is a new row with its own date rather than a rewrite of the first.
  state().order = {
    ...state().order,
    id: "0123456789abcdef01234568",
    createdAt: new Date("2026-12-02T10:00:00Z"),
    deliveredAt: new Date("2026-12-04T10:00:00Z"),
  };
  (releaseTermsForShop as jest.Mock).mockResolvedValue(terms({ days: 2, rung: "established" }));

  const result = await syncSellerLedgerForOrder("0123456789abcdef01234568");

  expect(result.written).toHaveLength(1);
  const second = state().rows.find(
    (row: any) => row.idempotencyKey === "order:0123456789abcdef01234568:earning",
  );
  expect(second.availableAt).toEqual(new Date("2026-12-07T10:00:00Z"));
  // And the first row is untouched by the second order's terms.
  expect(state().rows[0].availableAt).toEqual(new Date(DELIVERED.getTime() + 3 * DAY));
});
