// Row 804, the decision path: a refunding decision records which lines it gave
// back and the money each one took, and refuses to record a refund that cannot be
// tied to the lines it names.
//
// The read that spends these allocations is proved in case-refunded-line-caps; this
// file is about what the decision writes, because a card is only as right as the
// record underneath it.
import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

const { resetRawCommandDoubles } = require("../helpers/raw-command");

jest.mock("@packages/libs/prisma", () => {
  const orderEventRows: any[] = [];
  const tx = {
    // Declared, not defaulted: the drift reads and writes are on the payment, and a double without
    // the member is a TypeError rather than a silent empty answer.
    payment_drifts: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []), upsert: jest.fn(async () => ({})), updateMany: jest.fn(async () => ({ count: 1 })) },
    // Row 693's release reads the order's remaining open cases inside the same
    // transaction. Zero here means this was the last one; the release then finds
    // no recorded fee on the doubles below and writes nothing, which keeps these
    // cases about the decision. The release itself is proved in
    // case-release-once.spec.ts and case-release-wiring.spec.ts.
    // The release reads the order's remaining holding cases through the both-types reader, so
    // this double answers that pipeline rather than a count: an empty store is the fixture the
    // old `count: () => 0` was, and the reader is what runs.
    order_cases: { update: jest.fn(), updateMany: jest.fn(), count: jest.fn(async () => 0), aggregateRaw: jest.fn() },
    orders: { update: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
    case_events: { create: jest.fn() },
    // The order's log. The decision appends its refund event in this transaction, so the
    // fake answers the writer's two reads honestly: a row is claimable once, and findUnique
    // answers only after a create has stored it.
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
    order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(async (args: any) =>
        orderEventRows.some((row) => row?.idempotencyKey === args?.where?.idempotencyKey) ? { seq: 1 } : null,
      ),
      create: jest.fn(async (args: any) => {
        orderEventRows.push(args?.data ?? {});
        return args?.data ?? {};
      }),
    },
    ledger_entries: { create: jest.fn() },
  };
  const prisma: any = {
    // Declared, not defaulted: the drift reads and writes are on the payment, and a double without
    // the member is a TypeError rather than a silent empty answer.
    payment_drifts: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []), upsert: jest.fn(async () => ({})), updateMany: jest.fn(async () => ({ count: 1 })) },
    order_cases: { findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn(), aggregateRaw: jest.fn() },
    // The decision touches the order row after its transaction, so a cancel and a decision
    // conflict; the assertions here are about the release inside the transaction, which is
    // the `__tx` client.
    orders: { findUnique: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) }, // decision-touch
    // The decision reads lines through the both-types raw path now; see the helper for what
    // this double refuses.
    order_items: { findMany: jest.fn(), aggregateRaw: jest.fn(async () => []) },
    case_events: { create: jest.fn(), findMany: jest.fn() },
    notifications: { create: jest.fn() },
    shops: { findUnique: jest.fn() },
    users: { findUnique: jest.fn() },
    ledger_entries: { findFirst: jest.fn() },
    $transaction: jest.fn(async (fn: any) => fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle(tx))),
  };
  prisma.__tx = tx;
  prisma.__orderEventRows = orderEventRows;
  return { __esModule: true, default: prisma };
});

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { set: jest.fn(), del: jest.fn(), eval: jest.fn() },
}));

jest.mock("../../apps/order-service/src/utils/payment-provider", () => {
  // Only the provider lookup is faked. Every other member is the shipped one, so a test cannot
  // pass against a rule the tree no longer has - which is what a hand-written factory did here
  // until a production import (handPayableWithoutRead) landed on a hole in it.
  const actual = jest.requireActual("../../apps/order-service/src/utils/payment-provider");
  return { ...actual, resolveProvider: jest.fn() };
});

jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  __esModule: true,
  completeOrders: jest.fn(),
}));

const prisma = require("@packages/libs/prisma").default;
const redis = require("@packages/libs/redis").default;
const { resolveProvider } = require("../../apps/order-service/src/utils/payment-provider");
const { decideCase } = require("../../apps/order-service/src/utils/case-decision");
const { caseRowsAggregateRaw, orderItemRowsAggregateRaw } = require("./helpers/order-case-rows-double");

const openCase = {
  id: "case-1",
  orderId: "order-1",
  userId: "buyer-1",
  shopId: "shop-1",
  status: "open",
  decidedAt: null,
  decisionAmountMinor: null,
  decisionLines: null,
  refundStatus: null,
  autoDecidedAt: null,
  reopenedAt: null,
};

// Two products at 500 each, so the order is worth 1,000 before any coupon.
const lineA = { id: "line-a", productId: "product-a", quantity: 1, price: 500 };
const lineB = { id: "line-b", productId: "product-b", quantity: 1, price: 500 };
const order = {
  id: "order-1",
  total: 1_000,
  paymentMethod: "Credit Card",
  paymentIntentId: "pi_1",
  refundStatus: null,
  refundedMinor: null,
};

