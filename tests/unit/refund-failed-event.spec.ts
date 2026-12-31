// The two events that say a refund came back: refund.failed, and refund.updated whose payload
// says the refund is now failed or canceled.
//
// Nothing in the tree consumed either of them, so an order whose refund failed minutes after
// the provider created it kept counting that money as settled - and every reader that prices
// money-that-moved off the marker was wrong for it. These cases drive the webhook arm itself:
// what it writes on the order, what it writes when the order is not ours, and what it refuses
// to write at all.
//
// The prisma client here is a call recorder, not a row store: the arithmetic of the lowering
// is measured in refund-failed-lowering.spec.ts against the shared double, and this file is
// about whether the arm reaches it with the right refund, the right order and the right
// amount - and whether it stays quiet when it should.

// The event the release appends is asserted in refund-unsettled-reaches-the-log.spec.ts, which owns
// it. Here it is a stub, so this file keeps its subject: whether the webhook arm reaches the lowering
// with the right refund, the right order and the right amount, and whether it stays quiet when it
// should. The append needs an interactive transaction with a version row behind it, and this client
// is a call recorder rather than a row store.
jest.mock("../../apps/order-service/src/utils/order-events", () => ({
  __esModule: true,
  recordOrderEventOnly: jest.fn(async () => ({ count: 1, seq: 1 })),
  recordOrderEventIn: jest.fn(async () => ({ count: 1, seq: 1 })),
  orderEventKey: jest.fn((event: any) => `${event.kind}:${event.orderId}:${event.discriminator ?? ""}`),
}));
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn(), hset: jest.fn(), hgetall: jest.fn(), hdel: jest.fn(), ttl: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => {
  const client: any = {
    orders: { findMany: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn(), count: jest.fn() },
    order_events: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    order_cases: { findMany: jest.fn() },
    notifications: { create: jest.fn() },
  };
  client.$transaction = jest.fn((fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(client)));
  return { __esModule: true, default: client };
});
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerQuietly: jest.fn(),
  syncSellerLedgerInTransaction: jest.fn(),
  syncSellerLedgerForOrder: jest.fn(),
  readShopLedger: jest.fn(),
  heldMinorForShop: jest.fn(),
  paidDirectlyToSellerMinor: jest.fn(),
  unattributedMinorForShop: jest.fn(),
  discountMinorForShop: jest.fn(),
  ledgerStartOf: jest.fn(),
  releaseDelayDaysForShop: jest.fn(),
  ORDER_LEDGER_SELECT: {},
}));
jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({
  releaseReservation: jest.fn(),
  commitReservation: jest.fn(),
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: {
    webhooks: { constructEvent: jest.fn() },
    charges: { retrieve: jest.fn() },
    refunds: { list: jest.fn() },
  },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  tellBuyerAboutTheRefund: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error {
    couponCode = "";
    orderId = "";
    reason = "cap";
  },
}));

import prisma from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import { stripe, logger } from "../../apps/order-service/src/controllers/order/shared";
import { createOrder } from "../../apps/order-service/src/controllers/order/orders";

const db = prisma as any;
const cache = redis as any;
const webhooks = (stripe as any).webhooks;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

const refund = (over: Record<string, any> = {}) => ({
  id: "re_1",
  amount: 10_000,
  status: "failed",
  metadata: { orderId: "o1" },
  ...over,
});

const deliver = async (type: string, object: Record<string, any>) => {
  webhooks.constructEvent.mockReturnValue({ id: `evt_${type}`, type, data: { object } });
  const res = makeRes();
  await createOrder(
    { headers: { "stripe-signature": "sig" }, rawBody: Buffer.from("{}") } as any,
    res,
    jest.fn(),
  );
  return res;
};

const orderWrites = () =>
  db.orders.updateMany.mock.calls.map((call: any) => call[0]);

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  // The arm asks which orders name the refund before it lowers anything (row
  // todo-01MA25Y7EWQEKJPA4XJ512K0MA), and asks whether one of them already carries the tombstone
  // when none does. The cases that are not about the population say "none" to both, which is the
  // single-order shape they were written for.
  db.orders.findMany.mockResolvedValue([]);
  db.orders.count.mockResolvedValue(0);
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue("OK");
});

