// The admin detail read now carries the refund state of the case on the order.
//
// Why: a refund recorded through a case writes the case and not the order's refund status
// (case-decision.ts:936), so an admin opening that order saw a header with no refund row at
// all while the case panel on the same page said the refund could not be priced. The case
// was already read for the buyer's page; this reads it for the admin too, and sends one
// field - the case's state, not its decision, its reason or its figures.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    order_events: { findMany: jest.fn(async () => []) },
    orders: { findUnique: jest.fn() },
    address: { findUnique: jest.fn() },
    discount_codes: { findUnique: jest.fn() },
    products: { findMany: jest.fn() },
    users: { findUnique: jest.fn() },
    shops: { findUnique: jest.fn() },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },
    order_cases: { findFirst: jest.fn() },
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

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const run = async (role: string) => {
  const res = makeRes();
  const next = jest.fn();
  await getOrderDetails(
    { params: { id: oid }, role, user: { id: "user-1" }, seller: { id: "seller-1" } } as any,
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
    couponCode: null,
    shippingAddressId: null,
    shippingAddressSnapshot: null,
    items: [],
  });
  db.address.findUnique.mockResolvedValue(null);
  db.products.findMany.mockResolvedValue([]);
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.users.findUnique.mockResolvedValue({ name: "Zeyad", email: "buyer@example.test" });
  db.order_cases.findFirst.mockResolvedValue({
    refundStatus: "refunded",
    decisionOutcome: "full_refund",
    decidedAt: "2026-12-11T10:00:00.000Z",
    reasonCode: "not_received",
  });
});

it("carries the case's refund state to the admin", async () => {
  const { res, next } = await run("admin");
  expect(next).not.toHaveBeenCalled();
  expect(res.json.mock.calls[0][0].order.refundCaseStatus).toBe("refunded");
});

it("reads the case for the admin, and asks for the four fields it already asked for", async () => {
  await run("admin");
  expect(db.order_cases.findFirst).toHaveBeenCalledWith({
    where: { orderId: oid },
    orderBy: { openedAt: "desc" },
    select: { refundStatus: true, decisionOutcome: true, decidedAt: true, reasonCode: true },
  });
});

it("sends nothing of the case's decision, reason or figures with it", async () => {
  const { res } = await run("admin");
  const order = res.json.mock.calls[0][0].order;
  expect(order).not.toHaveProperty("caseDecision");
  expect(order).not.toHaveProperty("refundFailed");
  expect(order).not.toHaveProperty("reasonCode");
});

it("carries no case field at all to the seller", async () => {
  const { res } = await run("seller");
  expect(res.json.mock.calls[0][0].order).not.toHaveProperty("refundCaseStatus");
  expect(db.order_cases.findFirst).not.toHaveBeenCalled();
});

it("says null rather than staying silent when the order has no case", async () => {
  db.order_cases.findFirst.mockResolvedValue(null);
  const { res } = await run("admin");
  // Null, not absent: the card reads "no case spoke" and "the case could not be read" the
  // same way, and neither may be rendered as the case saying nothing happened.
  expect(res.json.mock.calls[0][0].order.refundCaseStatus).toBeNull();
});
