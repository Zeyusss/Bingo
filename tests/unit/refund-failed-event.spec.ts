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
    orders: { findMany: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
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
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue("OK");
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
