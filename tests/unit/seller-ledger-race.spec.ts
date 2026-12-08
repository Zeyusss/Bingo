/**
 * Two syncs racing on the same order, with the database stubbed.
 *
 * The integration case cannot bite here: both racers read the same order, so the
 * loser's owed amount equals the winner's and dropping it changes nothing. This
 * file makes the two racers disagree on purpose - a different refundedMinor per
 * sync - and holds their first read until both have arrived, so both compute the
 * same sequence number and one of them has to lose the insert.
 *
 * No replica set: the unique index is stubbed by the create mock, which throws the
 * same duplicate-key error the driver does.
 */
jest.mock("@packages/libs/prisma", () => {
  const state: any = { rows: [], findManyCalls: 0, waiters: [], snapshots: [], race: false };
  const api = {
    // One snapshot per sync, in call order: the two racers deliberately disagree
    // about how much has been refunded, which is what makes a dropped debit visible.
    orders: { findUnique: async () => state.snapshots.shift() ?? null },
    shops: { findUnique: async () => ({ sellers: { releaseDelayDays: null } }) },
    ledger_entries: {
      findMany: async () => {
        state.findManyCalls += 1;
        // The barrier: hold each racer's read until both have arrived, so both see
        // the same rows and compute the same next sequence number. Without it the
        // syncs do not overlap and the case tests nothing.
        if (state.race && state.findManyCalls <= 2) {
          await new Promise<void>((resolve) => {
            state.waiters.push(resolve);
            if (state.waiters.length === 2) state.waiters.forEach((r: any) => r());
          });
        }
        return state.rows.map((r: any) => ({
          entryType: r.entryType,
          direction: r.direction,
          amountMinor: r.amountMinor,
        }));
      },
      create: async ({ data }: any) => {
        if (state.rows.some((r: any) => r.idempotencyKey === data.idempotencyKey)) {
          const error: any = new Error("E11000 duplicate key");
          error.code = "P2002";
          throw error;
        }
        state.rows.push({ ...data });
        return data;
      },
    },
  };
  (globalThis as any).__probe = state;
  return { __esModule: true, default: api };
});

const probe = () => (globalThis as any).__probe;

/** A 500.00 card order the platform collected, delivered, so the seller earns 45,000. */
const order = (refundedMinor: number | null, refundStatus: string | null) => ({
  id: "o1",
  shopId: "shop-1",
  status: "Paid",
  isDeleted: false,
  paymentMethod: "card",
  total: 500,
  platformFeeMinor: 5000,
  refundedMinor,
  refundStatus,
  refundUnattributedAt: null,
  fundsHeldBy: "platform",
  deliveryStatus: "Delivered",
  deliveredAt: new Date("2026-11-25T10:00:00Z"),
  deliveryConfirmedAt: null,
  cashRemittedAt: null,
});

let syncSellerLedgerForOrder: (orderId: string) => Promise<{ written: string[] }>;

beforeAll(() => {
  syncSellerLedgerForOrder = require("../../apps/order-service/src/utils/seller-ledger-write")
    .syncSellerLedgerForOrder;
});

const reset = () => {
  const state = probe();
  state.rows = [];
  state.snapshots = [];
  state.findManyCalls = 0;
  state.waiters = [];
  state.race = false;
};

const reversals = () =>
  probe()
    .rows.filter((row: any) => row.entryType === "sale_reversal")
    .map((row: any) => row.amountMinor)
    .sort((a: number, b: number) => a - b);

describe("two syncs racing on one order", () => {
  it("keeps both debits when the two racers read different refund totals", async () => {
    reset();
    // The earning first, on its own, so the order starts with a credit to reverse.
    probe().snapshots = [order(null, null)];
    await syncSellerLedgerForOrder("o1");
    expect(reversals()).toEqual([]);

    // Now two racers that disagree: 100.00 refunded in one, 400.00 in the other.
    probe().race = true;
    probe().findManyCalls = 0;
    probe().snapshots = [order(10000, "refunded"), order(40000, "refunded")];
    await Promise.all([syncSellerLedgerForOrder("o1"), syncSellerLedgerForOrder("o1")]);

    // 45,000 earned; 100.00 back leaves 36,000, 400.00 back leaves 9,000. Both
    // debits must be on the ledger, at two different keys.
    expect(reversals()).toEqual([9000, 27000]);
    expect(reversals().reduce((sum: number, amount: number) => sum + amount, 0)).toBe(36000);
    const keys = probe().rows.filter((row: any) => row.entryType === "sale_reversal").map((row: any) => row.idempotencyKey);
    expect(keys.sort()).toEqual(["order:o1:reversal:1", "order:o1:reversal:2"]);
  });

  it("writes one debit when the two racers read the same total", async () => {
    // This one cannot bite: equal amounts make a dropped loser indistinguishable
    // from a winner that already wrote the money. It is here to pin the ordinary
    // case, and the case above is the one that catches a lost debit.
    reset();
    probe().snapshots = [order(null, null)];
    await syncSellerLedgerForOrder("o1");

    probe().race = true;
    probe().findManyCalls = 0;
    probe().snapshots = [order(10000, "refunded"), order(10000, "refunded")];
    await Promise.all([syncSellerLedgerForOrder("o1"), syncSellerLedgerForOrder("o1")]);

    expect(reversals()).toEqual([9000]);
  });
});