// Row 4394. The release arm's terminal guard - neither arm could reach the money and no order
// tombstoned the refund - used to leave a warning and nothing else. The three cases here drive that
// guard through the webhook arm itself rather than calling the helper, because the claim they check
// is about when it runs: only when no order's entries name the refund, and only when the order on
// the payment counts settled money its own entries do not explain.
describe("the terminal guard, when neither arm could reach the money", () => {
  const { recordOrderEventOnly } = require("../../apps/order-service/src/utils/order-events");

  // The lowering finds nothing to release: the order names no movement for this refund and holds no
  // marker for it. That is `nothing_to_release`, which leaves `released` and `unidentified` at zero.
  const nothingToRelease = () =>
    db.orders.findUnique.mockResolvedValue({
      refundSettledMinor: 0,
      refundSettledIds: [],
      refundSettledMovements: [],
      refundFailedIds: [],
    });

  // The order the payment carries, with a settled figure its entries do not explain.
  const orderWithAnUnexplainedFigure = () =>
    db.orders.findFirst.mockResolvedValue({
      id: "o1",
      refundSettledMinor: 30_000,
      refundSettledMovements: [
        { refundId: null, amountMinor: 20_000, landedMinor: 20_000, paymentIntentId: "pi_1", driftKey: null },
      ],
    });

  const refusalEvents = () =>
    recordOrderEventOnly.mock.calls
      .map((call: any[]) => call[1])
      .filter((event: any) => event?.kind === "refund_record_refused");

  it("puts the unexplained figure on the order's log and says so in the line", async () => {
    nothingToRelease();
    orderWithAnUnexplainedFigure();

    // The refund's own amount is 15 000 and the excess is 10 000, so a payload that carried the
    // refund's figure instead of the guard's is visible here rather than hidden by two numbers that
    // happen to be equal.
    const res = await deliver("refund.failed", refund({ amount: 15_000, payment_intent: "pi_1" }));

    expect(res.status).toHaveBeenCalledWith(200);
    const events = refusalEvents();
    expect(events).toHaveLength(1);
    expect(events[0].orderId).toBe("o1");
    expect(events[0].discriminator).toBe("stripe:re_1:settled-marker-unexplained");
    // The excess, not the refund's amount: 30 000 settled less the 20 000 the entries explain.
    expect(events[0].data.amountMinor).toBe(10_000);
    expect(events[0].data.reason).toBe("settled_marker_unexplained");
    // And the warning still fires, with the clause that says the row was written.
    const warnings = (logger.warning as jest.Mock).mock.calls.map((call) => String(call[0]));
    expect(warnings.some((line) => line.includes("no order's settled entries name it"))).toBe(true);
    expect(warnings.some((line) => line.includes("counts settled money its own entries do not explain"))).toBe(true);
  });

  it("writes no event when an order's entries already name the refund", async () => {
    nothingToRelease();
    orderWithAnUnexplainedFigure();
    // One order names the refund, so the guard is not reached at all - this arm is only for the
    // money an id cannot reach.
    db.orders.findMany.mockResolvedValue([{ id: "o1" }]);

    await deliver("refund.failed", refund({ payment_intent: "pi_1" }));

    expect(refusalEvents()).toHaveLength(0);
    const warnings = (logger.warning as jest.Mock).mock.calls.map((call) => String(call[0]));
    expect(warnings.some((line) => line.includes("counts settled money its own entries do not explain"))).toBe(false);
  });

  it("writes no event when the refund is already tombstoned", async () => {
    nothingToRelease();
    orderWithAnUnexplainedFigure();
    db.orders.count.mockResolvedValue(1);

    await deliver("refund.failed", refund({ payment_intent: "pi_1" }));

    expect(refusalEvents()).toHaveLength(0);
  });

  it("writes no event when the order's books balance", async () => {
    nothingToRelease();
    db.orders.findFirst.mockResolvedValue({
      id: "o1",
      refundSettledMinor: 20_000,
      refundSettledMovements: [
        { refundId: null, amountMinor: 20_000, landedMinor: 20_000, paymentIntentId: "pi_1", driftKey: null },
      ],
    });

    await deliver("refund.failed", refund({ payment_intent: "pi_1" }));

    expect(refusalEvents()).toHaveLength(0);
  });
});

