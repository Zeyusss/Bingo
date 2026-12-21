// The two pending-refund arms that hand an order to a person raise the committed figure, and the
// order's log has to say so in the same commit. Measured before the fix: the day-old hand-off wrote
// `refundedMinor` to the order's total and appended nothing, and the nothing-to-refund cash arm did
// the same - so the log showed no reason for a commitment the row carried, and a person reading it
// saw money committed with no event behind it.
//
// A per-function count of appends called these covered. The append has to be on the same branch as
// the write, which is why each case below also asserts the arm that writes no figure appends
// nothing: an append moved off the figure arm passes a "the function appends" test and fails these.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

const mockRedis = { get: jest.fn(), set: jest.fn(), del: jest.fn(), ttl: jest.fn() };
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: mockRedis }));

jest.mock("@packages/libs/prisma", () => {
  const client: any = {
    orders: { findMany: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn(), update: jest.fn(), count: jest.fn() },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    shops: { findMany: jest.fn(), findUnique: jest.fn() },
    products: { findMany: jest.fn(), updateMany: jest.fn() },
    order_items: { findMany: jest.fn() },
    abandoned_carts: { findUnique: jest.fn(), upsert: jest.fn() },
    notifications: { create: jest.fn(), findFirst: jest.fn() },
    coupon_redemptions: { findMany: jest.fn(), deleteMany: jest.fn() },
    coupon_user_usage: { updateMany: jest.fn() },
    discount_codes: { updateMany: jest.fn(), findUnique: jest.fn() },
  };
  client.$transaction = (fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(client));
  return { __esModule: true, default: client };
});

jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn() }));
jest.mock("@packages/libs/job-runs", () => ({
  recordJobRun: jest.fn(),
  recordJobStart: jest.fn(),
  clearJobStart: jest.fn(),
  refreshJobStart: jest.fn(),
  runningHeartbeatOf: jest.requireActual("@packages/libs/job-runs").runningHeartbeatOf,
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/utils/unsubscribe-token", () => ({
  unsubscribeUrlFor: jest.fn().mockReturnValue("https://example.test/u"),
}));
jest.mock("@packages/libs/ratings/standing-reviews", () => ({ refreshRatingsForOrder: jest.fn() }));

import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";
import { settlePendingRefund } from "../../apps/order-service/src/utils/settle-pending-refund";

const HOUR = 60 * 60 * 1000;

/**
 * The client the sweep is handed, plus the events its appends wrote.
 *
 * The transaction handle is the one the writer asserts on: `recordOrderEventIn` refuses a handle
 * that can write but cannot open a transaction, because two commits are the defect the append
 * exists to remove. The version read answers a row with no version yet, so the writer's own first
 * append takes it to 1 and the reply it gets back is the row it landed on.
 */
const makeDeps = () => {
  const events: any[] = [];
  const base: any = {
    orders: { findUnique: jest.fn(async () => ({ stateVersion: 0 })), updateMany: jest.fn(async () => ({ count: 1 })) },
    users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }) },
    notifications: { create: jest.fn().mockResolvedValue({}), findFirst: jest.fn().mockResolvedValue(null) },
  };
  const prisma: any = {
    ...base,
    $transaction: (fn: any) =>
      fn(
        asTransactionHandle({
          ...base,
          order_events: {
            findMany: jest.fn(async () => []),
            findUnique: jest.fn(async () => null),
            create: jest.fn(async (args: any) => {
              events.push(args?.data ?? {});
              return args?.data ?? {};
            }),
          },
          $runCommandRaw: jest.fn(async () => ({ value: { stateVersion: 1 } })),
        }),
      ),
  };
  const deps: any = {
    prisma,
    refundAlreadyIssued: jest.fn().mockResolvedValue("not-issued"),
    refundStateAtProvider: jest.fn().mockResolvedValue({ state: "none", refundIds: [] }),
    // A cash order never reaches the provider; a card order's answer here is "nothing to refund",
    // which is the arm at settle-pending-refund.ts:1236.
    processRefund: jest.fn().mockResolvedValue({ refunded: false, pending: false, message: "no refund at the provider" }),
    logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn() },
  };
  return { deps, events, prisma };
};

const cashOrder = (over: any = {}) => ({
  id: "order-cash",
  userId: "buyer-1",
  status: "Cancelled",
  paymentMethod: "Cash on Delivery",
  paymentIntentId: null,
  total: 100,
  // Past the day-long hand-over: this row is the day-old arm at :784.
  updatedAt: new Date(Date.now() - 25 * HOUR),
  refundAttempts: 0,
  refundLastAttemptAt: null,
  refundStatus: "pending",
  refundedMinor: null,
  // A cap: refundPayoutPrice answers `cap` for any positive refundOwedMinor.
  refundOwedMinor: 100_00,
  refundNote: "The buyer cancelled.",
  ...over,
});

const committedEvents = (events: any[]) => events.filter((e) => e?.kind === "refund_committed");

