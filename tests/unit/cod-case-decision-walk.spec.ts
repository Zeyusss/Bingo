// What the decision does with a cash order, with the real provider layer in it.
//
// Row 1460's third question was "if a cash case opens, what does the decision
// do". case-decision.spec.ts answers the cash shape, but it answers it with
// resolveProvider mocked - which is right for that file, and which means the one
// thing a cash order depends on (that the label checkout writes resolves to the
// provider that says "paid by hand") is the one thing it does not exercise.
//
// So this file mocks everything except payment-provider: the label goes through
// the real isCashOnDelivery test to the real codProvider, and the decision's own
// mapping turns that answer into manual_pending. If the label and the provider
// ever drift, this file goes red where case-decision.spec.ts stays green, which
// is the whole reason to write it twice.
import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

const { resetRawCommandDoubles } = require("../helpers/raw-command");

jest.mock("@packages/libs/prisma", () => {
  const tx = {
    order_cases: { update: jest.fn(), updateMany: jest.fn(), count: jest.fn(async () => 0), aggregateRaw: jest.fn() },
    orders: { update: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
    case_events: { create: jest.fn() },
    // The decision appends `refund_committed` in this transaction. The reads are answered as a
    // fresh log - nothing recorded, nothing to fold - because this file is about the label the
    // provider's answer turns into, not about the log; what it must not do is throw.
    order_events: { findUnique: jest.fn(async () => null), create: jest.fn(), findMany: jest.fn(async () => []) },
    ledger_entries: { create: jest.fn(), findMany: jest.fn(async () => []), findFirst: jest.fn() },
    ledger_refusals: { create: jest.fn() },
    wallet_locks: { upsert: jest.fn(async () => ({ serial: 1 })) },
    shops: { findUnique: jest.fn(async () => null) },
  };
  // The version the writer moves, answered as a number that actually moves rather than a
  // constant: a canned answer is the shape this file has no way to notice is wrong.
  let stateVersion = 0;

  const prisma: any = {
    order_cases: { findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn(), aggregateRaw: jest.fn() },
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    // The decision reads lines through the both-types raw path now.
    order_items: { findMany: jest.fn(), aggregateRaw: jest.fn(async () => []) },
    case_events: { create: jest.fn(), findMany: jest.fn() },
    notifications: { create: jest.fn() },
    shops: { findUnique: jest.fn() },
    ledger_entries: { create: jest.fn(), findFirst: jest.fn() },
    $transaction: jest.fn(async (fn: any) => fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle(tx))),
  };
  // The counter lives as long as this file's mocked client, so a suite that resets it per case gets
  // the answer each case's own row implies rather than a number left by the case before it: the rows
  // here carry no stateVersion, so every case's write lands on 1.
  (tx as any).__resetVersion = () => {
    stateVersion = 0;
  };
  (tx as any).$runCommandRaw = jest.fn(async (command: any) => {
    if (command?.findAndModify === "orders") return { value: { stateVersion: ++stateVersion }, ok: 1 };
    if (command?.updates) return { n: 1, nModified: 1, ok: 1 };
    return { cursor: { firstBatch: [] }, ok: 1 };
  });
  prisma.__tx = tx;
  return { __esModule: true, default: prisma };
});

jest.mock("@packages/libs/notify/admins", () => ({
  __esModule: true,
  adminRecipient: jest.fn(async () => ({ id: "admin-1" })),
  adminRecipientId: jest.fn(async () => "admin-1"),
}));

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { set: jest.fn(), del: jest.fn(), eval: jest.fn() },
}));

jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/seller-ledger-write");
  return {
    ...actual,
    syncSellerLedgerInTransaction: jest.fn(actual.syncSellerLedgerInTransaction),
    syncSellerLedgerQuietly: jest.fn(actual.syncSellerLedgerQuietly),
  };
});

jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  __esModule: true,
  completeOrders: jest.fn(),
}));

jest.mock("../../apps/order-service/src/utils/payment-capture", () => ({
  captureStateAtProvider: jest.fn(async () => "captured"),
}));

const prisma = require("@packages/libs/prisma").default;
const { caseRowsAggregateRaw, orderItemRowsAggregateRaw } = require("./helpers/order-case-rows-double");
const redis = require("@packages/libs/redis").default;
const { resolveProvider } = require("../../apps/order-service/src/utils/payment-provider");
const { decideCase } = require("../../apps/order-service/src/utils/case-decision");

