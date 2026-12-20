// Row 693, the release half: the release is taken by the decision that closes the
// case, inside the transaction that closes it. A helper nothing calls is a guard
// that never runs, so this pins the wiring; what the release itself does is in
// case-release-once.spec.ts.
import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

jest.mock("@packages/libs/prisma", () => {
  const tx = {
    order_cases: { update: jest.fn(), updateMany: jest.fn() },
    orders: { update: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
    case_events: { create: jest.fn() },
    ledger_entries: { create: jest.fn() },
  };
  const prisma: any = {
    order_cases: { findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn() },
    // The decision touches the order row inside its transaction, so a cancel and a decision
    // conflict; that write is on the `__tx` client, like the release the assertions below
    // follow. `updateMany` is here for the paths that touch the row outside a transaction.
    orders: { findUnique: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    order_items: { findMany: jest.fn() },
    case_events: { create: jest.fn(), findMany: jest.fn() },
    notifications: { create: jest.fn() },
    shops: { findUnique: jest.fn() },
    users: { findUnique: jest.fn() },
    ledger_entries: { findFirst: jest.fn() },
    $transaction: jest.fn(async (fn: any) => fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle(tx))),
  };
  prisma.__tx = tx;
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

// The release is the thing under test, so it is replaced with a spy that reports
// a release; the point here is that the decision asks for it, with the
// transaction it is closing the case in.
jest.mock("../../apps/order-service/src/utils/case-release", () => ({
  releaseOrderMoneyIfLastCaseClosed: jest.fn(async () => ({ released: true, amountMinor: 90_00, reason: "released" })),
  // The second layer: after the decision commits, the release is asked for again in a
  // transaction of its own, because the one above cannot see a close another
  // transaction made at the same moment.
  releaseOrderMoneyAfterCommit: jest.fn(async () => ({ released: false, amountMinor: 0, reason: "already_released" })),
}));

const prisma = require("@packages/libs/prisma").default;
const { decideCase } = require("../../apps/order-service/src/utils/case-decision");
const { releaseOrderMoneyAfterCommit, releaseOrderMoneyIfLastCaseClosed } = require("../../apps/order-service/src/utils/case-release");

beforeEach(() => {
  jest.clearAllMocks();
  prisma.$transaction.mockImplementation(async (fn: any) => fn(asTransactionHandle(prisma.__tx)));
  prisma.order_cases.findUnique.mockResolvedValue({
    id: "case-1",
    orderId: "order-1",
    userId: "buyer-1",
    status: "open",
    decidedAt: null,
    decisionAmountMinor: null,
    refundStatus: null,
    autoDecidedAt: null,
  });
  prisma.orders.findUnique.mockResolvedValue({ id: "order-1", total: 100, paymentMethod: "card", paymentIntentId: null });
  prisma.order_items.findMany.mockResolvedValue([{ id: "line-1", productId: "product-1", quantity: 1, price: 100 }]);
  prisma.order_cases.findMany.mockResolvedValue([{ id: "case-1" }]);
  prisma.case_events.findMany.mockResolvedValue([]);
  prisma.ledger_entries.findFirst.mockResolvedValue(null);
  prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: null });
  prisma.__tx.orders.updateMany.mockResolvedValue({ count: 1 });
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 1 });
  const redis = require("@packages/libs/redis").default;
  redis.set.mockResolvedValue("OK");
  redis.del.mockResolvedValue(1);
  redis.eval.mockResolvedValue(1);
});

describe("a decision that closes a case", () => {
  it("asks for the order's release inside the transaction that closed it", async () => {
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "no_refund" });

    expect(result.ok).toBe(true);
    expect(releaseOrderMoneyIfLastCaseClosed).toHaveBeenCalledTimes(1);
    const call = releaseOrderMoneyIfLastCaseClosed.mock.calls[0][0];
    expect(call.orderId).toBe("order-1");
    expect(call.caseId).toBe("case-1");
    // The same transaction, not a fresh one: the count and the write have to see
    // the rows the case write left, and the release has to roll back with it.
    expect(call.tx).toBe(prisma.__tx);

    // The second layer: the same order is asked about again once the decision has
    // committed, in a transaction of its own, because the attempt above cannot see a
    // close another transaction made at the same moment.
    expect(releaseOrderMoneyAfterCommit).toHaveBeenCalledTimes(1);
    const after = releaseOrderMoneyAfterCommit.mock.calls[0][0];
    expect(after.orderId).toBe("order-1");
    expect(after.caseId).toBe("case-1");
    // No tx passed: the whole point of the second attempt is that it runs after the
    // commit, so it opens its own transaction rather than borrowing this one.
    expect(after.tx).toBeUndefined();
  });
});

it("touches the order row after the decision, so a cancel cannot commit from the same snapshot", async () => {
  // The conflict this cut depends on: the decision's guarded release can legitimately match
  // nothing, so the row it collides with a cancellation on is the one this write always makes.
  await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "no_refund" });
  // The touch is the write whose data is only updatedAt, by the order's id. Matching on the
  // where alone was not proof: the guarded release in this same transaction also carries a
  // where of { id: "order-1" } once its mark matches, so the assertion passed for the release
  // and stayed green with the touch deleted - a case named for a property that survived the
  // property being removed.
  const touched = (prisma as any).__tx.orders.updateMany.mock.calls
    .map((call: any[]) => call[0])
    .filter((args: any) => JSON.stringify(args?.where) === JSON.stringify({ id: "order-1" }))
    .filter((args: any) => JSON.stringify(Object.keys(args?.data ?? {})) === JSON.stringify(["updatedAt"]));
  expect(touched).toHaveLength(1);
});
