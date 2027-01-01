// The buyer's confirmation has to move the date the money is released, and nothing wrote it.
//
// The earning row is created by an upsert whose `availableAt` lives in `$setOnInsert`, so an order
// that earned at its delivery kept that date forever: the confirmation recomputed a release date,
// the upsert matched the row already there, and the write did nothing. Five surfaces promised the
// tap releases the shop's money and the ledger never heard about it - the finding on this cut's
// first hand.
//
// So the sync now re-dates an existing earning row, under two limits that are the whole argument:
// the move can only be EARLIER, because a later date is the platform holding money a rule has
// released, and only while the stored date is still in the future, because once the money is
// available the date it became available is a statement about the past.
//
// These cases drive the real writer twice over one fake client. A case that syncs once proves
// nothing about a row that already exists, which is exactly why the defect survived the first cut.
jest.mock("@packages/libs/prisma", () => {
  const state: any = { order: null, earningRow: null, refusals: [] as any[] };
  const api = {
    orders: { findUnique: async () => state.order, findMany: async () => [] },
    ledger_entries: {
      findFirst: async (args: any) => {
        // The earning row, if this pass is looking at one; the reversal and chargeback reads answer
        // nothing, which is what an order with no refund and no dispute looks like.
        const key = args?.where?.idempotencyKey;
        if (typeof key === "string" && key.endsWith(":earning")) return state.earningRow;
        return null;
      },
      findMany: async () => (state.earningRow ? [{ ...state.earningRow, entryType: "earning", direction: "credit", amountMinor: 0 }] : []),
      create: async ({ data }: any) => {
        state.refusals.push(data);
        return data;
      },
      update: async ({ data }: any) => data,
    },
    // The writer reads disputes and the per-order chargeback cap on every pass; this order has
    // neither, so both answer nothing.
    chargeback_disputes: { findMany: async () => [], create: async ({ data }: any) => data },
    chargeback_caps: {
      findUnique: async () => null,
      upsert: async ({ create }: any) => create,
      updateMany: async () => ({ count: 0 }),
    },
    $transaction: async (fn: any) => fn(api),
  };
  (api as any).__state = state;
  return { __esModule: true, default: api };
});
jest.mock("@packages/libs/seller-trust", () => ({
  // Fourteen days and a three-day floor, so the two passes below differ by the anchor alone.
  releaseTermsForShop: async () => ({ days: 14, thresholds: { releaseBufferDays: 3 } }),
}));
jest.mock("../../apps/order-service/src/utils/order-events", () => ({
  appendOrderEvent: jest.fn(async () => ({})),
  recordOrderEvent: jest.fn(async () => ({})),
}));

import prisma from "@packages/libs/prisma";
import { syncSellerLedgerForOrder } from "../../apps/order-service/src/utils/seller-ledger-write";
import { rawCommandDouble } from "../helpers/raw-command";
import { earningEntryFor } from "@packages/utils/seller-ledger";
import { formatDay } from "@packages/utils/date";

const db = prisma as any;
const state = (db as any).__state;

const SOLD = new Date("2027-01-01T10:00:00.000Z");
const DELIVERED = new Date("2027-01-02T10:00:00.000Z");
const FALLBACK = new Date("2027-01-15T10:00:00.000Z"); // sold + 14 days
const CONFIRMED = new Date("2027-01-03T10:00:00.000Z"); // -> released at the floor, 5 Jan

const order = (extra: Record<string, any> = {}) => ({
  id: "64b7f0f0f0f0f0f0f0f0f0f1",
  shopId: "64b7f0f0f0f0f0f0f0f0f0f2",
  userId: "64b7f0f0f0f0f0f0f0f0f0f3",
  status: "Paid",
  isDeleted: false,
  fundsHeldBy: "platform",
  paymentMethod: "Credit Card",
  deliveryStatus: "Delivered",
  deliveredAt: DELIVERED,
  deliveryConfirmedAt: null,
  cashRemittedAt: null,
  createdAt: SOLD,
  total: 50000,
  platformFeeMinor: 5000,
  platformFeeRecordedAt: new Date("2027-01-01T10:00:05.000Z"),
  refundedMinor: 0,
  refundStatus: null,
  chargebackLostAt: null,
  chargebackLostMinor: null,
  ...extra,
});

beforeEach(() => {
  jest.clearAllMocks();
  state.order = null;
  state.earningRow = null;
  state.refusals = [];
  (db.$runCommandRaw as any) = rawCommandDouble();
});

