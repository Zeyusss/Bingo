// The route-guard checker proves a constructEvent call is present in the
// create-order handler. This is the test that shows the call is honored: when
// Stripe's verification throws, the handler answers 400 and writes nothing.
// Every other spec mocks constructEvent to succeed, so the rejection path was
// never exercised.
const constructEvent = jest.fn();

jest.mock("stripe", () => {
  return class StripeMock {
    webhooks = { constructEvent };
  };
}, { virtual: true });

const redisMock = { get: jest.fn(), del: jest.fn(), set: jest.fn() };
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: redisMock }));

// The row store is the shared double, seeded with nothing and left empty: a rejected
// delivery must reach no model and open no transaction, and the double's journal is the
// record of both. The Proxy this replaces recorded the same thing by hand and answered
// every call with null, so a path that did reach the database was recorded but not refused.
jest.mock("@packages/libs/prisma", () => {
  const client: any = {};
  return { __esModule: true, default: client, prisma: client };
});

jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: jest.fn(),
  refundAlreadyIssued: jest.fn(),
}));
jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({ releaseReservation: jest.fn() }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import prismaMock from "@packages/libs/prisma";
import { createOrder } from "../../apps/order-service/src/controllers/order";
import { prismaDouble } from "../helpers/prisma-double";

const SCHEMA = {
  orders: [
    "id", "stateVersion", "shopId", "userId", "total", "status", "sessionId", "paymentIntentId",
    "paymentMethod", "refundStatus", "refundedMinor", "refundSettledMinor", "isDeleted", "deletedAt",
    "createdAt", "updatedAt",
  ],
  users: ["id", "name", "email", "role", "isDeleted"],
  shops: ["id", "name", "slug", "isDeleted"],
  order_items: ["id", "orderId", "productId", "quantity", "price"],
  products: ["id", "name", "stock", "sale_price", "regular_price", "shopId"],
  notifications: ["id", "receiverId", "title", "message", "createdAt"],
};

let double: ReturnType<typeof prismaDouble>;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

describe("create-order webhook signature", () => {
  beforeEach(() => {
    double = prismaDouble(SCHEMA, { orders: [], users: [], shops: [], order_items: [], products: [] });
    for (const key of Object.keys(prismaMock as any)) delete (prismaMock as any)[key];
    Object.assign(prismaMock as any, double.client);
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("answers 400 and writes nothing when constructEvent throws", async () => {
    constructEvent.mockImplementation(() => {
      throw new Error("No signatures found matching the expected signature for payload");
    });
    const res = makeRes();
    const next = jest.fn();

    await createOrder({ headers: { "stripe-signature": "forged" }, rawBody: "{}" } as any, res, next);

    expect(constructEvent).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.send).toHaveBeenCalledWith("Webhook Error: invalid signature");
    expect(double.calls).toEqual([]);
    expect(redisMock.set).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it("answers 400 before verifying when the signature header is missing", async () => {
    const res = makeRes();
    await createOrder({ headers: {}, rawBody: "{}" } as any, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(400);
    expect(constructEvent).not.toHaveBeenCalled();
    expect(double.calls).toEqual([]);
  });
});
