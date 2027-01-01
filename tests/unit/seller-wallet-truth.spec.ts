// The seller's withdrawable number, driven the whole way: a sale, a refund, a chargeback, a
// chargeback won, and then the wallet read.
//
// This is the one number in the system that must not be approximately right, so the test
// runs the real writer and the real balance function over an in-memory database rather than
// re-implementing either. The fake carries the one property the real database carries and a
// mock usually does not: the ledger's unique idempotency key, so "the same movement cannot be
// written twice" is tested rather than assumed.
//
// The numbers are worked out by hand from the fixture, not by calling the module that writes
// them, using the one rule the money has (`orderMoneyOf`): the recorded fee is split by the
// share of the charge that was kept, so a 500.00 order with a 50.00 fee leaves the seller
// 450.00, and a 100.00 refund leaves 400.00 kept, a 40.00 fee and 360.00 for the seller.
const mockDb = {
  orders: new Map<string, any>(),
  ledger: [] as any[],
  refusals: [] as any[],
  keys: new Set<string>(),
};

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: {
      findUnique: async ({ where }: any) => mockDb.orders.get(where.id) ?? null,
      findMany: async ({ where }: any) =>
        [...mockDb.orders.values()].filter(
          (order) => !where?.id || order.id === where.id,
        ),
      updateMany: async ({ where, data }: any) => {
        const order = mockDb.orders.get(where.id);
        if (!order) return { count: 0 };
        Object.assign(order, data);
        return { count: 1 };
      },
    },
    shops: {
      findUnique: async () => ({ sellers: { releaseDelayDays: 0 } }),
    },
    // The writer plans both chargeback arms from the dispute record. These cases are
    // about the arms' arithmetic on an order with no dispute, so the record is empty
    // here; the per-dispute cases live in chargeback-per-dispute.spec.ts.
    chargeback_disputes: { findMany: async () => [] },
    // The writer inserts with findAndModify on the idempotency key and reads which arm it took, so
    // the client answers that command against the same ledger the reads above answer from. A canned
    // reply would make every duplicate read as a fresh write.
    // A `jest.fn` rather than a bare function, so a case can read what the writer asked and one
    // case can answer a reply the store never would.
    $runCommandRaw: jest.fn(async (command: any) => {
      if (command?.findAndModify !== "ledger_entries") {
        throw new Error(`this double answers the ledger's findAndModify and nothing else, got ${JSON.stringify(Object.keys(command ?? {}))}`);
      }
      const key = command?.query?.idempotencyKey;
      if (typeof key !== "string" || !key) {
        throw new Error("ledger_entries.findAndModify was called without a query on idempotencyKey");
      }
      const existing = mockDb.ledger.find((row: any) => row.idempotencyKey === key);
      if (existing) return { value: existing, lastErrorObject: { updatedExisting: true, n: 1 }, ok: 1 };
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
        id: `le_${mockDb.ledger.length + 1}`,
        createdAt: new Date(),
        ...set,
        orderId: set?.orderId?.$oid ?? set?.orderId,
        // The raw command carries dates as extended JSON; the rest of the double, and the
        // writer's own reads, want a Date. A string here is a column Prisma cannot convert back.
        availableAt: set?.availableAt?.$date ? new Date(set.availableAt.$date) : set?.availableAt,
        shopId: set?.shopId?.$oid ?? set?.shopId,
      };
      mockDb.ledger.push(row);
      mockDb.keys.add(key);
      return { value: row, lastErrorObject: { updatedExisting: false, upserted: row.id, n: 1 }, ok: 1 };
    }),
    ledger_entries: {
      // The writer's insert is an upsert on the idempotency key: a row already under the key is
      // matched instead of inserted, so no duplicate-key error is left to abort the caller's
      // transaction. It answers the query it was handed, not just the payload - the key comes from
      // `where`, and a call whose where names no key throws rather than writing something
      // plausible. The row it would have created is the row this double's own create writes.
      upsert: async function (this: any, args: any) {
        const key = args?.where?.idempotencyKey;
        if (typeof key !== "string" || !key) {
          throw new Error("ledger_entries.upsert was called without a where on idempotencyKey");
        }
        const existing = mockDb.ledger.find((row: any) => row.idempotencyKey === key);
        if (existing) return existing;
        return this.create({ data: args.create });
      },
      create: async ({ data }: any) => {
        if (mockDb.keys.has(data.idempotencyKey)) {
          throw Object.assign(new Error("duplicate key"), { code: "P2002" });
        }
        mockDb.keys.add(data.idempotencyKey);
        const row = { id: `le_${mockDb.ledger.length + 1}`, createdAt: new Date(), ...data };
        mockDb.ledger.push(row);
        return row;
      },
      findMany: async ({ where }: any) =>
        mockDb.ledger.filter(
          (row) =>
            (where?.orderId ? row.orderId === where.orderId : true) &&
            (where?.account ? row.account === where.account : true) &&
            (where?.shopId ? row.shopId === where.shopId : true),
        ),
      findFirst: async ({ where }: any) =>
        mockDb.ledger.find((row) => row.idempotencyKey === where.idempotencyKey) ?? null,
    },
    ledger_refusals: {
      create: async ({ data }: any) => {
        const key = `${data.orderId}:${data.movementKey}:${data.reason}`;
        if (mockDb.keys.has(`refusal:${key}`)) {
          throw Object.assign(new Error("duplicate key"), { code: "P2002" });
        }
        mockDb.keys.add(`refusal:${key}`);
        mockDb.refusals.push(data);
        return data;
      },
      findMany: async () => mockDb.refusals,
    },
  },
}));

