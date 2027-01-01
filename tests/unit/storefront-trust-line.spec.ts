// The storefront's trust line, as a payload rather than a page.
//
// Zeyad asked for a buyer-facing line - delivered orders and a resolved-without-a-case rate - with a
// minimum-volume floor below which it does not render at all. The floor is the part that matters: a
// shop with two orders and one case would otherwise publish 50% and be punished for being new. Below
// the floor NOTHING is published, so no screen can print a percentage over two orders by accident.
//
// The decision lives where the ladder is decided and the payload carries it, so the page that renders
// it later has no arithmetic of its own: a page that derived its own rate would print a number the
// money does not follow.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findFirst: jest.fn(), findUnique: jest.fn() },
    followers: { count: jest.fn(async () => 0) },
    products: { count: jest.fn(async () => 0) },
    orders: { aggregateRaw: jest.fn(async () => []) },
    order_cases: { aggregateRaw: jest.fn(async () => []) },
    site_config: { findFirst: jest.fn(async () => null) },
  },
}));

import prisma from "@packages/libs/prisma";
import { getSellerInfo } from "../../apps/seller-service/src/controllers/seller/shop";
import { STOREFRONT_TRUST_FLOOR_DELIVERED_ORDERS } from "@packages/utils/trust-ladder";

const db = prisma as any;
const SHOP_ID = "0123456789abcdef01234567";

beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findFirst.mockResolvedValue({
    id: SHOP_ID,
    name: "The shop",
    slug: "the-shop",
    reviews: [],
    avatar: null,
    coverBanner: null,
  });
  db.shops.findUnique.mockResolvedValue({
    id: SHOP_ID,
    sellers: { createdAt: new Date(Date.now() - 400 * 24 * 60 * 60 * 1000) },
  });
  db.orders.aggregateRaw.mockResolvedValue([]);
  db.order_cases.aggregateRaw.mockResolvedValue([]);
});

const read = async () => {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  await getSellerInfo({ params: { id: SHOP_ID } } as any, res, jest.fn());
  return res.json.mock.calls[0][0];
};

it("publishes the window's delivered orders and the share resolved without a case", async () => {
  const delivered = 40;
  db.orders.aggregateRaw.mockResolvedValue([{ _id: SHOP_ID, all: 400, inWindow: delivered }]);
  db.order_cases.aggregateRaw.mockResolvedValue([{ n: 2 }]);

  const body = await read();

  expect(body.trust.publish).toBe(true);
  // The window's count, not the lifetime one: it is the denominator of the rate beside it.
  expect(body.trust.deliveredOrders).toBe(delivered);
  expect(body.trust.resolvedWithoutCaseBps).toBe(9500);
  expect(body.trust.windowDays).toBe(90);
  expect(body.trust.floorDeliveredOrders).toBe(STOREFRONT_TRUST_FLOOR_DELIVERED_ORDERS);
});

it("publishes nothing below the floor, not even the count", async () => {
  db.orders.aggregateRaw.mockResolvedValue([{ _id: SHOP_ID, all: 2, inWindow: 2 }]);
  db.order_cases.aggregateRaw.mockResolvedValue([{ n: 1 }]);

  const body = await read();

  expect(body.trust.publish).toBe(false);
  expect(body.trust.deliveredOrders).toBeNull();
  expect(body.trust.resolvedWithoutCaseBps).toBeNull();
  // The floor travels with the silence, so a page can explain it rather than guess at it.
  expect(body.trust.floorDeliveredOrders).toBe(STOREFRONT_TRUST_FLOOR_DELIVERED_ORDERS);
});

it("publishes nothing when the shop's record cannot be read", async () => {
  // A failed read is not evidence of a good record: the line is a claim about a shop, and the safe
  // direction for a claim is to make none.
  db.orders.aggregateRaw.mockRejectedValue(new Error("mongo is down"));

  const body = await read();

  expect(body.trust.publish).toBe(false);
  expect(body.trust.resolvedWithoutCaseBps).toBeNull();
});