const decidedData = () => {
  const call = [...prisma.__tx.order_cases.updateMany.mock.calls]
    .map(([arg]: any[]) => arg)
    .find((arg: any) => arg?.data?.status === "decided");
  return call?.data ?? null;
};
const decisionEvent = () => {
  const call = [...prisma.__tx.case_events.create.mock.calls]
    .map(([arg]: any[]) => arg?.data)
    .find((data: any) => data?.kind === "decision" || data?.kind === "auto_decision");
  return call ?? null;
};

beforeEach(() => {
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
  jest.clearAllMocks();
  prisma.$transaction.mockImplementation(async (fn: any) => fn(asTransactionHandle(prisma.__tx)));
  prisma.order_cases.findUnique.mockResolvedValue({ ...openCase });
  prisma.order_cases.findMany.mockResolvedValue([{ id: "case-1" }]);
  // The decision cap reads the order's cases on the raw path now; the same case, so its
  // earlier decision is subtracted from the cap exactly as it was before.
  prisma.order_cases.aggregateRaw.mockImplementation(
    caseRowsAggregateRaw([{ id: "case-1", orderId: "order-1" }]),
  );
  prisma.orders.findUnique.mockResolvedValue({ ...order });
  prisma.order_items.aggregateRaw.mockImplementation(
    orderItemRowsAggregateRaw({ orderId: "order-1", rows: [lineA, lineB] }),
  );
  prisma.case_events.findMany.mockResolvedValue([]);
  prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: null });
  (prisma as any).__orderEventRows.length = 0;
  prisma.__tx.order_events.create.mockClear();
  prisma.__tx.orders.updateMany.mockResolvedValue({ count: 1 });
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 1 });
  prisma.__tx.order_cases.aggregateRaw.mockImplementation(caseRowsAggregateRaw([]));
  prisma.ledger_entries.findFirst.mockResolvedValue(null);
  prisma.shops.findUnique.mockResolvedValue({ sellerId: "seller-1" });
  redis.set.mockResolvedValue("OK");
  redis.del.mockResolvedValue(1);
  redis.eval.mockResolvedValue(1);
  resolveProvider.mockReturnValue({
    ok: true,
    provider: {
      name: "stripe",
      refund: async () => ({ provider: "stripe", refunded: true, pending: false, message: "refunded" }),
    },
  });
});

describe("what a decision records about the lines it refunded", () => {
  it("writes the money each line took, on the case and on its event", async () => {
    const result = await decideCase({
      caseId: "case-1",
      actorId: "admin-1",
      outcome: "partial_refund",
      amountMinor: 500_00,
      lineIds: ["line-a"],
    });

    expect(result).toMatchObject({ ok: true, amountMinor: 500_00 });
    expect(decidedData().decisionLines).toEqual([
      { lineId: "line-a", productId: "product-a", amountMinor: 500_00 },
    ]);
    // The event is the per-decision history: a reopened case overwrites the case
    // row, and this is what a later read and a wallet ledger read instead.
    expect(decisionEvent()).toMatchObject({
      amountMinor: 500_00,
      actorType: "admin",
      actorId: "admin-1",
      metadata: { lines: [{ lineId: "line-a", productId: "product-a", amountMinor: 500_00 }] },
    });
  });

  it("splits a refund across the lines it names, in whole piasters", async () => {
    // 600 back over two 500 lines: 300 each, and the two parts add up to the
    // amount the buyer was refunded.
    const result = await decideCase({
      caseId: "case-1",
      actorId: "admin-1",
      outcome: "partial_refund",
      amountMinor: 600_00,
      lineIds: ["line-a", "line-b"],
    });

    expect(result).toMatchObject({ ok: true });
    const allocations = decidedData().decisionLines;
    expect(allocations.map((row: any) => row.amountMinor)).toEqual([300_00, 300_00]);
    expect(allocations.map((row: any) => row.productId)).toEqual(["product-a", "product-b"]);
  });

  it("names every line for a full refund, so no product keeps revenue for a line that came back", async () => {
    const result = await decideCase({
      caseId: "case-1",
      actorId: "admin-1",
      outcome: "full_refund",
    });

    expect(result).toMatchObject({ ok: true, amountMinor: 1_000_00 });
    expect(decidedData().decisionLines).toEqual([
      { lineId: "line-a", productId: "product-a", amountMinor: 500_00 },
      { lineId: "line-b", productId: "product-b", amountMinor: 500_00 },
    ]);
  });

  it("refunds a coupon order in full instead of refusing it a piaster short", async () => {
    // Three lines worth 100.00 on an order worth 80.00 after a coupon. The line
    // shares of 80.00 round to 26.66, 26.66 and 26.67, and a cap built from those
    // rounded shares read 79.99 - so a full refund was refused as above what the
    // lines held. The shares come from the splitter now and add up to the total.
    prisma.orders.findUnique.mockResolvedValue({ ...order, total: 80 });
    prisma.order_items.aggregateRaw.mockImplementation(
      orderItemRowsAggregateRaw({
        orderId: "order-1",
        rows: [
          { id: "line-a", productId: "product-a", quantity: 1, price: 33.33 },
          { id: "line-b", productId: "product-b", quantity: 1, price: 33.33 },
          { id: "line-c", productId: "product-c", quantity: 1, price: 33.34 },
        ],
      }),
    );

    const result = await decideCase({
      caseId: "case-1",
      actorId: "admin-1",
      outcome: "full_refund",
    });

    expect(result).toMatchObject({ ok: true, amountMinor: 80_00 });
    const allocations = decidedData().decisionLines;
    expect(allocations.map((row: any) => row.amountMinor)).toEqual([26_67, 26_66, 26_67]);
    expect(
      allocations.reduce((sum: number, row: any) => sum + row.amountMinor, 0),
    ).toBe(80_00);
  });

  it("records no lines when the decision moves no money", async () => {
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "no_refund" });

    expect(result).toMatchObject({ ok: true, amountMinor: 0 });
    expect(decidedData().decisionLines).toBeNull();
    // The event records the round it was written under even when it moves no money, so the assertion
    // is about the allocation rather than about the object being absent.
    expect(decisionEvent().metadata?.lines).toBeUndefined();
  });
});