describe("a hand-off that commits a refund figure appends the event that says so", () => {
  beforeEach(() => jest.clearAllMocks());

  it("appends refund_committed with the cap it wrote on the day-old arm", async () => {
    const { deps, events, prisma } = makeDeps();
    const result = await settlePendingRefund(cashOrder() as any, deps);

    expect(result.state).toBe("manual");
    // The figure and the event are one commit: the arm's write carries it...
    const armWrite = prisma.orders.updateMany.mock.calls.map((c: any[]) => c[0]).find((w: any) => w?.data?.refundStatus === "manual");
    expect(armWrite?.data?.refundedMinor).toBe(100_00);
    // ...and the log entry names the same figure, so the log's sum is the column's figure.
    const committed = committedEvents(events);
    expect(committed).toHaveLength(1);
    expect(committed[0].kind).toBe("refund_committed");
    expect(committed[0].data?.amountMinor).toBe(100_00);
    expect(committed[0].actorType).toBe("system");
  });

  it("appends the movement, not the figure, when the row already carries a commitment", async () => {
    // The fold sums the events; the arm sets the column. On a row that already carries 200.00 and a
    // 300.00 cap, appending 300.00 makes the log claim 500.00 committed on a column holding 300.00 -
    // the double count this case exists to catch. The movement is 100.00.
    const { deps, events, prisma } = makeDeps();
    const result = await settlePendingRefund(
      cashOrder({ id: "order-already-committed", refundedMinor: 200_00, refundOwedMinor: 300_00, total: 300 }) as any,
      deps,
    );

    expect(result.state).toBe("manual");
    const armWrite = prisma.orders.updateMany.mock.calls.map((c: any[]) => c[0]).find((w: any) => w?.data?.refundStatus === "manual");
    // The column is set to the figure, so the row ends holding the whole cap...
    expect(armWrite?.data?.refundedMinor).toBe(300_00);
    // ...and the log names what moved, so the two agree once the events are summed.
    const committed = committedEvents(events);
    expect(committed).toHaveLength(1);
    expect(committed[0].data?.amountMinor).toBe(100_00);
  });

  it("appends nothing on the day-old arm when the row prices a commitment and not a cap", async () => {
    // No cap: refundPayoutPrice answers `commitment`, the arm writes no figure, and an append here
    // would claim a commitment this write did not make - the same lie in the other direction.
    const { deps, events, prisma } = makeDeps();
    const result = await settlePendingRefund(cashOrder({ refundOwedMinor: null, refundedMinor: 60_00 }) as any, deps);

    expect(result.state).toBe("manual");
    const armWrite = prisma.orders.updateMany.mock.calls.map((c: any[]) => c[0]).find((w: any) => w?.data?.refundStatus === "manual");
    expect(armWrite?.data?.refundedMinor).toBeUndefined();
    expect(committedEvents(events)).toHaveLength(0);
  });

  it("appends refund_committed with the cash cap the nothing-to-refund arm wrote", async () => {
    const { deps, events, prisma } = makeDeps();
    const result = await settlePendingRefund(
      // Recent, so the day-old arm is not reached: this row falls to the nothing-to-refund arm.
      cashOrder({ id: "order-cash-recent", updatedAt: new Date(Date.now() - 20 * 60 * 1000), total: 500, refundOwedMinor: 500_00 }) as any,
      deps,
    );

    expect(result.state).toBe("manual");
    const armWrite = prisma.orders.updateMany.mock.calls.map((c: any[]) => c[0]).find((w: any) => w?.data?.refundStatus === "manual");
    expect(armWrite?.data?.refundedMinor).toBe(500_00);
    const committed = committedEvents(events);
    expect(committed).toHaveLength(1);
    expect(committed[0].data?.amountMinor).toBe(500_00);
  });

  it("appends the movement on the nothing-to-refund arm too, not the figure", async () => {
    // The same double count one arm over, and this is the arm where it is likeliest: a cash row
    // with nothing to refund at the provider does not preserve a commitment already on it, so a
    // row arriving with 200.00 against a 500.00 total is exactly the shape where the figure and the
    // movement diverge. The column is set to 500.00; the log must name the 300.00 that moved.
    const { deps, events, prisma } = makeDeps();
    const result = await settlePendingRefund(
      cashOrder({
        id: "order-cash-already-committed",
        updatedAt: new Date(Date.now() - 20 * 60 * 1000),
        total: 500,
        refundOwedMinor: 500_00,
        refundedMinor: 200_00,
      }) as any,
      deps,
    );

    expect(result.state).toBe("manual");
    const armWrite = prisma.orders.updateMany.mock.calls.map((c: any[]) => c[0]).find((w: any) => w?.data?.refundStatus === "manual");
    expect(armWrite?.data?.refundedMinor).toBe(500_00);
    const committed = committedEvents(events);
    expect(committed).toHaveLength(1);
    expect(committed[0].data?.amountMinor).toBe(300_00);
  });

  it("appends nothing on the card path of the nothing-to-refund arm", async () => {
    // A card row keeps its status and carries no figure: the provider's answer does not establish
    // that the buyer was charged, so nothing is recorded as refunded - and nothing is appended.
    const { deps, events, prisma } = makeDeps();
    const result = await settlePendingRefund(
      cashOrder({ id: "order-card", paymentMethod: "Card", paymentIntentId: "pi_1", updatedAt: new Date(Date.now() - 20 * 60 * 1000) }) as any,
      deps,
    );

    expect(result.state).toBe("manual");
    const armWrite = prisma.orders.updateMany.mock.calls.map((c: any[]) => c[0]).find((w: any) => w?.data?.refundStatus === "manual");
    expect(armWrite?.data?.refundedMinor).toBeUndefined();
    expect(committedEvents(events)).toHaveLength(0);
  });
});
