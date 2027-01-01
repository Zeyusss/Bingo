// One payment, one debit.
//
// The reachable path this file exists for, each step at the line that makes it possible:
//
//   1. a card refund is queued and the settle sweep cannot read the provider, so the order reads
//      `unverified` - which is a reservation state (seller-ledger.ts, RESERVATION_REFUND_STATES) and
//      not a status the case gate refuses;
//   2. the bank takes the payment back and the shop loses the dispute. A person decides the case as
//      no refund, which closes it on the loss: the reservation is released, the order's refund
//      status is nulled (case-decision.ts), and the sync writes the `chargeback_loss` debit;
//   3. the provider settles the refund it was still holding. The webhook reads a null status, which
//      is not in REFUND_SETTLED_ELSEWHERE, so it writes "refunded" and syncs - and the reversal was
//      priced against the whole earning, because the bank's debit was in neither term.
//
// Step 3 is the one this file holds: the seller's net for the order must be one debit, not two. The
// arithmetic is driven through the real writer, not the planner alone, because the defect lived in
// what the writer handed the planner.
jest.mock("@packages/libs/prisma", () => {
  const state: any = { rows: [], order: null };
  const api: any = {
    orders: { findUnique: async () => state.order ?? null, findMany: async () => [] },
    shops: { findUnique: async () => ({ sellers: { releaseDelayDays: null } }) },
    // No dispute record: the per-order arm is the one this path writes through.
    chargeback_disputes: { findMany: async () => [] },
    chargeback_caps: {
      findUnique: async () => null,
      updateMany: async () => ({ count: 0 }),
    },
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
    ledger_entries: {
      findFirst: async () => null,
      findMany: async () =>
        state.rows.map((row: any) => ({
          entryType: row.entryType,
          direction: row.direction,
          amountMinor: row.amountMinor,
          idempotencyKey: row.idempotencyKey,
          orderId: row.orderId,
          availableAt: row.availableAt ?? null,
        })),
      create: async ({ data }: any) => {
        state.rows.push({ ...data });
        return data;
      },
    },
  };
  (globalThis as any).__ledger = state;
  return { __esModule: true, default: api };
});

const { walletBalanceOf } = require("../../packages/utils/seller-ledger");

const probe = () => (globalThis as any).__ledger;

// A 1,000.00 card order the platform collected, delivered, with a 10% fee: the seller earns 900.00.
const order = (over: Record<string, any> = {}) => ({
  id: "o1",
  shopId: "shop-1",
  status: "Paid",
  isDeleted: false,
  paymentMethod: "card",
  total: 1000,
  platformFeeMinor: 10000,
  refundedMinor: null,
  refundStatus: null,
  refundUnattributedAt: null,
  fundsHeldBy: "platform",
  deliveryStatus: "Delivered",
  // The SALE, where the release clock starts: a week before the delivery, so the sale clock runs out
  // on 2026-12-09 and the delivery floor is the earlier of the two. Without it the order cannot be
  // dated, so it earns nothing - and a case about taking an earning once has no earning to take.
  createdAt: new Date("2026-11-25T10:00:00Z"),
  deliveredAt: new Date("2026-12-02T10:00:00Z"),
  deliveryConfirmedAt: null,
  cashRemittedAt: null,
  chargebackLostAt: null,
  chargebackLostMinor: null,
  ...over,
});

const balanceOf = () =>
  walletBalanceOf(probe().rows, {
    now: new Date("2026-12-20T00:00:00Z"),
    heldMinor: 0,
    pendingRequestMinor: 0,
    refundReservedMinor: 0,
  });

let sync: (orderId: string) => Promise<{ written: string[] }>;

beforeAll(() => {
  sync = require("../../apps/order-service/src/utils/seller-ledger-write").syncSellerLedgerForOrder;
});

beforeEach(() => {
  probe().rows = [];
  probe().order = order();
});

describe("a refund that settles after a lost chargeback", () => {
  it("takes the earning once, not twice", async () => {
    // The close: the bank has returned the buyer's money and a person recorded what it took.
    probe().order = order({
      chargebackLostAt: new Date("2026-12-09T10:00:00Z"),
      chargebackLostMinor: 90000,
    });
    await sync("o1");
    expect(probe().rows.map((row: any) => row.entryType)).toEqual(["sale_earning", "chargeback_loss"]);
    const afterClose = balanceOf();
    expect(afterClose.availableMinor).toBe(0);
    expect(afterClose.owedMinor).toBe(0);

    // The provider settles the refund it was still holding. The status the close nulled is now
    // "refunded", so the reversal is offered - and it must find nothing left to take.
    probe().order = order({
      chargebackLostAt: new Date("2026-12-09T10:00:00Z"),
      chargebackLostMinor: 90000,
      refundStatus: "refunded",
      refundedMinor: 90000,
    });
    await sync("o1");

    expect(probe().rows.filter((row: any) => row.entryType === "sale_reversal")).toHaveLength(0);
    const afterSettle = balanceOf();
    // The sale is 900.00 earned and 900.00 taken back by the bank: the seller is square, not 900.00
    // in debt for a payment they never kept.
    expect(afterSettle.owedMinor).toBe(0);
    expect(afterSettle.availableMinor).toBe(0);
    expect(afterSettle.grossEarnedMinor).toBe(0);
  });

  it("still takes the rest when the bank took less than the earning", async () => {
    // The netting must not turn a real remainder into nothing: the bank took 400.00 of a 900.00
    // earning, so a full refund afterwards still owes the seller's wallet the other 500.00.
    probe().order = order({
      chargebackLostAt: new Date("2026-12-09T10:00:00Z"),
      chargebackLostMinor: 40000,
    });
    await sync("o1");
    expect(probe().rows.map((row: any) => row.entryType)).toEqual(["sale_earning", "chargeback_loss"]);

    probe().order = order({
      chargebackLostAt: new Date("2026-12-09T10:00:00Z"),
      chargebackLostMinor: 40000,
      refundStatus: "refunded",
      refundedMinor: 100000,
    });
    await sync("o1");

    const reversals = probe().rows.filter((row: any) => row.entryType === "sale_reversal");
    expect(reversals).toHaveLength(1);
    expect(reversals[0].amountMinor).toBe(50000);
    const balance = balanceOf();
    expect(balance.owedMinor).toBe(0);
    expect(balance.availableMinor).toBe(0);
  });
});