import { syncSellerLedgerForOrder } from "../../apps/order-service/src/utils/seller-ledger-write";
import { walletBalanceOf } from "@packages/utils/seller-ledger";

const ORDER_ID = "order_1";
const SHOP_ID = "shop_1";

const balance = () =>
  walletBalanceOf(
    mockDb.ledger.filter((row) => row.account === "seller"),
    { now: new Date(), heldMinor: 0, pendingRequestMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */},
  );

const setOrder = (overrides: Record<string, unknown> = {}) => {
  mockDb.orders.set(ORDER_ID, {
    id: ORDER_ID,
    shopId: SHOP_ID,
    status: "Paid",
    isDeleted: false,
    paymentMethod: "Card",
    total: 500,
    platformFeeMinor: 5000,
    refundedMinor: 0,
    refundStatus: null,
    fundsHeldBy: "platform",
    deliveryStatus: "Delivered",
    // The sale and the delivery, both in the past: forty days ago sold and thirty days ago delivered,
    // so the release date the ladder computes (the later of the sale clock and the delivery floor) is
    // behind us and the money is available. A row with no sale date has no release date at all.
    createdAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000),
    deliveredAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
    ...overrides,
  });
};

beforeEach(() => {
  mockDb.orders.clear();
  mockDb.ledger.length = 0;
  mockDb.refusals.length = 0;
  mockDb.keys.clear();
});

