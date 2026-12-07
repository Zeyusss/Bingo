// Row 296. The seller abandonment card loaded every order for the shop with
// `include: { items: true }` and added the line items up in JS. Row 271 removed
// the thirty-day cap that read had been getting by accident from its
// `isDeleted: false` filter, so it pulled a shop's whole history, documents and
// all, on every dashboard visit.
//
// The controller now asks the database for the same sums through an aggregation
// pipeline and drains the cursor. What this spec pins is that the two agree: the
// expected numbers below are computed the old way, by reducing the seeded orders
// and their items, and compared with what the pipeline answers. The pipeline goes
// through `orders.aggregateRaw`, so the engine returns the whole grouped result in
// one answer and there is no cursor to drain.
jest.mock("@packages/libs/prisma", () => {
  const { fakePrisma } = require("./support/fake-order-aggregate");
  return { __esModule: true, default: fakePrisma };
});

import prisma from "@packages/libs/prisma";
import { getSellerAbandonmentAnalytics } from "../../apps/order-service/src/controllers/order/analytics";
import { reset, state, FakeItem, FakeOrder } from "./support/fake-order-aggregate";

const PRODUCTS = ["p-1", "p-2", "p-3", "p-4", "p-5", "p-6"];

// Minimal documents for the single-case tests below.
const order = (id: string, status: string, isDeleted?: boolean): FakeOrder => ({
  id,
  shopId: "shop-1",
  status,
  ...(isDeleted === undefined ? {} : { isDeleted }),
});

const item = (orderId: string, productId: string, quantity: number, price: number): FakeItem => ({
  orderId,
  productId,
  quantity,
  price,
});

const seed = () => {
  const orders: FakeOrder[] = [];
  const items: FakeItem[] = [];

  // Eight paid orders and six abandoned ones, spread over six products with
  // two-decimal prices, so a rounding difference would show up rather than hide
  // in integers.
  const prices = [10, 12.5, 20, 5, 8, 2.5];

  for (let i = 0; i < 8; i += 1) {
    const id = `paid-${i}`;
    orders.push({ id, shopId: "shop-1", status: "Paid", isDeleted: false });
    const productId = PRODUCTS[i % PRODUCTS.length];
    items.push({ orderId: id, productId, quantity: (i % 3) + 1, price: prices[i % prices.length] });
    if (i % 2 === 0) {
      // A second line on half the orders, so a product's money is the sum of
      // several lines rather than one.
      const second = PRODUCTS[(i + 2) % PRODUCTS.length];
      items.push({ orderId: id, productId: second, quantity: 1, price: prices[(i + 1) % prices.length] });
    }
  }

  for (let i = 0; i < 6; i += 1) {
    const id = `abandoned-${i}`;
    // Half of them carry the soft delete the cleanup job writes.
    orders.push({
      id,
      shopId: "shop-1",
      status: "abandoned",
      ...(i % 2 === 0 ? { isDeleted: true } : {}),
    });
    const productId = PRODUCTS[(i + 3) % PRODUCTS.length];
    items.push({ orderId: id, productId, quantity: (i % 2) + 1, price: prices[(i + 4) % prices.length] });
  }

  state.orders = orders;
  state.items = items;
  state.products = PRODUCTS.map((id) => ({ id, title: `Product ${id}` }));
};

// What the old read produced: every line of every matching order, added up in
// the process.
const reduceTheOldWay = () => {
  const paid = state.orders.filter((order) => order.status === "Paid" && order.isDeleted === false);
  const abandoned = state.orders.filter((order) => order.status === "abandoned");
  const rows = new Map<string, { paid: number; abandoned: number; earned: number; lost: number }>();

  const rowFor = (productId: string) => {
    if (!rows.has(productId)) rows.set(productId, { paid: 0, abandoned: 0, earned: 0, lost: 0 });
    return rows.get(productId)!;
  };

  const linesOf = (orderId: string) => state.items.filter((item) => item.orderId === orderId);

  for (const order of paid) {
    for (const line of linesOf(order.id)) {
      const row = rowFor(line.productId);
      row.paid += line.quantity;
      row.earned += line.price * line.quantity;
    }
  }

  for (const order of abandoned) {
    for (const line of linesOf(order.id)) {
      const row = rowFor(line.productId);
      row.abandoned += line.quantity;
      row.lost += line.price * line.quantity;
    }
  }

  return { rows, paidOrders: paid.length, abandonedOrders: abandoned.length };
};

const call = async () => {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  await getSellerAbandonmentAnalytics({ seller: { id: "seller-1" } }, res, next);
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  return res.json.mock.calls[0][0];
};

