// Seller delivery updates: a cancelled order cannot be moved on, and a cancel that lands mid-update wins.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    orders: { findFirst: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import prisma from "@packages/libs/prisma";
import { updateDeliveryStatus } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const oid = "64b7f0f0f0f0f0f0f0f0f0f0";
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
const run = async (order: any, claimCount = 1) => {
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.orders.findFirst.mockResolvedValue(order);
  db.orders.updateMany.mockResolvedValue({ count: claimCount });
  db.orders.findUnique.mockResolvedValue({ ...order, deliveryStatus: "Packed" });
  const res = makeRes();
  const next = jest.fn();
  await updateDeliveryStatus({ params: { orderId: oid }, body: { deliveryStatus: "Packed" }, seller: { id: "s1" } } as any, res, next);
  return { res, next };
};

beforeEach(() => jest.clearAllMocks());

it("updates a live order", async () => {
  const { res } = await run({ id: oid, status: "Paid", deliveryStatus: "Ordered", paymentMethod: "Credit Card" });
  expect(res.status).toHaveBeenCalledWith(200);
  expect(db.orders.updateMany.mock.calls[0][0].where).toEqual({ id: oid, status: "Paid" });
});

it("refuses to move a cancelled order on", async () => {
  const { res, next } = await run({ id: oid, status: "Cancelled", deliveryStatus: "Cancelled", paymentMethod: "Credit Card" });
  expect(next).toHaveBeenCalled();
  expect(res.status).not.toHaveBeenCalled();
  expect(db.orders.updateMany).not.toHaveBeenCalled();
});

it("answers 409 when the order changed between the read and the write", async () => {
  const { res } = await run({ id: oid, status: "Paid", deliveryStatus: "Ordered", paymentMethod: "Credit Card" }, 0);
  expect(res.status).toHaveBeenCalledWith(409);
});
