// Row 564. This pins a bound rather than fixing it: the seller's per-product
// revenue is a line sum, and the dashboard rounds each product row on its own.
// Against the order's single rounding that is up to half a piaster per product
// row, in either direction (see the header comment in product-line-totals.ts,
// which also says why the fix is not a rounding tweak; row 501 removes the
// residue at source). If a later change makes the two agree, this spec fails and
// whoever made it has to come and change the pin deliberately.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = { orders: { aggregateRaw: jest.fn() } };
  return { __esModule: true, default: prisma };
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import prisma from "@packages/libs/prisma";
import { fetchProductLineTotals } from "../../apps/order-service/src/utils/product-line-totals";

const db = prisma as any;

// A COPY of the rounding the dashboard applies to each product row, at
// apps/order-service/src/controllers/order/analytics.ts:126 (`revenueEarned`).
// It must track that line; the last test pins the line's text so a change there
// fails this spec instead of leaving these numbers testing their own arithmetic.
const reportedByDashboard = (revenue: number): number => Math.round(revenue * 100) / 100;

// The line's raw money, which is what the aggregate's `$multiply` produces: no
// rounding, because the item row stores the price as it was entered.
const lineMoney = (price: number, quantity: number): number => price * quantity;

// The buyer is charged the order's total in whole minor units (payment.ts:1234-1237
// builds it from the same raw line prices; Stripe takes `Math.round(total * 100)`).
const charged = (orderTotal: number): number => Math.round(orderTotal * 100) / 100;

const replyFor = (lines: Array<{ productId: string; price: number; quantity: number }>) =>
  lines.map((line) => ({
    _id: { $oid: line.productId },
    quantity: line.quantity,
    revenue: lineMoney(line.price, line.quantity),
  }));

const cardTotal = async (lines: Array<{ productId: string; price: number; quantity: number }>) => {
  db.orders.aggregateRaw.mockResolvedValue(replyFor(lines));
  const totals = await fetchProductLineTotals("shop-1", "Paid", { includeDeleted: false });
  let sum = 0;
  for (const totalsForProduct of totals.values()) {
    sum += reportedByDashboard(totalsForProduct.revenue);
  }
  return sum;
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe("a line-derived revenue card against the order's own total", () => {
  it("reports one piaster more than the buyer was charged when two lines round up separately", async () => {
    // 10.005 and 0.005 in one order: the order total rounds to 10.01 once, while
    // the card rounds each product on its own and gets 10.01 + 0.01.
    const lines = [
      { productId: "p-a", price: 10.005, quantity: 1 },
      { productId: "p-b", price: 0.005, quantity: 1 },
    ];
    const orderTotal = lines.reduce((sum, line) => sum + lineMoney(line.price, line.quantity), 0);

    const card = await cardTotal(lines);

    expect(card).toBe(10.02);
    expect(charged(orderTotal)).toBe(10.01);
    expect(card - charged(orderTotal)).toBeCloseTo(0.01, 10);
    expect(card).toBeGreaterThan(charged(orderTotal));
  });

  it("reports one piaster LESS than the buyer was charged when two lines round down separately", async () => {
    // 10.004 and 0.004: the order total 10.008 rounds to 10.01, while the card
    // rounds the products to 10.00 and 0.00. The error runs in both directions.
    const lines = [
      { productId: "p-a", price: 10.004, quantity: 1 },
      { productId: "p-b", price: 0.004, quantity: 1 },
    ];
    const orderTotal = lines.reduce((sum, line) => sum + lineMoney(line.price, line.quantity), 0);

    const card = await cardTotal(lines);

    expect(card).toBe(10);
    expect(charged(orderTotal)).toBe(10.01);
    expect(card).toBeLessThan(charged(orderTotal));
  });

  it("is not bounded by one piaster: the error is up to half a piaster per product row", async () => {
    // Four products at 0.005: charged 0.02, card 0.01 each = 0.04.
    const lines = ["p-a", "p-b", "p-c", "p-d"].map((productId) => ({
      productId,
      price: 0.005,
      quantity: 1,
    }));
    const orderTotal = lines.reduce((sum, line) => sum + lineMoney(line.price, line.quantity), 0);

    const card = await cardTotal(lines);

    expect(card).toBe(0.04);
    expect(charged(orderTotal)).toBe(0.02);
  });

  it("agrees with the buyer's charge on a single-line order, which is the case the row claimed", async () => {
    // Three of a three-decimal price: one line, so the order's single rounding and
    // the card's single rounding are the same rounding. This is why a test built
    // the way the row described would have gone green on the defect.
    const lines = [{ productId: "p-a", price: 10.005, quantity: 3 }];
    const orderTotal = lines.reduce((sum, line) => sum + lineMoney(line.price, line.quantity), 0);

    const card = await cardTotal(lines);

    expect(card).toBe(30.02);
    expect(card).toBe(charged(orderTotal));
  });

  it("still sums raw line prices, with no rounding and no allocation of the order's total", () => {
    // The mechanism the bound follows from. A fix that allocates the order's total
    // across its lines - or that rounds each line here - changes this line, and the
    // two specs above then have to be re-measured rather than quietly outgrown.
    const source = readFileSync(
      join(__dirname, "../../apps/order-service/src/utils/product-line-totals.ts"),
      "utf8",
    );
    expect(source).toContain(
      'revenue: { $sum: { $multiply: ["$items.price", "$items.quantity"] } },',
    );
  });

  it("pins the dashboard's per-product rounding that the helpers above copy", () => {
    const source = readFileSync(
      join(__dirname, "../../apps/order-service/src/controllers/order/analytics.ts"),
      "utf8",
    );
    expect(source).toContain("revenueEarned: Math.round(s.revenueEarned * 100) / 100,");
  });

  it("pins that the rows the dashboard rounds are the helper's per-product rows", () => {
    // The bound assumes `s` in the rounding above is one product's line sum. If the
    // map's input became a shop-level aggregate, the rounding line could stay the
    // same and the card would change meaning with this spec still green.
    const source = readFileSync(
      join(__dirname, "../../apps/order-service/src/controllers/order/analytics.ts"),
      "utf8",
    );
    // Row 416 takes the refunded share off the same per-product row, so the pin is
    // the helper's revenue less that deduction - still one product's line sum.
    expect(source).toContain(
      "row.revenueEarned += totals.revenue - (refundDeductions.get(productId) ?? 0);",
    );

    // And the map those rows accumulate from is the helper's output: without this
    // the accumulation could be fed from anywhere and the case would still pass.
    expect(source).toContain('fetchProductLineTotals(shopId, "Paid", { includeDeleted: false })');
  });
});