beforeEach(() => {
  reset();
  seed();
  // Nothing to tune here: the whole grouped result arrives in one answer, which
  // is the point of `aggregateRaw`.
});

it("reports the same per-product figures the row-loading read produced", async () => {
  const expected = reduceTheOldWay();

  const body = await call();

  expect(state.aggregateRawCalled).toBe(2);
  expect(body.products).toHaveLength(expected.rows.size);

  for (const [productId, want] of expected.rows) {
    const got = body.products.find((row: any) => row.productId === productId);
    expect(got).toBeDefined();
    expect(got.paidCount).toBe(want.paid);
    expect(got.abandonedCount).toBe(want.abandoned);
    expect(got.revenueEarned).toBeCloseTo(want.earned, 2);
    expect(got.revenueLost).toBeCloseTo(want.lost, 2);
  }

  const earned = [...expected.rows.values()].reduce((sum, row) => sum + Math.round(row.earned * 100) / 100, 0);
  const lost = [...expected.rows.values()].reduce((sum, row) => sum + Math.round(row.lost * 100) / 100, 0);
  expect(body.totalRevenueEarned).toBeCloseTo(earned, 2);
  expect(body.totalRevenueLost).toBeCloseTo(lost, 2);
});

it("asks the database once per read and gets the whole grouped result back", async () => {
  const body = await call();

  // Two reads: the paid side and the abandoned side. `aggregateRaw` runs the
  // pipeline through the engine, which drains its own cursor, so there is no
  // batch to follow and no id to hand back.
  expect(state.aggregateRawCalled).toBe(2);
  expect(body.products.map((row: any) => row.productId).sort()).toEqual([...PRODUCTS].sort());
});

it("counts the conversion rate over orders, not products", async () => {
  const expected = reduceTheOldWay();

  const body = await call();

  expect(body.overallConversionRate).toBe(
    Math.round((expected.paidOrders / (expected.paidOrders + expected.abandonedOrders)) * 100),
  );
});

it("asks for the paid orders not-deleted and the abandoned orders regardless", async () => {
  await call();

  const matches = state.commands
    .filter((command) => command.aggregateRaw)
    .map((command) => command.aggregateRaw[0].$match);

  expect(matches).toHaveLength(2);
  expect(matches).toContainEqual({ shopId: { $oid: "shop-1" }, status: "Paid", isDeleted: false });
  expect(matches).toContainEqual({ shopId: { $oid: "shop-1" }, status: "abandoned" });
});

it("loads no order documents at all", async () => {
  await call();

  // The whole point of the row: the shop's order history is summed by the database,
  // not loaded. The one document read left is the refund deduction (row 416), and it
  // may only ask for orders that could have been refunded - every findMany must
  // carry the refund OR, so a plain "all this shop's orders" read fails here.
  for (const where of state.findManyWheres) {
    expect(Array.isArray(where.OR)).toBe(true);
    expect(where.OR.length).toBeGreaterThan(0);
  }
  expect((prisma as any).$runCommandRaw).toBeUndefined();
});

// ─── The ways this could answer 200 with zeros ───────────────────────────────
// Muse's read of #590. Every one of these is a silent-zero path: the handler
// would return success with no revenue on a dashboard, which is worse than an
// error. Each asserts the failure is loud instead.

const callExpectingFailure = async () => {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  await getSellerAbandonmentAnalytics({ seller: { id: "seller-1" } }, res, next);
  return { res, next };
};

it("groups on the ObjectId shape the driver returns, not on a plain string", async () => {
  // order_items.productId is @db.ObjectId, so the group _id comes back as
  // extended JSON. The fake answers that shape; the products here are keyed by
  // plain id, so a comparison that assumed a string would drop every row.
  state.orders = [order("paid-1", "Paid", false), order("abandoned-1", "abandoned", true)];
  state.items = [item("paid-1", "p-1", 2, 50), item("abandoned-1", "p-1", 1, 50)];

  const body = await call();

  expect(body.products).toHaveLength(1);
  expect(body.products[0]).toEqual(
    expect.objectContaining({ productId: "p-1", paidCount: 2, abandonedCount: 1, revenueEarned: 100 }),
  );
  expect(body.totalRevenueEarned).toBe(100);
});

it("throws rather than skipping a group key it cannot identify", async () => {
  state.orders = [order("paid-1", "Paid", false)];
  state.items = [item("paid-1", "p-1", 1, 10)];
  // A key shape the code does not recognise - a number, say. Dropping it would
  // report a total that leaves the product out.
  state.rawReply = (rows) => rows.map((row) => ({ ...row, _id: 42 }));

  const { next } = await callExpectingFailure();

  expect(next).toHaveBeenCalled();
  expect(String((next.mock.calls[0][0] as Error).message)).toContain("cannot identify");
});

