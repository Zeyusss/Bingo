// Row 416. The seller's abandonment card said "Revenue Earned" over the lines of
// every Paid order at full value, and a refunded order keeps the status Paid, so
// money handed back still counted as earned on the screen whose purpose is to
// justify chasing carts. Earned is now what the seller keeps: each refunded
// order's refund is spread across its lines in proportion to line value, using the
// same netRevenueOf the money cards use. An order with no refund changes nothing.
jest.mock("@packages/libs/prisma", () => {
  const { fakePrisma } = require("./support/fake-order-aggregate");
  return { __esModule: true, default: fakePrisma };
});

import { getSellerAbandonmentAnalytics } from "../../apps/order-service/src/controllers/order/analytics";
import { reset, state } from "./support/fake-order-aggregate";

const run = async () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  await getSellerAbandonmentAnalytics({ seller: { id: "seller-1" } } as any, res, jest.fn());
  return res.json.mock.calls[0][0];
};

const earnedOf = (body: any, productId: string) =>
  body.products.find((p: any) => p.productId === productId)?.revenueEarned;

beforeEach(() => {
  reset();
  state.products = [{ id: "p-1", title: "Lamp" }, { id: "p-2", title: "Rug" }];
});

describe("seller abandonment, Revenue Earned", () => {
  it("a shop with no refunds reads exactly the gross sums", async () => {
    state.orders = [{ id: "o1", shopId: "shop-1", status: "Paid", isDeleted: false, total: 100 }];
    state.items = [{ orderId: "o1", productId: "p-1", quantity: 2, price: 50 }];
    const body = await run();
    expect(earnedOf(body, "p-1")).toBe(100);
    expect(body.totalRevenueEarned).toBe(100);
  });

  it("a fully refunded order earns nothing", async () => {
    state.orders = [
      { id: "o1", shopId: "shop-1", status: "Paid", isDeleted: false, total: 100, refundStatus: "refunded", refundedMinor: 10000 },
    ];
    state.items = [{ orderId: "o1", productId: "p-1", quantity: 2, price: 50 }];
    const body = await run();
    expect(earnedOf(body, "p-1")).toBe(0);
    expect(body.totalRevenueEarned).toBe(0);
  });

  it("a half-refunded order keeps half, spread over its lines by value", async () => {
    state.orders = [
      { id: "o1", shopId: "shop-1", status: "Paid", isDeleted: false, total: 100, refundedMinor: 5000, refundStatus: "refunded" },
      { id: "o2", shopId: "shop-1", status: "Paid", isDeleted: false, total: 40 },
    ];
    state.items = [
      { orderId: "o1", productId: "p-1", quantity: 1, price: 75 },
      { orderId: "o1", productId: "p-2", quantity: 1, price: 25 },
      { orderId: "o2", productId: "p-1", quantity: 1, price: 40 },
    ];
    const body = await run();
    // o1 kept 50%: p-1 keeps 37.5 of 75, p-2 keeps 12.5 of 25. o2 is untouched.
    expect(earnedOf(body, "p-1")).toBe(77.5);
    expect(earnedOf(body, "p-2")).toBe(12.5);
    expect(body.totalRevenueEarned).toBe(90);
  });

  it("a half refund that has not settled earns in full (row 840)", async () => {
    // The status table decides, not the amount: under "pending" the 50 has been
    // asked for and has not gone back, so the order still earns its whole value.
    state.orders = [
      { id: "o1", shopId: "shop-1", status: "Paid", isDeleted: false, total: 100, refundedMinor: 5000, refundStatus: "pending" },
    ];
    state.items = [
      { orderId: "o1", productId: "p-1", quantity: 1, price: 75 },
      { orderId: "o1", productId: "p-2", quantity: 1, price: 25 },
    ];
    const body = await run();
    expect(earnedOf(body, "p-1")).toBe(75);
    expect(earnedOf(body, "p-2")).toBe(25);
    expect(body.totalRevenueEarned).toBe(100);
  });

  it("the refund reservation (refundedMinor equal to the total, status not refunded) is not money back", async () => {
    state.orders = [
      { id: "o1", shopId: "shop-1", status: "Paid", isDeleted: false, total: 100, refundedMinor: 10000 },
    ];
    state.items = [{ orderId: "o1", productId: "p-1", quantity: 2, price: 50 }];
    const body = await run();
    expect(earnedOf(body, "p-1")).toBe(100);
  });

  it("an unattributed refund is not counted as earned at full value", async () => {
    state.orders = [
      { id: "o1", shopId: "shop-1", status: "Paid", isDeleted: false, total: 100, refundUnattributedAt: new Date() },
    ];
    state.items = [{ orderId: "o1", productId: "p-1", quantity: 2, price: 50 }];
    const body = await run();
    expect(earnedOf(body, "p-1")).toBe(0);
  });
});

