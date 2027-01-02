// The buyer's order page shows a coupon's name, its type and its value. The
// query behind it had no select, so the response carried the whole
// discount_codes row with it: usedCount and maxUses (how often the code has
// been used and how many uses it allows) and the seller's id, on a page the
// buyer reads.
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
    // The detail's case reads are the both-types aggregation now; this page never asserts on
    // them beyond what it prints, so the double answers the row each case hands it.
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

// The row as it sits in the database, with every column the page has no use for.
const couponRow = {
  id: "64b7f0f0f0f0f0f0f0f0f0f1",
  public_name: "Eid 10%",
  discountType: "percentage",
  discountValue: 10,
  discountCode: "EID10",
  sellerId: "64b7f0f0f0f0f0f0f0f0f0f2",
  expiresAt: null,
  maxUses: 100,
  perUserLimit: 1,
  usedCount: 42,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-02T00:00:00Z"),
};

// Prisma returns only the selected columns, so the fake has to as well: a fake
// that hands back the whole row whatever the query asks for would let a missing
// select look like a working one.
const selectFrom = (row: Record<string, any>, select?: Record<string, boolean>) => {
  if (!select) return { ...row };
  const out: Record<string, any> = {};
  for (const key of Object.keys(select)) if (select[key]) out[key] = row[key];
  return out;
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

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
  db.orders.findUnique.mockResolvedValue({
    id: oid,
    userId: "user-1",
    shopId: "shop-1",
    status: "Paid",
    paymentMethod: "Credit Card",
    couponCode: "EID10",
    shippingAddressId: null,
    shippingAddressSnapshot: { street: "1 Road", city: "Cairo" },
    items: [{ id: "item-1", productId: "product-1", quantity: 1 }],
  });
  db.address.findUnique.mockResolvedValue(null);
  db.products.findMany.mockResolvedValue([]);
  db.discount_codes.findUnique.mockImplementation((args: any) =>
    Promise.resolve(selectFrom(couponRow, args?.select)),
  );
  // No hand payout and no case unless a case sets one.
  db.ledger_entries.findFirst.mockResolvedValue(null);
  db.order_cases.aggregateRaw.mockResolvedValue([]);
});

describe("getOrderDetails coupon", () => {
  it("asks the database for the three fields the page renders and nothing else", async () => {
    await run();

    expect(db.discount_codes.findUnique).toHaveBeenCalledWith({
      where: { discountCode: "EID10" },
      select: { public_name: true, discountType: true, discountValue: true },
    });
  });

  it("returns a coupon with no usedCount, maxUses or sellerId in it", async () => {
    const { res, next } = await run();

    expect(next).not.toHaveBeenCalled();
    const body = res.json.mock.calls[0][0];
    expect(body.order.couponCode).toEqual({
      public_name: "Eid 10%",
      discountType: "percentage",
      discountValue: 10,
    });
    expect(body.order.couponCode).not.toHaveProperty("usedCount");
    expect(body.order.couponCode).not.toHaveProperty("maxUses");
    expect(body.order.couponCode).not.toHaveProperty("sellerId");
    expect(body.order.couponCode).not.toHaveProperty("discountCode");
  });

  it("still renders the coupon's name and value for an order that used one", async () => {
    const { res } = await run();

    const body = res.json.mock.calls[0][0];
    expect(body.order.couponCode.public_name).toBe("Eid 10%");
    expect(body.order.couponCode.discountValue).toBe(10);
  });

  it("leaves the coupon empty on an order that used none", async () => {
    db.orders.findUnique.mockResolvedValue({
      id: oid,
      userId: "user-1",
      shopId: "shop-1",
      status: "Paid",
      couponCode: null,
      shippingAddressId: null,
      shippingAddressSnapshot: { street: "1 Road", city: "Cairo" },
      items: [],
    });

    const { res } = await run();

    expect(db.discount_codes.findUnique).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].order.couponCode).toBeNull();
  });
});

describe("getOrderDetails refund method and failure", () => {
  it("says a hand payout went back in cash, from the ledger row that recorded it", async () => {
    db.ledger_entries.findFirst.mockResolvedValue({ id: "ledger-1" });

    const { res } = await run();

    // A case's `manual_settled` is not enough: the "provider already paid it"
    // branch closes a case the same way and paid nothing by hand. The ledger row
    // is what says cash left a counter.
    expect(db.ledger_entries.findFirst).toHaveBeenCalledWith({
      where: { orderId: oid, entryType: "cod_settlement" },
      select: { id: true },
    });
    expect(res.json.mock.calls[0][0].order.refundMethod).toBe("cash");
  });

  it("leaves a card refund on the card wording", async () => {
    const { res } = await run();

    expect(res.json.mock.calls[0][0].order.refundMethod).toBe("card");
  });

  it("reports a failed case's refund, which the order's own status cannot say", async () => {
    db.order_cases.aggregateRaw.mockResolvedValue([{ refundStatus: "failed" }]);

    const { res } = await run();

    expect(res.json.mock.calls[0][0].order.refundFailed).toBe(true);
  });

  it("reports no failure once the case settled", async () => {
    db.order_cases.aggregateRaw.mockResolvedValue([{ refundStatus: "manual_settled" }]);

    const { res } = await run();

    expect(res.json.mock.calls[0][0].order.refundFailed).toBe(false);
  });
});

// Row: the buyer's page after a case decided no refund.
describe("getOrderDetails case decision", () => {
  it("carries the decision, because the order row cannot say it", async () => {
    // A no_refund decision writes nothing on the order, so without this field the
    // page has no way to know the question was answered - and the buyer waits for
    // a refund that was already refused.
    const decidedAt = new Date("2026-12-03T10:00:00.000Z");
    db.order_cases.aggregateRaw.mockResolvedValue([{
      refundStatus: "none",
      decisionOutcome: "no_refund",
      decidedAt,
      reasonCode: "outside_window",
    }]);

    const { res, next } = await run();

    expect(next).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].order.caseDecision).toEqual({
      outcome: "no_refund",
      decidedAt,
      reasonCode: "outside_window",
    });
    // The mock hands back the whole row whatever `select` says, so a projection that
    // drops this column is invisible to every assertion above: the clause would vanish
    // in production and this suite would stay green. The select on the call is the only
    // thing a mocked client can pin, and it is what carries the reason to the page.
    // The row arrives whole from the aggregation and the controller projects it, so the
    // projection that must keep this column is the one `pickFields` applies to the payload.
    expect(res.json.mock.calls[0][0].order.caseDecision.reasonCode).toBe("outside_window");
  });

  it("carries a null reason rather than dropping the key, because a decision without a reason is still a decision", async () => {
    // The buyer's page reads the reason to append its clause. A missing key and a
    // null reason would both mean "no reason" to a reader, but only the null one
    // keeps the field's shape stable across the two screens.
    const decidedAt = new Date("2026-12-03T10:00:00.000Z");
    db.order_cases.aggregateRaw.mockResolvedValue([{
      refundStatus: "none",
      decisionOutcome: "no_refund",
      decidedAt,
    }]);

    const { res } = await run();

    expect(res.json.mock.calls[0][0].order.caseDecision).toEqual({
      outcome: "no_refund",
      decidedAt,
      reasonCode: null,
    });
  });

  it("is null for an order whose case is still open", async () => {
    db.order_cases.aggregateRaw.mockResolvedValue([{
      refundStatus: "pending",
      decisionOutcome: null,
      decidedAt: null,
    }]);

    const { res } = await run();

    expect(res.json.mock.calls[0][0].order.caseDecision).toBeNull();
  });
});