describe("a sale, then a refund, then the wallet", () => {
  it("counts the sale, then takes it back when the refund settles", async () => {
    setOrder();

    // 1. The sale. 500.00 less the platform's 50.00, released: 450.00 is the seller's.
    await syncSellerLedgerForOrder(ORDER_ID);
    expect(balance().availableMinor).toBe(45_000);
    expect(balance().grossEarnedMinor).toBe(45_000);

    // 2. The refund settles, in full, through the provider.
    setOrder({ refundedMinor: 50_000, refundStatus: "refunded" });
    const settled = await syncSellerLedgerForOrder(ORDER_ID, {
      refundEventId: "re_1",
      refundSettled: true,
    });
    expect(settled.written).toEqual(["order:order_1:reversal:re_1"]);

    // Nothing is left to take out: the number a seller could withdraw is zero.
    expect(balance().availableMinor).toBe(0);
    expect(balance().grossEarnedMinor).toBe(0);
    expect(balance().reversedMinor).toBe(45_000);
  });

  it("writes nothing when the same refund is processed twice", async () => {
    setOrder();
    await syncSellerLedgerForOrder(ORDER_ID);
    setOrder({ refundedMinor: 50_000, refundStatus: "refunded" });

    const first = await syncSellerLedgerForOrder(ORDER_ID, {
      refundEventId: "re_1",
      refundSettled: true,
    });
    const second = await syncSellerLedgerForOrder(ORDER_ID, {
      refundEventId: "re_1",
      refundSettled: true,
    });

    expect(first.written).toHaveLength(1);
    expect(second.written).toEqual([]);
    // One debit, not two: the balance is the same number after the replay.
    expect(mockDb.ledger.filter((row) => row.entryType === "sale_reversal")).toHaveLength(1);
    expect(balance().availableMinor).toBe(0);
  });

  it("takes back only the second refund's share on a second partial refund", async () => {
    setOrder();
    await syncSellerLedgerForOrder(ORDER_ID);

    // A 100.00 refund, settled: 400.00 kept, so 40.00 of the fee and 360.00 for the seller.
    setOrder({ refundedMinor: 10_000, refundStatus: "refunded" });
    await syncSellerLedgerForOrder(ORDER_ID, { refundEventId: "re_1", refundSettled: true });
    expect(balance().availableMinor).toBe(36_000);

    // A second 100.00 refund: 300.00 kept, so 30.00 of the fee and 270.00 for the seller.
    // The fee comes back with the refunded share, so the debit is 90.00 and not 100.00.
    setOrder({ refundedMinor: 20_000 });
    await syncSellerLedgerForOrder(ORDER_ID, { refundEventId: "re_1+re_2", refundSettled: true });
    expect(balance().availableMinor).toBe(27_000);
    expect(mockDb.ledger.filter((row) => row.entryType === "sale_reversal")).toHaveLength(2);
  });
});

describe("a chargeback", () => {
  it("takes the sale back when the bank opens it, once, however often it is processed", async () => {
    setOrder();
    await syncSellerLedgerForOrder(ORDER_ID);
    expect(balance().availableMinor).toBe(45_000);

    setOrder({ refundStatus: "disputed" });
    await syncSellerLedgerForOrder(ORDER_ID);
    const replay = await syncSellerLedgerForOrder(ORDER_ID);

    expect(replay.written).toEqual([]);
    expect(mockDb.ledger.filter((row) => row.entryType === "chargeback_loss")).toHaveLength(1);
    expect(balance().availableMinor).toBe(0);
    expect(balance().chargedBackMinor).toBe(45_000);
  });

  it("keeps the debit when the disputed status clears with nothing saying the dispute was won", async () => {
    setOrder();
    await syncSellerLedgerForOrder(ORDER_ID);
    setOrder({ refundStatus: "disputed" });
    await syncSellerLedgerForOrder(ORDER_ID);
    expect(balance().availableMinor).toBe(0);

    // The status is cleared with no dispute row behind it and no loss marker either, so nothing
    // on the order says the dispute was won. A cleared marker is not a win: the case-reservation
    // flow never stamps "disputed", so the same cleared shape belongs to an order whose
    // chargeback is still live. The debit stands, no credit is written, and the row is waiting
    // for a person - which is what the repair pass says about this shape, rather than the next
    // transition of the order saying it.
    setOrder({ refundStatus: null });
    await syncSellerLedgerForOrder(ORDER_ID);
    const replay = await syncSellerLedgerForOrder(ORDER_ID);

    expect(replay.written).toEqual([]);
    expect(mockDb.ledger.filter((row) => row.entryType === "chargeback_loss")).toHaveLength(1);
    expect(mockDb.ledger.filter((row) => row.entryType === "chargeback_won")).toHaveLength(0);
    expect(balance().availableMinor).toBe(0);
    expect(balance().chargedBackMinor).toBe(45_000);
  });
});

