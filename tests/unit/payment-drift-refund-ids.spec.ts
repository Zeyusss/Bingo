// What the drift row records about the money it is the sum of.
//
// `payment_drifts` carries two figures - what the provider says came back and what the orders record -
// and until this cut it carried no name for the refunds they were the sum of. So a person clearing the
// drift had only the amount to record against the order, and an amount cannot be matched by a failure
// of the wrong refund or told apart from a second refund of the same figure.
//
// These cases drive the `charge.refunded` handler down the arm that stamps the payment row - money the
// refund list could not place on any order - and read what the write hands Prisma. The ids are the ones
// the charge's own list named as moved; a refund that has not moved is not one of them, because money
// on its way back is not money this row is the sum of.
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
    payment_drifts: { upsert: jest.fn(), findUnique: jest.fn(), findMany: jest.fn() },
  };
  // The allocation arm appends its `refund_committed` event in the same transaction as the figure,
  // so the double answers the version write the append makes; without it the append throws and the
  // allocation aborts, which reads as a missing write rather than a fixture gap.
  client.orders.findUnique = jest.fn(async () => ({ stateVersion: 0 }));
  client.order_events.findMany = jest.fn(async () => []);
  client.$runCommandRaw = jest.fn(async () => ({ value: { stateVersion: 1 } }));
  client.$transaction = jest.fn((fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(client)));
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

/**
 * One order worth 100.00 with 50.00 already recorded, so 50.00 of the payment is money no order has
 * room for: the list is read, the plan cannot place the whole of it, and the payment is stamped for a
 * person. That is the arm these cases are about - the one whose row had figures and no names.
 */
const halfRefundedOrder = () => ({
  id: "order-1",
  orderNumber: "ORD-1042",
  total: 100,
  status: "Paid",
  refundStatus: null,
  refundedMinor: 5_000,
  refundSettledMinor: 5_000,
  refundSettledBaseMinor: 5_000,
  refundOwedMinor: null,
  userId: "buyer-1",
  createdAt: new Date("2026-01-01T00:00:00Z"),
  shop: { sellerId: "seller-1" },
});

/** A partial refund on that payment, with the charge naming the refunds below. */
const deliverChargeRefunded = async (refunds: any[], amountRefunded = 8_000) => {
  webhooks.constructEvent.mockReturnValue({
    id: "evt_charge_refunded",
    type: "charge.refunded",
    data: {
      object: {
        id: "ch_1",
        payment_intent: "pi_1",
        amount_refunded: amountRefunded,
        refunds: { data: refunds, has_more: false },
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

const driftWrites = () => db.payment_drifts.upsert.mock.calls.map((call: any) => call[0]);

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findMany.mockResolvedValue([halfRefundedOrder()]);
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.payment_drifts.upsert.mockResolvedValue({});
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue("OK");
});

describe("the refunds the drift row records", () => {
  it("names the refunds the charge says moved, on the row it stamps", async () => {
    await deliverChargeRefunded([
      { id: "re_1", amount: 5_000, status: "succeeded" },
      { id: "re_2", amount: 3_000, status: "succeeded" },
    ], 9_000);

    expect(driftWrites()).toHaveLength(1);
    const write = driftWrites()[0];
    expect(write.create.refundIds).toEqual(["re_1", "re_2"]);
    // The restatement replaces the list rather than adding to it: this row is the payment's current
    // state, and an id kept after the provider stopped naming it would name money outside the sum.
    expect(write.update.refundIds).toEqual({ set: ["re_1", "re_2"] });
    // The figures the ids are the sum of ride the same write, which is what makes them one fact.
    expect(write.create.providerMinor).toBe(9_000);
    expect(write.update.providerMinor).toBe(9_000);
  });

  it("leaves out a refund that has not moved", async () => {
    // Stripe counts a refund in `amount_refunded` as soon as it is created, so a pending one is money
    // on its way back rather than money back. Recording its id would let a failure of it take off a
    // figure this row never counted, and would name the payment's sum with a refund that is not in it.
    await deliverChargeRefunded([
      { id: "re_live", amount: 5_000, status: "succeeded" },
      { id: "re_pending", amount: 4_000, status: "pending" },
    ], 9_000);

    const write = driftWrites()[0];
    expect(write.create.refundIds).toEqual(["re_live"]);
    expect(write.update.refundIds).toEqual({ set: ["re_live"] });
  });

  it("does not empty the list when the provider will not name its refunds", async () => {
    // An unreadable list is not evidence that no refund moved. The row keeps whatever a previous event
    // recorded, and the write says nothing about ids rather than setting them to nothing.
    (stripe as any).charges.retrieve.mockResolvedValue({ id: "ch_1" });
    webhooks.constructEvent.mockReturnValue({
      id: "evt_charge_refunded",
      type: "charge.refunded",
      data: {
        object: {
          id: "ch_1",
          payment_intent: "pi_1",
          amount_refunded: 5_000,
          // Empty while the charge reports money refunded: the list was not expanded, so it is read
          // from the provider, and the provider above answers without one.
          refunds: { data: [], has_more: false },
        },
      },
    });
    await createOrder(
      { headers: { "stripe-signature": "sig" }, rawBody: Buffer.from("{}") } as any,
      makeRes(),
      jest.fn(),
    );

    const write = driftWrites()[0];
    // The create carries an empty list, which claims nothing and is the same thing the client would have
    // written on its own. The restatement is the one that must never empty a good list: it says nothing
    // about ids rather than setting them to nothing, and that omission is where the two facts stay
    // apart - a document with no `refundIds` reads back as `[]`, so only the write side can tell them
    // apart.
    expect(write.create.refundIds).toEqual([]);
    expect(write.update).not.toHaveProperty("refundIds");
    // The row is still stamped: an unreadable list is a reason to ask a person, not a reason to skip.
    expect(write.create.reason).toBe("no_plan");
  });
});
