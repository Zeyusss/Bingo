// Rows 274 and 260 in one file, because the second sums what the first changes.
//
// 274: the top-selling query read order_items with a product filter and nothing
// else, so the lines of an abandoned, cancelled or unpaid order counted as sold
// units and as revenue. A missing clause is invisible in a screenshot, so the
// first test pins the clause itself.
//
// 260: the card printed "Total Revenue" and "Units Sold" by reducing over the
// five products the endpoint returned, so a shop with more than five products
// read a fraction of its revenue under a card that says Total. The summary is the
// server's now, over every product with a sale.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    products: { findMany: jest.fn() },
    order_items: { findMany: jest.fn() },
    order_cases: { findMany: jest.fn() },
    case_events: { findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { saleOrderWhere } from "@packages/utils/order-status";
import { fetchShopTopSellingProducts } from "../../apps/seller-service/src/utils/dashboardData";

const db = prisma as any;

const product = (id: string) => ({
  id,
  title: `Product ${id}`,
  category: "Category",
  ratings: 4.5,
  images: [{ url: `https://cdn.example/${id}.png` }],
});

const SIX = ["a", "b", "c", "d", "e", "f"];

// A line on an order that kept its whole value: the money fields the card's net
// arithmetic reads are selected from the order, so a fixture without them would
// read as an order that kept nothing.
const paidLine = (productId: string, quantity: number, price: number) => ({
  productId,
  quantity,
  price,
  order: {
    id: `o-${productId}`,
    total: quantity * price,
    refundedMinor: null,
    refundStatus: null,
    refundUnattributedAt: null,
    isDeleted: false,
    platformFeeMinor: 0,
    paymentMethod: "card",
  },
});

beforeEach(() => {
  jest.clearAllMocks();
  db.order_cases.findMany.mockResolvedValue([]);
  db.case_events.findMany.mockResolvedValue([]);
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.products.findMany.mockResolvedValue(SIX.map(product));
  db.order_items.findMany.mockResolvedValue([]);
});

describe("row 274: only a paid order's lines are sold units", () => {
  it("asks for lines whose order is paid and not deleted", async () => {
    await fetchShopTopSellingProducts("seller-1");
    const where = db.order_items.findMany.mock.calls[0][0].where;
    expect(where.productId).toEqual({ in: SIX });
    // The shared predicate, not a hand-spelled copy of it: two spellings of this
    // question is how one site counts a soft-deleted paid order and another does not.
    expect(where.order).toEqual(saleOrderWhere());
    expect(where.order).toEqual({ status: "Paid", isDeleted: false });
  });
});

describe("row 260: the totals are the shop's, not the five on screen", () => {
  it("sums every product with a sale and still returns only five rows", async () => {
    db.order_items.findMany.mockResolvedValue([
      paidLine("a", 2, 100),
      paidLine("b", 1, 50),
      paidLine("c", 3, 10),
      paidLine("d", 1, 5),
      paidLine("e", 1, 4),
      paidLine("f", 10, 1),
    ]);

    const result = await fetchShopTopSellingProducts("seller-1");

    // Five rows, the highest revenue first: a=200, b=50, c=30, f=10, d=5, e=4.
    expect(result.items.map((item) => item.id)).toEqual(["a", "b", "c", "f", "d"]);
    // The totals are over all six, including the two that did not make the list.
    expect(result.totalSold).toBe(18);
    expect(result.totalRevenue).toBe(299);
    expect(result.productsWithSales).toBe(6);
  });

  it("reports zero rather than nothing when the shop has no sales yet", async () => {
    const result = await fetchShopTopSellingProducts("seller-1");
    expect(result.items).toEqual([]);
    expect(result.totalRevenue).toBe(0);
    expect(result.totalSold).toBe(0);
    expect(result.productsWithSales).toBe(0);
    expect(result.refundsTotal).toBe(0);
  });

  it("returns the empty summary when the seller has no shop", async () => {
    db.shops.findUnique.mockResolvedValue(null);
    const result = await fetchShopTopSellingProducts("seller-1");
    expect(result).toEqual({
      items: [],
      totalRevenue: 0,
      // Rows 721: the response carries the gross and the refunds the card names
      // beside the net figure, so the empty summary carries them too.
      grossRevenue: 0,
      refundsTotal: 0,
      refundsUnattributed: false,
      totalSold: 0,
      productsWithSales: 0,
    });
    expect(db.order_items.findMany).not.toHaveBeenCalled();
  });
});

describe("the card's money is net of refunds", () => {
  it("subtracts a refund from the line and reports the part it took out", async () => {
    db.order_items.findMany.mockResolvedValue([
      // 100 EGP of lines on one order, 40 EGP handed back: the line keeps 60.
      {
        productId: "a",
        quantity: 1,
        price: 100,
        order: {
          id: "o1",
          total: 100,
          refundedMinor: 4000,
          refundStatus: "refunded",
          refundUnattributedAt: null,
          isDeleted: false,
          platformFeeMinor: 0,
          paymentMethod: "card",
        },
      },
    ]);

    const result = await fetchShopTopSellingProducts("seller-1");

    expect(result.items[0].revenue).toBeCloseTo(60);
    expect(result.totalRevenue).toBeCloseTo(60);
    expect(result.refundsTotal).toBeCloseTo(40);
    // Units are units: a refund does not un-sell the mug.
    expect(result.totalSold).toBe(1);
  });

  it("keeps a line whole when its order took nothing back", async () => {
    db.order_items.findMany.mockResolvedValue([paidLine("a", 2, 100)]);

    const result = await fetchShopTopSellingProducts("seller-1");

    expect(result.totalRevenue).toBeCloseTo(200);
    expect(result.refundsTotal).toBeCloseTo(0);
  });
});

describe("the per-product figures are allocated, not measured", () => {
  it("splits one line's full refund across both lines by value", async () => {
    // Two lines of equal value on one order, and the refund was for the bowl.
    // A refund is recorded on the order, never on a line, so there is no way to
    // say which item it was - the card divides it by value, which is why its
    // caption says "allocated by line value". This case is written down so the
    // next reader meets the judgement here rather than in a support ticket.
    db.order_items.findMany.mockResolvedValue([
      {
        productId: "a",
        quantity: 1,
        price: 100,
        order: {
          id: "o1",
          total: 200,
          refundedMinor: 10000,
          refundStatus: "refunded",
          refundUnattributedAt: null,
          isDeleted: false,
          platformFeeMinor: 0,
          paymentMethod: "card",
        },
      },
      {
        productId: "b",
        quantity: 1,
        price: 100,
        order: {
          id: "o1",
          total: 200,
          refundedMinor: 10000,
          refundStatus: "refunded",
          refundUnattributedAt: null,
          isDeleted: false,
          platformFeeMinor: 0,
          paymentMethod: "card",
        },
      },
    ]);

    const result = await fetchShopTopSellingProducts("seller-1");
    const byId = Object.fromEntries(result.items.map((row) => [row.id, row]));

    // The bowl was refunded in full and still keeps 50; the mug was not refunded
    // and loses 50. That is the allocation, and it is the number a seller sees.
    expect(byId["a"].revenue).toBeCloseTo(50);
    expect(byId["b"].revenue).toBeCloseTo(50);
    expect(result.totalRevenue).toBeCloseTo(100);
    expect(result.refundsTotal).toBeCloseTo(100);
    // Both units still sold: the money went back, the sale did not un-happen.
    expect(result.totalSold).toBe(2);
  });
});

// Row 721: the card names the refunds it took out beside the net figure, and a
// line's share of its order's money is its share of what the order's lines were
// worth. Before this, the share was taken against `orders.total`, so a coupon
// made the line report the price it was listed at and the difference between
// that and the net read back as a refund that never happened - and an order
// whose total was not a positive number reported its whole line value as
// refunded (rows 747 and 748).
describe("row 721: a discount is not a refund", () => {
  const line = (
    productId: string,
    price: number,
    order: { id: string; total: number; refundedMinor: number | null; refundStatus: string | null },
  ) => ({
    productId,
    quantity: 1,
    price,
    order: {
      id: order.id,
      total: order.total,
      refundedMinor: order.refundedMinor,
      refundStatus: order.refundStatus,
      refundUnattributedAt: null,
      isDeleted: false,
      platformFeeMinor: 0,
      paymentMethod: "card",
    },
  });

  it("reports a discounted order at what the buyer paid, not at the line price", async () => {
    // 500 of line value, a 100 coupon, nothing refunded: the buyer paid 400 and
    // nothing went back, so the refund line must be zero.
    db.order_items.findMany.mockResolvedValue([
      line("a", 500, { id: "o1", total: 400, refundedMinor: null, refundStatus: null }),
    ]);

    const result = await fetchShopTopSellingProducts("seller-1");

    expect(result.totalRevenue).toBeCloseTo(400);
    expect(result.grossRevenue).toBeCloseTo(400);
    expect(result.refundsTotal).toBeCloseTo(0);
    expect(result.items[0].revenue).toBeCloseTo(400);
  });

  it("keeps gross minus refunds equal to net on a discounted, part-refunded order", async () => {
    // Two lines worth 800, a 160 coupon, and 160 handed back: the buyer paid 640
    // and kept 480. Both splits are by line value, so the two numbers the card
    // shows add up to the one it shows first.
    db.order_items.findMany.mockResolvedValue([
      line("a", 500, { id: "o1", total: 640, refundedMinor: 16000, refundStatus: "refunded" }),
      line("b", 300, { id: "o1", total: 640, refundedMinor: 16000, refundStatus: "refunded" }),
    ]);

    const result = await fetchShopTopSellingProducts("seller-1");

    expect(result.totalRevenue).toBeCloseTo(480);
    expect(result.grossRevenue).toBeCloseTo(640);
    expect(result.refundsTotal).toBeCloseTo(160);
    expect(result.grossRevenue - result.refundsTotal).toBeCloseTo(result.totalRevenue);
  });

  it("reports a number, not NaN, when a line on an order is worth nothing", async () => {
    // A free line has no value to take a share of, and a share of zero would be
    // a division by zero. NaN in a sum does not throw: it renders as a total.
    db.order_items.findMany.mockResolvedValue([
      line("a", 0, { id: "o1", total: 0, refundedMinor: null, refundStatus: null }),
      line("b", 100, { id: "o2", total: 100, refundedMinor: null, refundStatus: null }),
    ]);

    const result = await fetchShopTopSellingProducts("seller-1");

    expect(Number.isNaN(result.totalRevenue)).toBe(false);
    expect(Number.isNaN(result.grossRevenue)).toBe(false);
    expect(result.totalRevenue).toBeCloseTo(100);
    expect(result.grossRevenue).toBeCloseTo(100);
  });

  it("reports nothing for a line whose order total is not a positive number", async () => {
    // No split is possible without a positive total, so the line counts for
    // nothing rather than counting at full value and reporting the whole of it
    // as refunded (rows 747 and 748).
    db.order_items.findMany.mockResolvedValue([
      line("a", 500, { id: "o1", total: 0, refundedMinor: null, refundStatus: null }),
    ]);

    const result = await fetchShopTopSellingProducts("seller-1");

    expect(result.totalRevenue).toBe(0);
    expect(result.grossRevenue).toBe(0);
    expect(result.refundsTotal).toBe(0);
  });
});

// Row 827: the denominator is the order's own line value, not the lines of the
// shop's live products. A seller who deletes a product keeps its lines on the
// orders it was sold on and `orders.total` still counts them, so with only the
// live lines as the denominator both shares clamped at 1: the card reported the
// line at its full price and the refund on that order as zero.
describe("row 827: a deleted product's line still counts in its order", () => {
  const order = {
    id: "o1",
    total: 100,
    refundedMinor: 2000,
    refundStatus: "refunded",
    refundUnattributedAt: null,
    isDeleted: false,
    platformFeeMinor: 0,
    paymentMethod: "card",
  };
  const line = (id: string, productId: string, price: number) => ({
    id,
    orderId: "o1",
    productId,
    quantity: 1,
    price,
    order,
  });

  it("reads the order's every line, so the refund on it is not clamped away", async () => {
    const live = line("l1", "a", 50);
    const deletedProductLine = line("l2", "gone", 50);
    // The products read returns the live product only, so the first read cannot
    // see the deleted product's line; the second read is keyed on the order.
    // The fake applies the clause it is given, so the ids the second read asks
    // for are what decide the answer: a read keyed on the wrong ids returns
    // nothing here the way it would return nothing from the database.
    const everyLine = [live, deletedProductLine];
    db.order_items.findMany.mockImplementation(async ({ where }: any) => {
      const ids: string[] | undefined = where?.orderId?.in;
      if (!ids) return [live];
      return everyLine.filter((each) => ids.includes(each.orderId));
    });

    const result = await fetchShopTopSellingProducts("seller-1");

    // 50 of a 100 order that kept 80: the line reports 40 and the 10 it gave
    // back, instead of 50 and no refund.
    expect(result.items[0].revenue).toBeCloseTo(40);
    // No row-level refund field exists, by design: a refund belongs to the order
    // and never to a line. The 10 the line gave back shows in the gap to gross.
    expect(result.grossRevenue).toBeCloseTo(50);
    // The card's refunds figure is the orders' own money, so it carries the
    // deleted line's half of the refund too, which no row on the card shows.
    expect(result.refundsTotal).toBeCloseTo(20);
    expect(result.refundsUnattributed).toBe(false);
  });
});

// Row 827, the other half: a refund the platform recorded but never attributed to
// an order. netRevenueOf refuses to call such an order revenue, so the order is
// left out of the refunds figure and the card is told to say so - the alternative
// is a total that silently leaves the money out.
describe("row 827: an order whose refund is not attributed", () => {
  it("reports it as unattributed and leaves it out of the figure", async () => {
    const unattributed = {
      id: "o1",
      total: 100,
      refundedMinor: null,
      refundStatus: "refunded",
      refundUnattributedAt: new Date(),
      isDeleted: false,
      platformFeeMinor: 0,
      paymentMethod: "card",
    };
    const line = { id: "l1", orderId: "o1", productId: "a", quantity: 1, price: 50, order: unattributed };
    db.order_items.findMany.mockImplementation(async ({ where }: any) =>
      where?.orderId?.in ? [line] : [line],
    );

    const result = await fetchShopTopSellingProducts("seller-1");

    // The order's money moved and the platform knows it, but not which order it
    // belongs to: the figure is 0 rather than the whole order, and the flag is
    // what keeps the seller from reading 0 as "nothing came back".
    expect(result.refundsTotal).toBe(0);
    expect(result.refundsUnattributed).toBe(true);
  });
});

// Row 827: refundedMinor is a reservation in the two states where a refund is
// committed but not paid. netRevenueOf refuses to read it as money returned there,
// and the figure beside the card has to agree with it - otherwise the card prints
// "net of refunds: 100" over "refunds: 100" on an order where nothing went back.
describe("row 827: a reserved refund is not money returned", () => {
  it("counts nothing as refunded while the refund is still pending", async () => {
    const pending = {
      id: "o1",
      total: 100,
      refundedMinor: 10000,
      refundStatus: "pending",
      refundUnattributedAt: null,
      isDeleted: false,
      platformFeeMinor: 0,
      paymentMethod: "card",
    };
    const line = { id: "l1", orderId: "o1", productId: "a", quantity: 1, price: 100, order: pending };
    db.order_items.findMany.mockImplementation(async ({ where }: any) =>
      where?.orderId?.in ? [line] : [line],
    );

    const result = await fetchShopTopSellingProducts("seller-1");

    expect(result.refundsTotal).toBe(0);
    // The row carries no refund field at all - refunds are the order's, never a
    // line's - so what agrees with the figure is the row's revenue: a reserved
    // refund does not make a line read as money returned.
    expect(result.items[0].revenue).toBe(100);
  });
});