describe("a movement the ledger owes and cannot compute", () => {
  it("is recorded as a refusal instead of skipped, once per movement", async () => {
    // A card order whose platform fee was never recorded: the seller's share is unknown,
    // so neither the earning nor the refund's reversal can be computed. 0 is what the
    // column actually holds in that state - it defaults to 0 and the write that would
    // record the fee never ran - and `orderMoneyOf` reads 0 on a card order as "not
    // recorded" rather than as a fee of nothing.
    setOrder({ platformFeeMinor: 0, refundedMinor: 50_000, refundStatus: "refunded" });

    const result = await syncSellerLedgerForOrder(ORDER_ID, {
      refundEventId: "re_1",
      refundSettled: true,
    });
    await syncSellerLedgerForOrder(ORDER_ID, { refundEventId: "re_1", refundSettled: true });

    expect(result.refusals.map((refusal: any) => refusal.reason)).toContain("earning-unknown");
    // Recorded once, not once per sync.
    expect(mockDb.refusals).toHaveLength(1);
    expect(mockDb.refusals[0]).toMatchObject({
      orderId: ORDER_ID,
      shopId: SHOP_ID,
      reason: "earning-unknown",
    });
    expect(mockDb.ledger).toHaveLength(0);
  });

  it("records a chargeback it cannot compute the same way", async () => {
    setOrder({ platformFeeMinor: 0 });
    await syncSellerLedgerForOrder(ORDER_ID);
    // The fee is still the one this order never recorded: setOrder rebuilds the whole
    // row, so a fixture that dropped it here would hand the writer a known fee.
    setOrder({ platformFeeMinor: 0, refundStatus: "disputed" });
    const result = await syncSellerLedgerForOrder(ORDER_ID);

    expect(result.refusals.map((refusal: any) => refusal.reason)).toContain("chargeback-unknown");
    expect(mockDb.refusals[0].movementKey).toBe("order:order_1:chargeback");
  });
});

describe("a recorded loss on an order a case had reserved", () => {
  // The dispute handler never stamps "disputed" on an order carrying a refund state, and a
  // case reservation is one of those on purpose, so the debit on this path is derived from
  // the loss the close records rather than from the status. That makes the won-dispute
  // credit's own gate the one that matters: it reads anything that is not "disputed" as a
  // resolved dispute, and a reservation is not resolved.
  //
  // The fixture uses a whole loss, so the debit is the whole earning both before and after
  // the chargeback debit is apportioned: these cases are about the credit that cancelled
  // it, not about its size.
  const reservedWithLoss = (over: Record<string, unknown> = {}) =>
    setOrder({
      total: 800,
      platformFeeMinor: 8000,
      refundStatus: "manual_pending",
      chargebackLostAt: new Date("2026-12-07T09:00:00Z"),
      chargebackLostMinor: 80_000,
      ...over,
    });

  it("keeps the debit and writes no won-dispute credit", async () => {
    setOrder({ total: 800, platformFeeMinor: 8000 });
    await syncSellerLedgerForOrder(ORDER_ID);
    expect(balance().availableMinor).toBe(72_000);

    reservedWithLoss();
    const result = await syncSellerLedgerForOrder(ORDER_ID);

    expect(result.written).toEqual(["order:order_1:chargeback"]);
    expect(mockDb.ledger.filter((row) => row.entryType === "chargeback_won")).toHaveLength(0);
    const debits = mockDb.ledger.filter((row) => row.entryType === "chargeback_loss");
    expect(debits).toHaveLength(1);
    expect(debits[0].amountMinor).toBe(72_000);
    expect(debits[0].idempotencyKey).toBe("order:order_1:chargeback");
    // The loss is carried: the seller is short by the debit, which is the whole point of
    // the marker gate. Before the guard this read 72_000 again, because the credit undid
    // the debit inside the same call.
    expect(balance().availableMinor).toBe(0);
    expect(balance().chargedBackMinor).toBe(72_000);
    // And the earning row is still there, at its full amount: the debit took the money,
    // the credit was not removed. Both states leave available at 0, so the balance alone
    // cannot tell them apart and only one of them is the design.
    const earnings = mockDb.ledger.filter((row) => row.entryType === "sale_earning");
    expect(earnings).toHaveLength(1);
    expect(earnings[0].amountMinor).toBe(72_000);
    expect(earnings[0].idempotencyKey).toBe("order:order_1:earning");
  });

  it("writes nothing on a second sync, so the state is stable rather than a race", async () => {
    setOrder({ total: 800, platformFeeMinor: 8000 });
    await syncSellerLedgerForOrder(ORDER_ID);
    reservedWithLoss();
    await syncSellerLedgerForOrder(ORDER_ID);

    const again = await syncSellerLedgerForOrder(ORDER_ID);

    expect(again.written).toEqual([]);
    expect(mockDb.ledger.filter((row) => row.entryType === "chargeback_loss")).toHaveLength(1);
    expect(mockDb.ledger.filter((row) => row.entryType === "chargeback_won")).toHaveLength(0);
    expect(balance().availableMinor).toBe(0);
  });
});

