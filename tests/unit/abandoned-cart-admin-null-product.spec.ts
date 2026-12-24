// The admin abandoned-carts list reads item.product.id / .title / .images with no
// null check (buildCartForUser, abandoned-cart.service.ts). A hard-deleted
// product leaves the relation null, and the page threw for every buyer until the
// cart line was cleared. The email path was already safe because it filters with
// withProductNotDeleted; the admin list was not, and the weekly sweep is now the
// only cleaner of those rows, so its cadence would have bounded a visible 500 on
// the admin screen. loadCartsFor now skips a line whose product is gone, which
// decouples the list from the sweep.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    cart_items: { groupBy: jest.fn(), findMany: jest.fn() },
    users: { findMany: jest.fn() },
    orders: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { getAbandonedCartsPage } from "../../apps/product-service/src/services/abandoned-cart.service";

const db = prisma as any;
const now = new Date("2026-12-06T00:00:00Z");

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findMany.mockResolvedValue([]);
  db.cart_items.groupBy.mockResolvedValue([
    { userId: "u1", _count: { _all: 2 }, _max: { updatedAt: now } },
    { userId: "u2", _count: { _all: 1 }, _max: { updatedAt: now } },
  ]);
  db.users.findMany.mockResolvedValue([
    { id: "u1", email: "one@example.com", name: "One" },
    { id: "u2", email: "two@example.com", name: "Two" },
  ]);
  db.cart_items.findMany.mockResolvedValue([
    {
      userId: "u1",
      quantity: 2,
      updatedAt: now,
      product: { id: "p1", title: "Kettle", images: [], regular_price: 100, sale_price: 90 },
    },
    { userId: "u1", quantity: 1, updatedAt: now, product: null }, // product hard-deleted
    { userId: "u2", quantity: 1, updatedAt: now, product: null }, // the whole cart is dead
  ]);
});

const page = () =>
  getAbandonedCartsPage({ hoursThreshold: 24, page: 1, limit: 10, search: "", filter: "all" } as any);

describe("the admin abandoned-carts list with a hard-deleted product", () => {
  it("renders the list instead of throwing, and keeps the buyer whose other line is alive", async () => {
    const result = await page();

    expect(result.carts.map((cart: any) => cart.userId)).toEqual(["u1"]);
    expect(result.carts[0].cartItems.map((item: any) => item.id)).toEqual(["p1"]);
    expect(result.carts[0].totalAmount).toBe(180);
  });

  it("drops a buyer whose every line points at a deleted product", async () => {
    const result = await page();

    expect(result.carts.some((cart: any) => cart.userId === "u2")).toBe(false);
    // The scan still counts both buyers; only the rendering drops the empty cart.
    expect(result.totalItems).toBe(2);
  });
});