it("errors when the reply is not a list of rows", async () => {
  state.orders = [order("paid-1", "Paid", false)];
  state.items = [item("paid-1", "p-1", 1, 10)];
  state.rawReply = () => ({ ok: 1 });

  const { next } = await callExpectingFailure();

  expect(next).toHaveBeenCalled();
  expect(String((next.mock.calls[0][0] as Error).message)).toContain("not a list of rows");
});

it("errors when the engine refuses the pipeline", async () => {
  state.orders = [order("paid-1", "Paid", false)];
  state.items = [item("paid-1", "p-1", 1, 10)];
  state.rawThrows = new Error("not authorized on orders");

  const { next } = await callExpectingFailure();

  expect(next).toHaveBeenCalled();
  expect(String((next.mock.calls[0][0] as Error).message)).toContain("not authorized");
});

// ─── Two production shapes the seed does not have ────────────────────────────

it("counts a paid order with no line items in the conversion rate but not in the revenue", async () => {
  // $unwind drops an order with no items, so the per-product figures never see
  // it; orders.count does. The two figures disagree by construction, and that is
  // the honest answer: the order took money that no product line accounts for.
  state.orders = [order("paid-1", "Paid", false), order("paid-2", "Paid", false), order("abandoned-1", "abandoned", true)];
  state.items = [item("paid-1", "p-1", 1, 100), item("abandoned-1", "p-1", 1, 100)];

  const body = await call();

  expect(body.totalRevenueEarned).toBe(100);
  expect(body.products[0].paidCount).toBe(1);
  // Two paid orders against one abandoned: 67%, not the 50% the product rows
  // alone would suggest.
  expect(body.overallConversionRate).toBe(67);
});

it("counts an order whose isDeleted field is absent the way the old read did", async () => {
  // Legacy rows carry no isDeleted at all. The paid read keeps `isDeleted: false`
  // as an equality, so such an order is left out of the paid side - the edge
  // row 276 documents. The abandoned side has no clause, so it is counted.
  state.orders = [order("paid-1", "Paid", undefined), order("abandoned-1", "abandoned", undefined)];
  state.items = [item("paid-1", "p-1", 1, 100), item("abandoned-1", "p-1", 1, 100)];

  const body = await call();

  expect(body.products[0].paidCount).toBe(0);
  expect(body.products[0].abandonedCount).toBe(1);
  expect(body.totalRevenueLost).toBe(100);
  expect(body.overallConversionRate).toBe(0);
});

// ─── The shapes a new shop produces ──────────────────────────────────────────

it("answers 200 with zeroes for a shop that has no orders at all", async () => {
  // Every other case here seeds at least one order, so this is the only shape the
  // fake and the engine could disagree about with nothing to see it. A new seller
  // is exactly this shop.
  reset();
  state.products = [{ id: "p-1", title: "Kettle" }];

  const body = await call();

  expect(body).toEqual({
    success: true,
    shopId: "shop-1",
    totalRevenueEarned: 0,
    totalRevenueLost: 0,
    overallConversionRate: 0,
    // Row 410: the rate is over every checkout that started, and the response
    // carries the four buckets it is over. On a shop with no orders they are all
    // zero, which is the honest answer rather than a missing field.
    checkoutFunnel: {
      started: 0,
      completed: 0,
      abandoned: 0,
      awaitingPayment: 0,
      cancelled: 0,
      conversionRate: 0,
    },
    products: [],
  });
});

it("treats a null result as an empty shop, not a malformed reply", async () => {
  // The engine may render an empty aggregation as null rather than []. That is a
  // fact about the shop; anything else non-list is a fact about the reply, and the
  // test above the guard pins that it still throws.
  state.rawReply = () => null;

  const body = await call();

  expect(body.products).toEqual([]);
  expect(body.totalRevenueLost).toBe(0);
});

it("throws when a figure comes back as something that is not a number", async () => {
  // Number(undefined) is NaN and NaN serialises to null, which a dashboard draws
  // as a zero - the same silent-zero class this whole change exists to remove.
  state.orders = [order("paid-1", "Paid", false)];
  state.items = [item("paid-1", "p-1", 1, 10)];
  state.rawReply = (rows) => rows.map((row) => ({ ...row, quantity: { $numberInt: "nope" } }));

  const { next } = await callExpectingFailure();

  expect(next).toHaveBeenCalled();
  expect(String((next.mock.calls[0][0] as Error).message)).toContain("quantity came back as");
});