describe("which arm the ledger write took", () => {
  // The writer inserts with `findAndModify` on the idempotency key and reads
  // `lastErrorObject.updatedExisting` to tell "this call wrote the row" from "the row was already
  // there". That answer is load-bearing: the reversal loop breaks on "written", and the chargeback
  // claim keeps or releases its hold on it. So both arms are driven here, and the reply that carries
  // no row at all - the thing a raw command can answer and a typed model call cannot - is driven too.

  it("answers written for the arm that inserted the row, and asks about the key", async () => {
    setOrder();
    const prisma = require("@packages/libs/prisma").default;
    const before = prisma.$runCommandRaw.mock.calls.length;

    const result = await syncSellerLedgerForOrder(ORDER_ID);

    expect(result.written).toEqual(["order:order_1:earning"]);
    const asked = prisma.$runCommandRaw.mock.calls
      .slice(before)
      .map(([command]: any[]) => command)
      .filter((command: any) => command?.findAndModify === "ledger_entries");
    expect(asked).toHaveLength(1);
    // The query, not only the payload: a writer that asked about something else would be caught
    // here rather than answered by a double that forwards whatever it was given.
    expect(asked[0].query).toEqual({ idempotencyKey: "order:order_1:earning" });
    expect(asked[0].upsert).toBe(true);
    expect(asked[0].update.$setOnInsert.idempotencyKey).toBe("order:order_1:earning");
  });

  it("answers already for the arm that matched a row another writer stored", async () => {
    setOrder();
    // The row is there before this run, and the command says so the way the server would.
    mockDb.ledger.push({
      id: "le_existing",
      orderId: ORDER_ID,
      account: "seller",
      entryType: "sale_earning",
      direction: "credit",
      amountMinor: 45_000,
      availableAt: new Date("2026-11-01T00:00:00Z"),
      idempotencyKey: "order:order_1:earning",
    });

    const result = await syncSellerLedgerForOrder(ORDER_ID);

    // Nothing was written by this run, and the ledger still holds the one row.
    expect(result.written).toEqual([]);
    expect(mockDb.ledger.filter((row: any) => row.idempotencyKey === "order:order_1:earning")).toHaveLength(1);
  });

  it("refuses a reply that carries no row, rather than reading it as a write", async () => {
    setOrder();
    const prisma = require("@packages/libs/prisma").default;
    // A raw command can answer without a document, and a writer that read `updatedExisting` off
    // that reply would call it a fresh write. The reply check is what makes the type loss
    // acceptable, so it is driven rather than assumed.
    prisma.$runCommandRaw.mockImplementationOnce(async () => ({ ok: 1 }));

    await expect(syncSellerLedgerForOrder(ORDER_ID)).rejects.toThrow(/answered without a row/);
    expect(mockDb.ledger).toHaveLength(0);
  });
});