describe("what a decision refuses before it reaches the provider", () => {
  it("refuses a partial refund that names no line", async () => {
    const result = await decideCase({
      caseId: "case-1",
      actorId: "admin-1",
      outcome: "partial_refund",
      amountMinor: 500_00,
    });

    expect(result).toMatchObject({ ok: false, code: 400, reason: "lines_required" });
    expect(result.message).toContain("name the order lines");
    // Nothing moved: the provider was never asked, and no case row was written.
    expect(resolveProvider).not.toHaveBeenCalled();
    expect(decidedData()).toBeNull();
  });

  it("refuses more than the buyer paid for the named lines, and says the number", async () => {
    // A 100 coupon: the order is worth 900, so line A was paid at 450 and a refund
    // of 500 for it is more money than the buyer handed over.
    prisma.orders.findUnique.mockResolvedValue({ ...order, total: 900 });

    const result = await decideCase({
      caseId: "case-1",
      actorId: "admin-1",
      outcome: "partial_refund",
      amountMinor: 500_00,
      lineIds: ["line-a"],
    });

    expect(result).toMatchObject({ ok: false, code: 400, reason: "amount_above_lines" });
    expect(result.message).toContain("450.00");
    expect(resolveProvider).not.toHaveBeenCalled();
  });

  it("caps the second decision at what a case with a string orderId already took", async () => {
    // The order holds two cases, and the earlier decision sits on the one whose orderId is a
    // plain string - the shape the typed filter cannot see. The cap is built from the ids the
    // case read returns, so a read that missed this row would also miss its decision event,
    // read no allocation at all, and let the second decision give the same 500 back again.
    prisma.order_cases.aggregateRaw.mockImplementation(
      caseRowsAggregateRaw([
        { id: "case-str", orderId: "order-1" },
        { id: "case-1", orderId: "order-1" },
      ]),
    );
    const decisions = [
      {
        caseId: "case-str",
        kind: "decision",
        at: new Date("2026-12-01T09:00:00Z"),
        metadata: { lines: [{ lineId: "line-a", productId: "product-a", amountMinor: 500_00 }] },
      },
    ];
    // The event read is keyed by the ids the case read returned: that key is the link between
    // the two reads, and a double that answered every event would hide a missing case.
    prisma.case_events.findMany.mockImplementation(async (args: any) => {
      const asked: string[] = args?.where?.caseId?.in ?? [];
      return decisions.filter((row) => asked.includes(row.caseId));
    });
    prisma.orders.findUnique.mockResolvedValue({ ...order, refundedMinor: 500_00, refundStatus: "refunded" });

    const result = await decideCase({
      caseId: "case-1",
      actorId: "admin-1",
      outcome: "partial_refund",
      amountMinor: 100_00,
      lineIds: ["line-a"],
    });

    expect(result).toMatchObject({ ok: false, code: 400, reason: "amount_above_lines" });
    expect(result.message).toContain("nothing left");
    expect(resolveProvider).not.toHaveBeenCalled();
  });

  it("caps a second decision at what the first one left on the line", async () => {
    // A reopened case decides again about the same order. The first decision's
    // allocation is read from its event, so the second cannot give back the same
    // money twice.
    prisma.case_events.findMany.mockResolvedValue([
      { metadata: { lines: [{ lineId: "line-a", productId: "product-a", amountMinor: 500_00 }] } },
    ]);
    prisma.orders.findUnique.mockResolvedValue({ ...order, refundedMinor: 500_00, refundStatus: "refunded" });

    const result = await decideCase({
      caseId: "case-1",
      actorId: "admin-1",
      outcome: "partial_refund",
      amountMinor: 100_00,
      lineIds: ["line-a"],
    });

    expect(result).toMatchObject({ ok: false, code: 400, reason: "amount_above_lines" });
    expect(result.message).toContain("nothing left");
    expect(resolveProvider).not.toHaveBeenCalled();
  });
});
