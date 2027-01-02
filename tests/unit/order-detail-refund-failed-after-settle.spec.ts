// A refused refund that was paid back by hand does not read as refused, on the buyer's own payload.
//
// `refundProviderRefusedAt` is an attempt record: the provider answered and would not send the
// refund. It stays true after the money goes back another way - the settle writers never clear it -
// so a reader that names the column reports history as current state. The buyer's detail payload
// used to compute `refundFailed` from the column, and on a cash order the page then printed "an
// automatic attempt was made and did not go through" over a refund that had gone back, because the
// view's own caveat is null on a settled row (`refund-status.ts` says so in its own words).
//
// The payload is where the two facts have to be paired, so these cases drive `getOrderDetails`
// rather than the helper: the helper's own cases live in provider-refused-refund-reader.spec.ts,
// and what this file pins is that the route asks it.
//
// WHAT THIS CLOSES, AND WHAT IT DOES NOT. The row this cut was opened for named the buyer's page as
// the live path: `cashRefundCaveat` at page.tsx:413 computed from the payload's raw flag and used at
// :421 as `refundCaveatOf(refundView) ?? cashRefundCaveat`. Page-level cases were written for it and
// none is here, because none red with the defect put back. Four fixtures were tried - a cash order
// with the stamp and no case row, the same with refundStatus manual, the same with refundStatus
// refunded and the settled figure at the total, and a decided case at manual_pending - and on every
// one the failure sentence either appeared whatever the payload flag said or did not appear at all.
// Where it appeared, it came from the refund line or the case row rather than from the cash fallback,
// so a page case could not tell the two computations apart. Which row reaches the cash fallback is
// therefore still open, and the money reviewer owns refundViewOf's reading.
//
// What is pinned here is the half that did bite: the payload flag, which is what the page reads.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    // The buyer's detail now reads the dispute row for the figure the bank took, which its page prints.
    // No dispute on these fixtures, so the double answers "none" and the payload carries null.
    chargeback_disputes: { findFirst: jest.fn(async () => null) },
    order_events: { findMany: jest.fn(async () => []) },
    orders: { findUnique: jest.fn() },
    address: { findUnique: jest.fn() },
    discount_codes: { findUnique: jest.fn() },
    products: { findMany: jest.fn() },
    ledger_entries: { findFirst: jest.fn() },
    order_cases: { findFirst: jest.fn(), aggregateRaw: jest.fn(async () => []) },
  },
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error { couponCode = ""; orderId = ""; reason = "cap"; },
}));

import prisma from "@packages/libs/prisma";
import { getOrderDetails } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const oid = "64b7f0f0f0f0f0f0f0f0f0f0";
const REFUSED_AT = new Date("2026-12-01T10:00:00Z");

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

// A cash order: nothing was paid online, the money sits with the seller, and a refund on it is a
// hand payout. That is the shape the page printed the wrong sentence over.
const cashOrder = (over: Record<string, any> = {}) => ({
  id: oid,
  userId: "user-1",
  shopId: "shop-1",
  status: "Cancelled",
  paymentMethod: "Cash on delivery",
  total: 500,
  shippingAddressId: null,
  shippingAddressSnapshot: { street: "1 Road", city: "Cairo" },
  items: [],
  ...over,
});

const run = async () => {
  const res = makeRes();
  const next = jest.fn();
  await getOrderDetails(
    { params: { id: oid }, role: "user", user: { id: "user-1" } } as any,
    res as any,
    next,
  );
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.address.findUnique.mockResolvedValue(null);
  db.products.findMany.mockResolvedValue([]);
  db.discount_codes.findUnique.mockResolvedValue(null);
  db.ledger_entries.findFirst.mockResolvedValue(null);
  db.order_cases.aggregateRaw.mockResolvedValue([]);
  db.order_cases.findFirst.mockResolvedValue(null);
});

describe("the buyer's detail payload after a refusal was paid back by hand", () => {
  it("does not read as refused once the money has gone back, though the stamp is still on the row", async () => {
    // The row the hand settle leaves: refunded, the settled figure set, and the stamp untouched -
    // the settle writers name the column zero times. Measured in provider-refused-refund-reader.
    db.orders.findUnique.mockResolvedValue(
      cashOrder({
        refundStatus: "refunded",
        refundedMinor: 50000,
        refundOwedMinor: null,
        refundSettledMinor: 50000,
        refundProviderRefusedAt: REFUSED_AT,
      }),
    );

    const { res, next } = await run();

    expect(next).not.toHaveBeenCalled();
    const body = res.json.mock.calls[0][0];
    expect(body.order.refundFailed).toBe(false);
  });

  it("still reads as refused while the refund is the one the provider refused", async () => {
    // The row a refusal leaves: the stamp and `manual` written in one statement. This is the case
    // that must not be lost while the other one is fixed.
    db.orders.findUnique.mockResolvedValue(
      cashOrder({
        refundStatus: "manual",
        refundedMinor: 0,
        refundOwedMinor: 50000,
        refundProviderRefusedAt: REFUSED_AT,
      }),
    );

    const { res } = await run();

    const body = res.json.mock.calls[0][0];
    expect(body.order.refundFailed).toBe(true);
  });

  it("does not read as refused on a row that was never refused", async () => {
    db.orders.findUnique.mockResolvedValue(
      cashOrder({ refundStatus: "refunded", refundedMinor: 50000, refundSettledMinor: 50000 }),
    );

    const { res } = await run();

    const body = res.json.mock.calls[0][0];
    expect(body.order.refundFailed).toBe(false);
  });
});