describe("a refund the provider reports as failed after it was counted as settled", () => {
  it("takes its money off the order's marker, and says so", async () => {
    db.orders.findUnique.mockResolvedValue({
      refundSettledMinor: 30_000,
      refundSettledIds: ["re_1", "re_0"],
      refundFailedIds: [],
    });

    const res = await deliver("refund.failed", refund());

    expect(res.status).toHaveBeenCalledWith(200);
    const writes = orderWrites();
    expect(writes).toHaveLength(1);
    // A compare-and-set on the figure that was read and on the id, with the id taken out of the
    // list and the tombstone pushed in the same write: a decrement could not express the floor, and
    // a figure written without its id is how the two drift.
    //
    // The list is written as a set of what remains, not as a pull: Prisma's Mongo String[] supports
    // `set` and `push`, and `pull` throws `Unknown argument pull` before anything is written - this
    // case asserted the pull and stayed green because the store here is a double, which is exactly
    // how the write shipped. What proves the client accepts the shape is the live case in
    // tests/integration/provider-refund-marker-live.spec.ts; this one pins the document.
    expect(writes[0]).toEqual({
      where: {
        id: "o1",
        refundSettledMinor: 30_000,
        refundSettledIds: { has: "re_1" },
      },
      data: {
        refundSettledMinor: 20_000,
        refundSettledIds: { set: ["re_0"] },
        refundFailedIds: { push: "re_1" },
        updatedAt: expect.any(Date),
      },
    });
    const said = (logger as any).warning.mock.calls.map((c: any[]) => String(c[0])).join(" ");
    expect(said).toContain("re_1");
    // The delta and the result, both: the entry this order counted came off, and the figure it
    // records now follows from it.
    expect(said).toContain("no longer counts 10000 minor units as settled");
    // The event is acknowledged as processed, so a redelivery is a no-op at the claim.
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_refund.failed", "processed", "EX", 86400);
  });

  it("takes nothing off on a replayed delivery", async () => {
    // The second delivery finds the row after the first one's write: the id is no longer in
    // the settled list, so the claim cannot be won again.
    db.orders.findUnique.mockResolvedValue({
      refundSettledMinor: 20_000,
      refundSettledIds: ["re_0"],
      refundFailedIds: ["re_1"],
    });

    const res = await deliver("refund.failed", refund());

    expect(res.status).toHaveBeenCalledWith(200);
    expect(orderWrites()).toHaveLength(0);
    const said = (logger as any).info.mock.calls.map((c: any[]) => String(c[0])).join(" ");
    expect(said).toContain("records no settled money for it");
  });

  it("writes nothing and does not throw when the refund names an order that is not ours", async () => {
    // A refund whose metadata names a session key rather than an order id, or an order this
    // database does not have. Throwing would turn a Stripe retry into a permanent 500 over a
    // row that will never exist.
    db.orders.findUnique.mockResolvedValue(null);

    const res = await deliver("refund.failed", refund({ metadata: { orderId: "seller-unavailable-sess_1" } }));

    expect(res.status).toHaveBeenCalledWith(200);
    expect(orderWrites()).toHaveLength(0);
  });

  it("writes nothing when the refund carries no order at all", async () => {
    const res = await deliver("refund.failed", refund({ metadata: {} }));

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.orders.findUnique).not.toHaveBeenCalled();
    expect(orderWrites()).toHaveLength(0);
  });
});

