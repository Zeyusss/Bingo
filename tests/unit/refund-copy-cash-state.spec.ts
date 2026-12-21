// Row 606. Two pins, and neither claims a live bug:
//
// 1. The reconcile job's `notifyBuyer` called the copy module without a method,
//    so every refund message it sent answered "card". The product does not create
//    the state this test drives today - a cash order carrying refundStatus
//    "pending" - because the cancellation writes "manual" for collected cash and
//    the sweep only selects "pending". The state is not produced, the call site
//    still omits the fact the module needs, and a future change that makes a cash
//    order pending would tell the buyer their refund is settling with a payment
//    provider and can appear on a statement. This test fails the day that
//    sentence would ship.
//
// 2. The delivery-dispute builder's `pending` call at orders.ts:3129 omits the
//    method too. That path cannot be reached with cash at all: `refundUnknown` is
//    assigned only inside the `!isCashOnDeliveryOrder(...)` block at :3016. So it
//    is pinned at the source, which is weaker than a behavioural test and is
//    labelled as what it is rather than standing in for one that could exist.

jest.mock("stripe", () => {
  const refunds = { list: jest.fn(), create: jest.fn() };
  const paymentIntents = { retrieve: jest.fn() };
  const Ctor: any = jest.fn(() => ({ refunds, paymentIntents }));
  Ctor.__m = { refunds, paymentIntents };
  return { __esModule: true, default: Ctor };
});

jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(), updateMany: jest.fn() },
    users: { findFirst: jest.fn() },
    notifications: { create: jest.fn(), findFirst: jest.fn() },
  },
}));

jest.mock("@packages/libs/cron-lock", () => ({
  acquireCronLock: jest.fn().mockResolvedValue(true),
}));

jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));

jest.mock("@packages/utils/unsubscribe-token", () => ({
  unsubscribeUrlFor: jest.fn().mockReturnValue("https://example.test/u"),
}));

jest.mock("@packages/libs/ratings/standing-reviews", () => ({
  refreshRatingsForOrder: jest.fn(),
}));

jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

jest.mock("@packages/libs/stripe/client", () => ({ stripeClientOptions: () => ({}) }));

jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { paymentIntents: { retrieve: jest.fn(), cancel: jest.fn() } },
}));

jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({
  releaseReservation: jest.fn(),
  RESERVATION_MS: 15 * 60 * 1000,
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  refundAlreadyIssued,
  // The sweep asks for the provider's state and the ids it was decided from, which is
  // refundAtProvider's shape; it is used as the dependency under its own name below.
  refundAtProvider,
  processRefund,
} from "../../apps/order-service/src/utils/processRefund";
import { settlePendingRefund } from "../../apps/order-service/src/jobs/order-lifecycle.job";
import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

// The sweep's refund writes now append their order event in the same transaction as the column
// write, so a double for `deps.prisma` has to be able to open one: `recordOrderEventIn` refuses a
// handle that is neither the client nor an interactive transaction, because a two-commit write is
// the defect the append exists to remove. This wraps a partial double in that shape and adds the
// two delegates the append itself uses, so each case below still asserts only what it is about.
const txClient = (client: any) => ({
  ...client,
  $transaction: (fn: any) =>
    fn(
      asTransactionHandle({
        ...client,
        // The append keys its event on the row's version, so the writer reads the row inside this
        // transaction; a double that cannot answer that read is a fixture gap, not a missing case.
        orders: {
          // A row with no version yet: the writer's own first append takes it to 1, which is the
          // number the version write below answers with. A fixture that answers 1 to the read and 1
          // to the write makes the writer refuse a reply that is below what it computed, which is a
          // property of the fixture rather than of the path.
          findUnique: jest.fn(async () => ({ stateVersion: 0 })),
          updateMany: jest.fn(async () => ({ count: 1 })),
          ...(client.orders || {}),
        },
        order_events: {
          findMany: jest.fn(async () => []),
          findUnique: jest.fn(async () => null),
          create: jest.fn(async (args: any) => args?.data ?? {}),
        },
        $runCommandRaw: jest.fn(async () => ({ value: { stateVersion: 1 } })),
      }),
    ),
});


process.env.STRIPE_SECRET_KEY = "sk_test_refund_copy_cash";

const order = {
  id: "order-1",
  userId: "buyer-1",
  // Cash collected at the door, so the refund is a hand payout.
  paymentMethod: "Cash on Delivery",
  paymentIntentId: null,
  total: 500,
  // Old enough to be past the first retry backoff, so the sweep acts now.
  updatedAt: new Date(Date.now() - 20 * 60 * 1000),
  refundAttempts: null,
  refundLastAttemptAt: null,
  refundedMinor: null,
  refundOwedMinor: 500_00,
};

const makeDeps = () => {
  const prisma = txClient({
    orders: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }) },
    notifications: { create: jest.fn().mockResolvedValue({}) },
  });
  return {
    prisma,
    // The real ones. For a cash order they answer without reaching the provider,
    // which is the answer the sweep actually gets for one.
    refundAlreadyIssued,
    // The real one: for a cash order it answers without reaching the provider, which is the
    // answer the sweep actually gets for one.
    refundStateAtProvider: refundAtProvider,
    processRefund,
    logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn() },
  };
};

// The buyer's notice only: the admin's line quotes the provider's own answer and
// is not the copy this row is about.
const buyerNotices = (deps: any) =>
  deps.prisma.notifications.create.mock.calls
    .map((call: any[]) => call[0].data)
    .filter((data: any) => data.receiverId === order.userId);

describe("a cash refund the reconcile job has to hand to a person", () => {
  it("never tells the buyer to watch a statement for money that is handed over in cash", async () => {
    const deps = makeDeps();

    const result = await settlePendingRefund(order, deps);

    expect(result.state).toBe("manual");
    const [notice] = buyerNotices(deps);
    expect(notice).toBeDefined();
    // the positive clause first, so a message that says nothing at all cannot pass
    expect(notice.message).toContain("arrange the refund with you");
    expect(notice.message).not.toMatch(/statement/i);
    expect(notice.message).not.toMatch(/payment provider/i);
    expect(notice.title).toBe("We still owe you this refund");
  });
});

describe("the dispute builder's pending call", () => {
  it("passes the order's method, which the module needs and this path cannot reach with cash", () => {
    // A source assertion on purpose: `refundUnknown` is only assigned inside the
    // `!isCashOnDeliveryOrder(...)` block, so no fixture can drive a cash order
    // here. What this catches is the call site going back to the default.
    const source = readFileSync(
      join(__dirname, "../../apps/order-service/src/controllers/order/orders.ts"),
      "utf8",
    );
    // The two arguments the module needs, in one call, in either order of the object's keys:
    // pinning the whole call text made an unrelated field added to it fail a test about `method`.
    const pendingCall = /buyerRefundCopy\.pending\(\{([^}]*)\}\)\.message/.exec(source)?.[1] ?? "";
    expect(pendingCall).toContain("orderId: order.id");
    expect(pendingCall).toContain("method: refundMethodFor(order)");
  });
});
