// What each writer records when the provider names no refund.
//
// The marker counts money; the list beside it says which money. Until this cut the list was
// partial: a caller that held the provider's refund ids recorded them, and a caller that held
// none recorded nothing at all, so a reader could not tell "this order's settled figure was
// counted" from "nobody said what this figure was". That is the difference between a partial
// account and an authoritative one, and it is invisible from the figure alone.
//
// These cases drive the two raise call sites - the webhook's refunded-orders loop and the late
// settlement route - with a provider answer that names no refund, and read what the write hands
// Prisma. The sweep's own grain is measured in reconcile-refunds.spec.ts, where the settle step
// is driven; together the three writers name what they raised.
//
// Both cases below assert the push, then run the same path a second time against a row that
// already carries that identity and assert that nothing is counted again: the key that cannot
// collapse is only worth having if the second delivery of the same money is refused.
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
  client.$transaction = jest.fn((fn: any) => fn(client));
  return { __esModule: true, default: client };
});
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerQuietly: jest.fn(async () => {}),
  syncSellerLedgerInTransaction: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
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
import { stripe } from "../../apps/order-service/src/controllers/order/shared";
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

/** The order the payment covers: 100.00, and the charge says all of it came back. */
const refundedOrder = () => ({
  id: "order-1",
  orderNumber: "ORD-1042",
  total: 100,
  status: "Paid",
  refundStatus: null,
  refundedMinor: null,
  refundSettledMinor: null,
  refundSettledBaseMinor: null,
  refundOwedMinor: null,
  userId: "buyer-1",
  createdAt: new Date("2026-01-01T00:00:00Z"),
  shop: { sellerId: "seller-1" },
});

const deliverChargeRefunded = async () => {
  webhooks.constructEvent.mockReturnValue({
    id: "evt_charge_refunded",
    type: "charge.refunded",
    data: {
      object: {
        id: "ch_1",
        payment_intent: "pi_1",
        amount_refunded: 10_000,
        // An inline list that accounts for nothing while the charge reports money refunded is
        // read from the provider, so the retrieve below is the answer this path uses.
        refunds: { data: [], has_more: false },
      },
    },
  });
  const res = makeRes();
  await createOrder(
    { headers: { "stripe-signature": "sig" }, rawBody: Buffer.from("{}") } as any,
    res,
    jest.fn(),
  );
  return res;
};

/** Every write this path handed Prisma, whatever its arm. */
const orderWrites = () => db.orders.updateMany.mock.calls.map((call: any) => call[0]);

/** The marker's own writes: the ones that state the settled figure. */
const markerWrites = () =>
  orderWrites().filter((write: any) => write.data && "refundSettledMinor" in write.data);

const pushedIds = () =>
  orderWrites()
    .map((write: any) => write.data?.refundSettledIds?.push)
    .filter((push: any) => Array.isArray(push))
    .flat();

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findMany.mockResolvedValue([refundedOrder()]);
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  // The row the raise reads inside its transaction: nothing settled yet, so the raise moves the
  // whole total and the identity is the one this delivery derives.
  db.orders.findUnique.mockResolvedValue({
    refundedMinor: null,
    refundStatus: null,
    refundSettledMinor: null,
    refundSettledIds: [],
    refundFailedIds: [],
  });
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue("OK");
  // The provider's refund list: empty, which is a charge whose refunds it will not name.
  (stripe as any).charges.retrieve.mockResolvedValue({ id: "ch_1", refunds: { data: [], has_more: false } });
});

describe("the identity the webhook's raise records when the charge names no refund", () => {
  it("records the payment and the charge's cumulative, not nothing", async () => {
    await deliverChargeRefunded();

    expect(markerWrites()).toHaveLength(1);
    // The charge's own statement of what it returned on this payment, which is the figure
    // `refundedMinor` is written from - so the identity and the figure come from one read.
    expect(pushedIds()).toEqual(["charge:pi_1:10000"]);
    // The marker itself, for the record: the raise moved the whole total, and a row with no
    // marker at all takes it as the first value rather than an increment.
    expect(markerWrites()[0].data.refundSettledMinor).toBe(10_000);
  });

  it("names the marker's figure, not the charge's, because only the marker can be recomputed", async () => {
    // A charge whose cumulative is larger than this order's own total: a case decision recorded what
    // the provider paid, or two orders sit on one payment. The identity names the figure the marker
    // lands on, because that is the figure the failure arm can recompute from the order row when it
    // has to release this entry - the charge's cumulative has moved on by then and the row never
    // held it, so an entry keyed on it could never be released.
    db.orders.findMany.mockResolvedValue([refundedOrder()]);
    webhooks.constructEvent.mockReturnValue({
      id: "evt_charge_refunded_2",
      type: "charge.refunded",
      data: {
        object: {
          id: "ch_1",
          payment_intent: "pi_1",
          amount_refunded: 15_000,
          refunds: { data: [], has_more: false },
        },
      },
    });
    (stripe as any).charges.retrieve.mockResolvedValue({ id: "ch_1", refunds: { data: [], has_more: false } });

    const res = makeRes();
    await createOrder(
      { headers: { "stripe-signature": "sig" }, rawBody: Buffer.from("{}") } as any,
      res,
      jest.fn(),
    );

    expect(pushedIds()).toEqual(["charge:pi_1:10000"]);
  });

  it("counts nothing a second time when the marker already holds that identity", async () => {
    // The same delivery again, against a row that already counts this money. The column and the
    // marker are still at nothing, so the early "nothing to do" return cannot be what refuses it:
    // the refusal has to come from the identity.
    db.orders.findUnique.mockResolvedValue({
      refundedMinor: null,
      refundStatus: null,
      refundSettledMinor: null,
      refundSettledIds: ["charge:pi_1:10000"],
      refundFailedIds: [],
    });

    await deliverChargeRefunded();

    expect(pushedIds()).toEqual([]);
    expect(markerWrites()).toEqual([]);
  });
});