describe("a refund whose money sits on more than one order", () => {
  it("lowers every order whose entries name it, each by its own entry's amount", async () => {
    // One provider refund, two orders. The metadata names only o1 - processRefund stamps one id -
    // and the refund's own amount (16,000) is the sum of what the two orders counted, so an arm
    // that lowered by the payload's figure would take 16,000 off each of them.
    db.orders.findMany.mockResolvedValue([{ id: "o1" }, { id: "o2" }]);
    // The caller reads a sibling's own entries before it lowers it: an order that names the refund
    // and records no entry for it cannot have its share priced, so it is paged rather than lowered.
    db.orders.findFirst.mockResolvedValue({
      refundSettledMovements: [
        { refundId: "re_1", amountMinor: 6_000, landedMinor: 6_000, paymentIntentId: null },
      ],
    });
    db.orders.findUnique.mockImplementation(async ({ where }: any) =>
      where.id === "o1"
        ? {
            refundSettledMinor: 30_000,
            refundSettledIds: ["re_1"],
            refundSettledMovements: [
              { refundId: "re_1", amountMinor: 10_000, landedMinor: 10_000, paymentIntentId: null },
            ],
            refundFailedIds: [],
          }
        : {
            refundSettledMinor: 25_000,
            refundSettledIds: ["re_1"],
            refundSettledMovements: [
              { refundId: "re_1", amountMinor: 6_000, landedMinor: 6_000, paymentIntentId: null },
            ],
            refundFailedIds: [],
          },
    );

    const res = await deliver("refund.failed", refund({ amount: 16_000 }));

    expect(res.status).toHaveBeenCalledWith(200);
    // The query that is the population: the id on the order's own list, narrowed by the payment
    // when the payload names one.
    // The id alone, with no payment filter: `orders.paymentIntentId` is nullable, and the order this
    // row exists to find is the one whose own column is blank while its entries name the refund. A
    // narrowing here would drop exactly the silent sibling, so the query is pinned without one.
    expect(db.orders.findMany).toHaveBeenCalledWith({
      where: { refundSettledIds: { has: "re_1" } },
      select: { id: true },
      orderBy: { id: "asc" },
    });
    const writes = orderWrites();
    expect(writes).toHaveLength(2);
    const byOrder = Object.fromEntries(writes.map((write: any) => [write.where.id, write]));
    // o2 is the order the metadata never names, and it is the one this row is about: before the
    // fix it kept counting 6,000 as settled for ever.
    expect(byOrder.o1.data.refundSettledMinor).toBe(20_000);
    expect(byOrder.o2.data.refundSettledMinor).toBe(19_000);
    // Each carries the tombstone in the same write as the figure, so a redelivery finds the id and
    // does nothing on both.
    expect(byOrder.o1.data.refundFailedIds).toEqual({ push: "re_1" });
    expect(byOrder.o2.data.refundFailedIds).toEqual({ push: "re_1" });
    // The figure the release RETURNS, per order, in the log line: it comes from a different
    // expression than the writes above, so pinning only the writes would leave a wrong
    // `releasedMinor` green on exactly the path this row is about.
    const said = (logger as any).warning.mock.calls.map((c: any[]) => String(c[0])).join(" ");
    expect(said).toContain("order o1 no longer counts 10000 minor units as settled");
    expect(said).toContain("order o2 no longer counts 6000 minor units as settled");
  });

  it("refuses a sibling whose row names the refund but records no entry for it, rather than lowering it by the whole refund", async () => {
    // The legacy shape: the id is on the order's list, the movements column has no entry, and the
    // row is not the one the failure names. The only figure left to release is the refund's own,
    // which on a refund that spans orders is nobody's share - so it is refused and paged, not
    // written. Before the population widened this shape was harmless: the only order it could reach
    // was the one the event named.
    db.orders.findMany.mockResolvedValue([{ id: "o1" }, { id: "o2" }]);
    db.orders.findFirst.mockResolvedValue({ refundSettledMovements: [] });
    db.orders.findUnique.mockImplementation(async ({ where }: any) =>
      where.id === "o1"
        ? {
            refundSettledMinor: 30_000,
            refundSettledIds: ["re_1"],
            refundSettledMovements: [
              { refundId: "re_1", amountMinor: 10_000, landedMinor: 10_000, paymentIntentId: null },
            ],
            refundFailedIds: [],
          }
        : { refundSettledMinor: 25_000, refundSettledIds: ["re_1"], refundFailedIds: [] },
    );

    await deliver("refund.failed", refund({ amount: 16_000 }));

    const writes = orderWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0].where.id).toBe("o1");
    expect(writes[0].data.refundSettledMinor).toBe(20_000);
    const said = (logger as any).warning.mock.calls.map((c: any[]) => String(c[0])).join(" ");
    expect(said).toContain("order o2 names it without recording what it counted for it");
  });

  it("pages with the payment, the refund and the amount when no order's entries name it", async () => {
    db.orders.findMany.mockResolvedValue([]);
    db.orders.count.mockResolvedValue(0);

    await deliver("refund.failed", refund({ metadata: {}, payment_intent: "pi_9" }));

    const said = (logger as any).warning.mock.calls.map((c: any[]) => String(c[0])).join(" ");
    expect(said).toContain("re_1");
    expect(said).toContain("pi_9");
    expect(said).toContain("10000");
  });
});

describe("refund.updated", () => {
  it("lowers when the payload says the refund failed", async () => {
    // Stripe delivers a failure under either name, so the payload's status decides and not
    // the event's name.
    db.orders.findUnique.mockResolvedValue({
      refundSettledMinor: 20_000,
      refundSettledIds: ["re_1"],
      refundFailedIds: [],
    });

    await deliver("refund.updated", refund({ status: "canceled" }));

    const writes = orderWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0].data).toMatchObject({
      refundSettledMinor: 10_000,
      refundFailedIds: { push: "re_1" },
    });
  });

  it("does not raise when the payload says the refund succeeded", async () => {
    // The money of a refund that settles is recorded by charge.refunded, which allocates it
    // per order from the charge's refund list, and by the reconciliation sweep. Raising from
    // this payload would be a third allocation, and a cruder one: its amount is the refund's,
    // which is not one order's share on a session refund and not the order's total on a
    // partial. So a success here writes nothing at all.
    db.orders.findUnique.mockResolvedValue({
      refundSettledMinor: 0,
      refundSettledIds: [],
      refundFailedIds: [],
    });

    await deliver("refund.updated", refund({ status: "succeeded" }));

    expect(orderWrites()).toHaveLength(0);
    expect(db.orders.findUnique).not.toHaveBeenCalled();
  });
});
