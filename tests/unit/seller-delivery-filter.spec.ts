// The seller order list's delivery filter.
//
// Row 46 of the merged audit: the filter accepted "Processing", which no order
// has ever held, and silently dropped "Ordered" and "Cancelled", so choosing one
// of them returned the unfiltered list - a wrong answer that looks like a right
// one. These tests pin the accepted set to the words an order can hold, and pin
// that an unknown word is refused instead of ignored.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    orders: { findMany: jest.fn(), count: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { DELIVERY_STATUSES } from "@packages/utils/delivery-status";
import { getSellerOrders } from "../../apps/order-service/src/controllers/order/orders";

const db = prisma as any;

const makeRes = () => {
  const res: any = { statusCode: 0, body: undefined };
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((body: any) => {
    res.body = body;
    return res;
  });
  return res;
};

const call = async (query: Record<string, string> = {}) => {
  const req: any = { seller: { id: "seller-1" }, query: { page: "1", limit: "10", ...query } };
  const res = makeRes();
  const next = jest.fn();
  await getSellerOrders(req, res, next);
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.orders.findMany.mockResolvedValue([]);
  db.orders.count.mockResolvedValue(0);
});

describe("getSellerOrders delivery filter", () => {
  it("offers exactly the delivery words an order can hold, and never Processing", () => {
    expect(DELIVERY_STATUSES).toEqual([
      "Ordered",
      "Packed",
      "Shipped",
      "Out for Delivery",
      "Delivered",
      "Cancelled",
    ]);
    expect(DELIVERY_STATUSES).not.toContain("Processing");
  });

  it.each(DELIVERY_STATUSES.map((status) => [status]))(
    "filters on %s, the way the screen offers it",
    async (status) => {
      const { res, next } = await call({ deliveryStatus: status });

      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(200);
      expect(db.orders.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ deliveryStatus: status }) }),
      );
      expect(db.orders.count).toHaveBeenCalledWith({
        where: expect.objectContaining({ deliveryStatus: status }),
      });
    },
  );

  it("filters on Ordered, which every new order holds and the old list dropped", async () => {
    await call({ deliveryStatus: "Ordered" });

    const where = db.orders.findMany.mock.calls[0][0].where;
    expect(where.deliveryStatus).toBe("Ordered");
  });

  it("refuses an unknown delivery status instead of returning the unfiltered list", async () => {
    const { res, next } = await call({ deliveryStatus: "Processing" });

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toContain('Unknown deliveryStatus "Processing"');
    expect(res.body.message).toContain("Ordered");
    // Nothing was read: an ignored filter and an empty result must not look the same.
    expect(db.orders.findMany).not.toHaveBeenCalled();
    expect(db.orders.count).not.toHaveBeenCalled();
  });

  it("applies no delivery clause for all, and still reads the list", async () => {
    const { res } = await call({ deliveryStatus: "all" });

    expect(res.statusCode).toBe(200);
    const where = db.orders.findMany.mock.calls[0][0].where;
    expect(where).not.toHaveProperty("deliveryStatus");
  });

  it("applies no delivery clause when the parameter is absent", async () => {
    await call();

    const where = db.orders.findMany.mock.calls[0][0].where;
    expect(where).not.toHaveProperty("deliveryStatus");
  });
});