const rawCommands = () => (db.$runCommandRaw as jest.Mock).mock.calls.map((c: any[]) => c[0]);
const updateCommands = () => rawCommands().filter((c: any) => c?.update === "ledger_entries");

it("writes nothing on the insert pass, and re-dates the row the confirmation moves", async () => {
  // Pass one: no earning row yet, so the upsert inserts it with the fallback date.
  state.order = order();
  await syncSellerLedgerForOrder(order().id);
  expect(updateCommands()).toHaveLength(0);

  // Pass two: the row is already there and the order has not changed, so an ordinary re-sync - a
  // webhook, a sweep - reads no trust facts and writes nothing. That is the cost property this file
  // holds, and it is why the re-date is opt-in rather than always on.
  state.order = order();
  state.earningRow = { id: "le-1", availableAt: FALLBACK };
  await syncSellerLedgerForOrder(order().id);
  expect(updateCommands()).toHaveLength(0);

  // Pass three: the buyer confirmed, and the caller says so. The plan now dates the release at the
  // delivery floor - earlier than the date the row carries - so the row is re-dated.
  state.order = order({ deliveryConfirmedAt: CONFIRMED });
  await syncSellerLedgerForOrder(order().id, { reanchor: true });

  const updates = updateCommands();
  expect(updates).toHaveLength(1);
  const [update] = updates[0].updates;
  // The date it writes is the plan's, as Extended JSON.
  expect(update.u.$set.availableAt.$date).toBe(
    new Date(Math.max(CONFIRMED.getTime(), DELIVERED.getTime() + 3 * 86400000)).toISOString(),
  );
  // And the filter is what makes it safe: the row is not yet available, and it is later than the
  // date being written. Both comparisons are the server's, so a concurrent writer cannot slip in.
  expect(update.q.idempotencyKey).toContain(":earning");
  expect(update.q.$and).toHaveLength(2);
  expect(update.q.$and[0].availableAt.$gt.$date).toBeDefined();
  expect(update.q.$and[1].availableAt.$gt.$date).toBe(update.u.$set.availableAt.$date);
});

it("dates the row and says what happened, so the seller's line and the ledger agree after a re-date", async () => {
  // The re-date writes `availableAt` and nothing else, so any date the memo carried would be left
  // behind at the value it had before the confirmation - which is exactly what happened on the
  // stack: the row moved to 4 Jan and the seller's statement still read "released 15 Jan 2027".
  // The memo names no date now, and the seller's line reads the column, so the two cannot disagree.
  state.order = order({ deliveryConfirmedAt: CONFIRMED });
  state.earningRow = { id: "le-1", availableAt: FALLBACK };
  await syncSellerLedgerForOrder(order().id, { reanchor: true });

  const [update] = updateCommands()[0].updates;
  // The write carries the date and only the date.
  expect(Object.keys(update.u.$set)).toEqual(["availableAt"]);

  // The memo the writer plans for this order carries no day of its own. The terms are passed in
  // rather than left to the module defaults: this case first read `{ days, thresholds }`, which the
  // function ignores, so it was green only because the defaults happen to equal the mocked terms -
  // moving either default would have moved this case with no failure to say so.
  const entry = earningEntryFor(state.order, { waitDays: 14, bufferDays: 3 });
  expect(String(entry!.memo)).toBe(`Order ${state.order.id} delivered`);
  expect(String(entry!.memo)).not.toMatch(/\d{4}/);
  // And the date the seller reads is the one the ledger just wrote, formatted in the same clock.
  expect(formatDay(entry!.availableAt!)).toBe(formatDay(new Date(update.u.$set.availableAt.$date)));
});

it("leaves a date the money has already reached alone", async () => {
  // The row is already available - its date is in the past - so the confirmation does not rewrite
  // it. Restating a date the seller has already been paid against would rewrite their statement.
  state.order = order({ deliveryConfirmedAt: CONFIRMED });
  state.earningRow = { id: "le-1", availableAt: new Date("2020-01-01T00:00:00.000Z") };

  await syncSellerLedgerForOrder(order().id, { reanchor: true });
  expect(updateCommands()).toHaveLength(0);
});

it("never moves a release later", async () => {
  // The stored date is already the earlier of the two - a row written under a confirmed order whose
  // confirmation was later cleared. Nothing to do, and nothing to undo.
  state.order = order();
  state.earningRow = { id: "le-1", availableAt: new Date("2027-01-04T10:00:00.000Z") };

  await syncSellerLedgerForOrder(order().id, { reanchor: true });
  expect(updateCommands()).toHaveLength(0);
});