// The case a cash order reaches after the walk in cod-case-walk.spec.ts: open,
// awaiting the seller, nothing decided, nothing refunded.
const openCase = {
  id: "case-1",
  orderId: "order-1",
  userId: "buyer-1",
  status: "awaiting_seller",
  decidedAt: null,
  decisionAmountMinor: null,
  refundStatus: null,
  autoDecidedAt: null,
};

// What checkout writes for a cash order: the label, no intent, no provider ever
// asked for money. Nothing here is a stub of the decision; it is the row the
// decision will read.
const cashOrderRow = {
  id: "order-1",
  userId: "buyer-1",
  total: 80,
  status: "Pending",
  paymentMethod: "Cash on Delivery",
  paymentIntentId: null,
  refundedMinor: null,
};

beforeEach(() => {
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
  prisma.__tx.__resetVersion();
  jest.clearAllMocks();
  // The release reads the order's holding cases through the both-types reader: no other case
  // on any order unless a case says otherwise.
  prisma.__tx.order_cases.aggregateRaw.mockImplementation(caseRowsAggregateRaw([]));
  prisma.$transaction.mockImplementation(async (fn: any) => fn(asTransactionHandle(prisma.__tx)));
  prisma.order_cases.findUnique.mockResolvedValue({ ...openCase });
  prisma.orders.findUnique.mockResolvedValue({ ...cashOrderRow });
  prisma.order_items.aggregateRaw.mockImplementation(
    orderItemRowsAggregateRaw({
      orderId: "order-1",
      rows: [{ id: "line-1", productId: "product-1", quantity: 1, price: 80 }],
    }),
  );
  prisma.order_cases.findMany.mockResolvedValue([{ id: "case-1" }]);
  prisma.order_cases.aggregateRaw.mockImplementation(
    caseRowsAggregateRaw([{ id: "case-1", orderId: "order-1" }]),
  );
  prisma.case_events.findMany.mockResolvedValue([]);
  prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: null });
  prisma.__tx.orders.updateMany.mockResolvedValue({ count: 1 });
  prisma.orders.updateMany.mockResolvedValue({ count: 0 });
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 1 });
  prisma.ledger_entries.findFirst.mockResolvedValue(null);
  prisma.__tx.ledger_entries.findFirst.mockResolvedValue(null);
  redis.set.mockResolvedValue("OK");
  redis.del.mockResolvedValue(1);
  redis.eval.mockResolvedValue(1);
});

describe("the cash label the checkout writes, through the real provider layer", () => {
  it("resolves to the provider that pays by hand, and that provider never claims to have refunded", async () => {
    const lookup = resolveProvider(cashOrderRow.paymentMethod);
    expect(lookup.ok).toBe(true);
    if (!lookup.ok) return;
    expect(lookup.provider.name).toBe("cod");

    const result = await lookup.provider.refund({
      order: { id: "order-1", paymentMethod: cashOrderRow.paymentMethod, paymentIntentId: null, total: 80 },
      idempotencyKey: "case-refund-case-1",
    });
    expect(result).toMatchObject({ refunded: false, pending: false, manual: true });
    // The sentence the admins read on the queue row. It says what the money is,
    // and it does not say the buyer has been paid.
    expect(result.message).toMatch(/paid out by hand/);
  });

  it("decides a cash case as manual_pending, with the provider chosen from the order's own label", async () => {
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: true, refundStatus: "manual_pending" });
    // The decision reached the cash provider and not the card one: a card pick
    // would have gone to processRefund with no intent to refund, which fails the
    // decision rather than passing it.
    expect(prisma.__tx.order_cases.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "case-1" }),
      data: expect.objectContaining({ refundStatus: "manual_pending" }),
    });
    // Nothing moved at a provider, so the ledger gets no row: the obligation is
    // recorded, the money is not.
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("records the obligation on the order, so the hand payout has an amount to be settled against", async () => {
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    const writes = prisma.__tx.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .filter((args: any) => args?.data && Object.prototype.hasOwnProperty.call(args.data, "refundOwedMinor"));
    expect(writes).toHaveLength(1);
    expect(writes[0].data).toMatchObject({
      refundStatus: "manual_pending",
      refundOwedMinor: result.amountMinor,
    });
  });
});