describe("Revenue Earned follows the lines a decision refunded (row 804)", () => {
  const twoProducts = () => {
    state.items = [
      { orderId: "o1", productId: "p-1", quantity: 1, price: 500 },
      { orderId: "o1", productId: "p-2", quantity: 1, price: 500 },
    ];
  };

  it("takes a fully refunded line off its own product, and nothing off the other", async () => {
    // The row's own example: A 500 + B 500, line A refunded in full. Before this,
    // each product took 250 and A read 250 having had all 500 back.
    state.orders = [
      {
        id: "o1",
        shopId: "shop-1",
        status: "Paid",
        isDeleted: false,
        total: 1_000,
        refundedMinor: 500_00,
        refundStatus: "refunded",
      },
    ];
    twoProducts();
    state.cases = [{ id: "c1", orderId: "o1" }];
    state.decisions = [
      {
        caseId: "c1",
        amountMinor: 500_00,
        metadata: { lines: [{ lineId: "line-1", productId: "p-1", amountMinor: 500_00 }] },
      },
    ];

    const body = await run();

    expect(earnedOf(body, "p-1")).toBe(0);
    expect(earnedOf(body, "p-2")).toBe(500);
    // and the card totals what the shop kept, not what the order was worth
    expect(body.totalRevenueEarned).toBe(500);
  });

  it("spreads the same refund over both products when nothing recorded the lines", async () => {
    // The legacy row: no case, no decision, a refund recorded on the order. This is
    // the reading this card had before row 804 and it has to stay exactly that.
    state.orders = [
      {
        id: "o1",
        shopId: "shop-1",
        status: "Paid",
        isDeleted: false,
        total: 1_000,
        refundedMinor: 500_00,
        refundStatus: "refunded",
      },
    ];
    twoProducts();

    const body = await run();

    expect(earnedOf(body, "p-1")).toBe(250);
    expect(earnedOf(body, "p-2")).toBe(250);
    expect(body.totalRevenueEarned).toBe(500);
  });

  it("measures a coupon order at what the buyer paid, and takes a returned line off its own product", async () => {
    // Row 924, the case Zeyad decided: 1,000 of lines with a 100 coupon, so the
    // buyer paid 450 for each line, and A's line came back in full for 450. The
    // coupon comes out of the seller's share, so A reads 0, B reads 450, and the
    // card totals the 450 the shop kept - not the 550 it used to show.
    state.orders = [
      {
        id: "o1",
        shopId: "shop-1",
        status: "Paid",
        isDeleted: false,
        total: 900,
        discountAmount: 100,
        refundedMinor: 450_00,
        refundStatus: "refunded",
      },
    ];
    twoProducts();
    state.cases = [{ id: "c1", orderId: "o1" }];
    state.decisions = [
      {
        caseId: "c1",
        amountMinor: 450_00,
        metadata: { lines: [{ lineId: "line-1", productId: "p-1", amountMinor: 450_00 }] },
      },
    ];

    const body = await run();

    expect(earnedOf(body, "p-1")).toBe(0);
    expect(earnedOf(body, "p-2")).toBe(450);
    expect(body.totalRevenueEarned).toBe(450);
  });

  it("takes a partial refund off its own line, on the paid base", async () => {
    // The combination that hid the units bug: a coupon order with a partial return.
    // 1,000 of lines, a 100 coupon, A and B paid 450 each, and 200 of A came back.
    // A keeps 250, B keeps 450, and the card totals the 700 the shop kept.
    state.orders = [
      {
        id: "o1",
        shopId: "shop-1",
        status: "Paid",
        isDeleted: false,
        total: 900,
        discountAmount: 100,
        refundedMinor: 200_00,
        refundStatus: "refunded",
      },
    ];
    twoProducts();
    state.cases = [{ id: "c1", orderId: "o1" }];
    state.decisions = [
      {
        caseId: "c1",
        amountMinor: 200_00,
        metadata: { lines: [{ lineId: "line-1", productId: "p-1", amountMinor: 200_00 }] },
      },
    ];

    const body = await run();

    expect(earnedOf(body, "p-1")).toBe(250);
    expect(earnedOf(body, "p-2")).toBe(450);
    expect(body.totalRevenueEarned).toBe(700);
  });

  it("reads a coupon order nothing was refunded on at what the buyer paid", async () => {
    state.orders = [
      { id: "o1", shopId: "shop-1", status: "Paid", isDeleted: false, total: 900, discountAmount: 100 },
    ];
    twoProducts();

    const body = await run();

    expect(earnedOf(body, "p-1")).toBe(450);
    expect(earnedOf(body, "p-2")).toBe(450);
    expect(body.totalRevenueEarned).toBe(900);
  });
});
