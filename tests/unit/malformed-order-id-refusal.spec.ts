// A caller-supplied order id reaches a raw both-types match, which builds `$in: [{ $oid: id }, id]`.
// A non-24-hex id is not a refusal at that point - it is a driver parse error - so each route that
// hands a caller's id to the reader validates the shape first. Three do: getOrderDetails,
// updateDeliveryStatus and cancelOrder. Nothing pinned any of them: no spec named the guard, none
// passed a malformed id to the three, and removing any one of them left every suite green.
//
// So this is the standing check the row asks for, one table over the three routes, and it asserts
// two things rather than one:
//
// 1. a malformed id is a 404 (`next(new NotFoundError(...))`, which is the shape those three use -
//    #1841's getCase check answers 400 and is not this family), not a 500 from the driver;
// 2. neither read happens - `orders.findUnique` and `order_events.aggregateRaw` are not called -
//    which is what pins "refused before the read" rather than "eventually refused".
//
// Each route also has a valid-id control, because a guard that refused everything would satisfy the
// first half and take the routes away from every caller.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn(), eval: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    order_events: { findMany: jest.fn(async () => []), aggregateRaw: jest.fn(async () => []) },
    orders: { findUnique: jest.fn(async () => null), findFirst: jest.fn(async () => null), update: jest.fn(), updateMany: jest.fn() },
    order_cases: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null), count: jest.fn(async () => 0) },
    address: { findUnique: jest.fn(async () => null) },
    discount_codes: { findUnique: jest.fn(async () => null) },
    products: { findMany: jest.fn(async () => []) },
    users: { findUnique: jest.fn(async () => null) },
    shops: { findUnique: jest.fn(async () => null) },
    ledger_entries: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
    $transaction: jest.fn(async (fn: any) => fn(undefined as any)),
  },
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() }, charges: { retrieve: jest.fn() }, refunds: { list: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error { couponCode = ""; orderId = ""; reason = "cap"; },
}));

import prisma from "@packages/libs/prisma";
import {
  getOrderDetails,
  updateDeliveryStatus,
  cancelOrder,
} from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const oid = "64b7f0f0f0f0f0f0f0f0f0f0";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

type Route = {
  name: string;
  /** What the route is handed, with the id under the key that route reads it from. */
  request: (id: string) => any;
};

const ROUTES: Route[] = [
  { name: "getOrderDetails", request: (id) => ({ params: { id }, user: { id: "user-1" }, role: "user" }) },
  {
    name: "updateDeliveryStatus",
    // As an admin, because that is the arm that reads the order directly: the seller arm looks the
    // shop up first, and the control below is about the order read the guard protects.
    request: (id) => ({ params: { orderId: id }, body: { deliveryStatus: "Shipped" }, role: "admin", user: { id: "user-1" } }),
  },
  { name: "cancelOrder", request: (id) => ({ params: { orderId: id }, body: {}, user: { id: "user-1" } }) },
];

const HANDLERS: Record<string, (req: any, res: any, next: any) => any> = {
  getOrderDetails,
  updateDeliveryStatus,
  cancelOrder,
};

const call = async (route: Route, id: string) => {
  const res = makeRes();
  const next = jest.fn();
  await HANDLERS[route.name](route.request(id), res as any, next);
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe.each(ROUTES)("$name refuses a caller-supplied id that is not 24 hex", (route) => {
  it("answers a not-found, not a driver error", async () => {
    const { next } = await call(route, "nope");

    expect(next).toHaveBeenCalledTimes(1);
    const error = next.mock.calls[0][0];
    expect(error?.statusCode).toBe(404);
    expect(error?.statusCode).not.toBe(500);
  });

  it("refuses before either read", async () => {
    await call(route, "nope");

    expect(db.orders.findUnique).not.toHaveBeenCalled();
    // The raw both-types match, which is the read that cannot parse a non-hex id.
    expect(db.order_events.aggregateRaw).not.toHaveBeenCalled();
    expect(db.order_events.findMany).not.toHaveBeenCalled();
  });

  it("lets a 24-hex id through to the read", async () => {
    // The control: a guard that refused everything would satisfy both cases above and take the
    // route away from every caller.
    await call(route, oid);

    expect(db.orders.findUnique).toHaveBeenCalled();
  });
});
