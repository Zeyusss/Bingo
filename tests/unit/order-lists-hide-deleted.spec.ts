// Soft-deleted orders: the lifecycle cron retires abandoned ones, and no list
// should show them. cancelOrder and the analytics queries already filter, so
// this is the same rule applied where it was missing.
jest.mock("stripe", () => ({
  __esModule: true,
  default: class Stripe {
    constructor() {}
  },
}));

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn(), count: jest.fn() },
    products: { findMany: jest.fn() },
  },
}));

jest.mock("@packages/error-handler", () => ({
  NotFoundError: class NotFoundError extends Error {},
  ValidationError: class ValidationError extends Error {},
  AuthError: class AuthError extends Error {},
}));

import prisma from "@packages/libs/prisma";
import {
  getAdminOrders,
  getRecentOrders,
  getUserOrders,
} from "../../apps/order-service/src/controllers/order/orders";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findMany.mockResolvedValue([]);
  db.orders.count.mockResolvedValue(0);
  db.products.findMany.mockResolvedValue([]);
});

describe("order lists leave soft-deleted orders out", () => {
  it("getUserOrders", async () => {
    await getUserOrders({ user: { id: "user-1" }, query: {} } as any, makeRes(), jest.fn());

    // The owner column moved inside `AND` when the read started naming both types it can hold,
    // so the premise travels with it: the list is still scoped to the caller and still hides
    // soft-deleted rows, and the arm that carries the caller's id is asserted by name.
    expect(db.orders.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { isDeleted: false, AND: [{ userId: "user-1" }] },
      }),
    );
  });

  it("getRecentOrders, which had no where clause at all", async () => {
    await getRecentOrders({ query: {} } as any, makeRes(), jest.fn());

    expect(db.orders.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { isDeleted: false } }),
    );
  });

  it("getAdminOrders filters the page and the count the same way", async () => {
    await getAdminOrders({ query: {} } as any, makeRes(), jest.fn());

    expect(db.orders.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { isDeleted: false } }),
    );
    expect(db.orders.count).toHaveBeenCalledWith({ where: { isDeleted: false } });
  });
});
