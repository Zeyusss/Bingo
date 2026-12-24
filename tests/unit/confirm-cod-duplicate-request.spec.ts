// Cash on delivery refuses a second confirm in two places: a session with no
// order still pending (the sequential repeat) and a claim that matched nothing
// (the double click that read the same pending row twice). Neither had a test
// that sends the request twice, so this does, and it says which refusal answered
// which shape rather than accepting either.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn(), updateMany: jest.fn() },
    products: { updateMany: jest.fn() },
    stock_reservations: {
      count: jest.fn().mockResolvedValue(0),
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    users: { findUnique: jest.fn() },
  },
}));
jest.mock("../../apps/order-service/src/utils/resolve-cart-pricing", () => ({
  revalidateSessionTotal: jest.fn().mockResolvedValue(undefined),
  resolveCartFromDb: jest.fn(),
  PriceChangedError: class PriceChangedError extends Error {},
}));
const completeOrders = jest.fn();
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  completeOrders: (...a: any[]) => completeOrders(...a),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error {},
}));

import prisma from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import { confirmCashOnDelivery } from "../../apps/order-service/src/controllers/order/checkout";
import { MONEY_REFUSALS } from "@packages/utils/money-refusal-copy";

const db = prisma as any;
const cache = redis as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const pendingOrder = {
  id: "o1",
  total: 300,
  status: "pending_payment",
  sessionId: "session-1",
  userId: "user-1",
  items: [{ productId: "p1", quantity: 1 }],
  shop: { sellerId: "seller-1", sellers: { isBlocked: false, isDeleted: false } },
};

// The session is read from the cache on every call, as the route does.
const confirm = async () => {
  cache.get.mockResolvedValue(
    JSON.stringify({ userId: "user-1", shippingAddressId: "addr-1", cart: [] }),
  );
  const res = makeRes();
  const next = jest.fn();
  await confirmCashOnDelivery(
    { user: { id: "user-1" }, body: { sessionId: "session-1" } } as any,
    res,
    next,
  );
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.products.updateMany.mockResolvedValue({ count: 1 });
});

it("places the order once and refuses the second request for the same session", async () => {
  // The order stops being pending_payment once the first request places it, so
  // the second request finds nothing to place.
  let placed = false;
  db.orders.findMany.mockImplementation(async () => (placed ? [] : [pendingOrder]));
  completeOrders.mockImplementation(async () => {
    placed = true;
    return [pendingOrder];
  });

  const first = await confirm();
  expect(first.res.status).toHaveBeenCalledWith(201);
  expect(completeOrders).toHaveBeenCalledTimes(1);

  const second = await confirm();

  // The sequential repeat is answered by the empty read, not by the claim.
  expect(second.res.status).toHaveBeenCalledWith(404);
  expect(second.res.json).toHaveBeenCalledWith(
    expect.objectContaining({ message: MONEY_REFUSALS.checkoutNoOrderToPlace }),
  );
  expect(completeOrders).toHaveBeenCalledTimes(1);
});

it("refuses the second of two requests that both read the same pending order", async () => {
  // A double click: both requests read the order before either claims it, and
  // the loser's claim matches nothing. This is the refusal that exists for the
  // race, and the one no test ever reached.
  db.orders.findMany.mockResolvedValue([pendingOrder]);
  completeOrders.mockResolvedValueOnce([pendingOrder]).mockResolvedValueOnce([]);

  const first = await confirm();
  expect(first.res.status).toHaveBeenCalledWith(201);

  const second = await confirm();

  expect(second.res.status).toHaveBeenCalledWith(409);
  expect(second.res.json).toHaveBeenCalledWith(
    expect.objectContaining({ message: "This order was already placed." }),
  );
  // Nothing is confirmed twice: no second set of order ids, no second 201.
  expect(second.res.status).not.toHaveBeenCalledWith(201);
});
