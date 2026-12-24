// The admin abandoned-carts page shows a "Total Carts" card from /stats and a
// "Abandoned Carts (N)" title and list from /all. The card counted carts through
// getAbandonedCarts (active, in-stock products only, buyers with a live order
// left out); the list counted through a groupBy with neither rule, so the two
// disagreed for the same window. Both now read one definition of an abandoned
// line and of a buyer who still has a live order.
//
// The prisma mock is a small in-memory store that applies the `where` the
// service sends (updatedAt.lt, userId.in, product status/stock), so the counts
// come from the real queries rather than from canned answers.
type Item = { userId: string; updatedAt: Date; product: any | null; quantity: number };
const store: { items: Item[]; orders: any[]; users: any[] } = { items: [], orders: [], users: [] };

const productOk = (product: any, where: any) =>
  !where ||
  (product &&
    (where.status === undefined || product.status === where.status) &&
    (where.stock?.gt === undefined || product.stock > where.stock.gt));

const lineOk = (item: Item, where: any) =>
  (!where.updatedAt?.lt || item.updatedAt < where.updatedAt.lt) &&
  (!where.userId?.in || where.userId.in.includes(item.userId)) &&
  productOk(item.product, where.product);

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    cart_items: {
      groupBy: jest.fn(async ({ where }: any) => {
        const by = new Map<string, { n: number; max: Date }>();
        for (const item of store.items.filter((i) => lineOk(i, where))) {
          const cur = by.get(item.userId);
          by.set(item.userId, {
            n: (cur?.n ?? 0) + 1,
            max: cur && cur.max > item.updatedAt ? cur.max : item.updatedAt,
          });
        }
        return [...by].map(([userId, v]) => ({
          userId,
          _count: { _all: v.n },
          _max: { updatedAt: v.max },
        }));
      }),
      findMany: jest.fn(async ({ where }: any) =>
        store.items.filter((i) => lineOk(i, where)),
      ),
    },
    users: {
      findMany: jest.fn(async ({ where }: any) =>
        store.users.filter((u) => where.id.in.includes(u.id)),
      ),
      findUnique: jest.fn(async ({ where }: any) =>
        store.users.find((u) => u.id === where.id) ?? null,
      ),
    },
    orders: {
      // The read now scopes the owner column inside `AND`, because the column holds both an
      // ObjectId and a plain string and the scope names both arms. The fake reads the filter from
      // whichever place the scope put it, so it still answers the same question: does this buyer
      // have a live order since the window opened.
      aggregateRaw: jest.fn(async () => []),
      findMany: jest.fn(async ({ where }: any) => {
        const arms = (where.AND ?? []).map((arm: any) => arm.userId ?? arm.OR?.[0]?.userId);
        const userIdFilter = where.userId ?? arms.find(Boolean);
        return store.orders.filter((o) => userIdFilter.in.includes(o.userId));
      }),
    },
    abandoned_carts: {
      aggregate: jest.fn(async () => ({ _sum: { emailCount: 0 } })),
      findMany: jest.fn(async () => []),
    },
  },
}));

import {
  getAbandonedCartsPage,
  getAbandonedCartStats,
} from "../../apps/product-service/src/services/abandoned-cart.service";

const old = new Date(Date.now() - 48 * 3600 * 1000);
const live = { id: "p", title: "Kettle", images: [], regular_price: 100, sale_price: null };

beforeEach(() => {
  store.users = ["u1", "u2", "u3", "u4"].map((id) => ({ id, email: `${id}@x.test`, name: id }));
  store.items = [
    { userId: "u1", updatedAt: old, quantity: 1, product: { ...live, status: "Active", stock: 5 } },
    // out of stock: nothing to remind this buyer about
    { userId: "u2", updatedAt: old, quantity: 1, product: { ...live, status: "Active", stock: 0 } },
    // unpublished
    { userId: "u3", updatedAt: old, quantity: 1, product: { ...live, status: "Draft", stock: 5 } },
    // active stock, but the buyer has a live order since
    { userId: "u4", updatedAt: old, quantity: 1, product: { ...live, status: "Active", stock: 5 } },
  ];
  store.orders = [{ userId: "u4" }];
  // An actionable cart whose buyer's account is gone: the sweep skips it, so
  // the card did, and the list used to count it anyway.
  store.items.push({
    userId: "u5",
    updatedAt: old,
    quantity: 1,
    product: { ...live, status: "Active", stock: 5 },
  });
});

it("the header count equals the list length for the same window", async () => {
  const stats = await getAbandonedCartStats(24);
  const list = await getAbandonedCartsPage({ hoursThreshold: 24, page: 1, limit: 50 });

  expect(list.carts.map((cart) => cart.userId)).toEqual(["u1"]);
  expect(list.totalItems).toBe(list.carts.length);
  expect(stats.totalAbandonedCarts).toBe(list.carts.length);
  expect(stats.totalAbandonedValue).toBe(
    list.carts.reduce((sum, cart) => sum + cart.totalAmount, 0),
  );
});

it("counts a buyer with no account the same way on both sides", async () => {
  const stats = await getAbandonedCartStats(24);
  const list = await getAbandonedCartsPage({ hoursThreshold: 24, page: 1, limit: 50 });

  expect(list.carts.some((cart) => cart.userId === "u5")).toBe(false);
  expect(list.totalItems).toBe(stats.totalAbandonedCarts);
});

it("reports how many carts were left out, and why", async () => {
  const list = await getAbandonedCartsPage({ hoursThreshold: 24, page: 1, limit: 50 });

  expect(list.excluded).toEqual({
    total: 4,
    outOfStock: 1,
    unpublishedProduct: 1,
    alreadyOrdered: 1,
    accountMissing: 1,
  });
});
