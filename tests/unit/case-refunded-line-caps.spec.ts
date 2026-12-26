// Row 804: Revenue Earned is what the shop kept, and a refund comes off the
// products whose lines came back.
//
// The read this pins is the deduction half of that card: fetchProductLineTotals
// still sums the gross lines, and this is what is taken off each product. Two
// things matter here and they pull in opposite directions - a refund a decision
// explains must land only on its own products, and a refund nothing explains must
// read exactly as it read before, because a shop with no recorded decisions is
// most of the history.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    orders: { findMany: jest.fn() },
    // Declared rather than defaulted: the product-line filter asks which payments carry an
    // uncleared drift, and a double without the member is a TypeError, which is the failure that
    // says the fake lost a shape the schema has. An empty answer here means no payment is drifted.
    payment_drifts: { findMany: jest.fn(async () => []) },
    order_items: { findMany: jest.fn() },
    // The read goes through the both-types accessor now (`readOrderCasesForOrders`), so the double
    // answers on the raw path and on no other. A `findMany` here would answer a typed read as well,
    // and these cases would then stay green against the read this cut replaced.
    order_cases: { aggregateRaw: jest.fn() },
    case_events: { findMany: jest.fn() },
  };
  return { __esModule: true, default: prisma };
});

import prisma from "@packages/libs/prisma";
import { fetchRefundedLineDeductions } from "../../apps/order-service/src/utils/product-line-totals";

const db = prisma as any;

type Fixture = {
  order: {
    id?: string;
    total: number;
    discountAmount?: number;
    refundedMinor: number | null;
    refundStatus?: string | null;
  };
  lines: Array<{ id?: string; productId: string; price: number; quantity?: number }>;
  decisions?: Array<{ amountMinor: number; lines?: Array<{ lineId: string; productId: string; amountMinor: number }> | string }>;
};

const read = async (fixture: Fixture) => {
  const orderId = fixture.order.id ?? "order-1";
  db.orders.findMany.mockResolvedValue([
    {
      id: orderId,
      total: fixture.order.total,
      discountAmount: fixture.order.discountAmount ?? 0,
      refundedMinor: fixture.order.refundedMinor,
      refundStatus: fixture.order.refundStatus === undefined ? "refunded" : fixture.order.refundStatus,
      refundUnattributedAt: null,
    },
  ]);
  db.order_items.findMany.mockResolvedValue(
    fixture.lines.map((line, index) => ({
      id: line.id ?? `line-${index}`,
      orderId,
      productId: line.productId,
      quantity: line.quantity ?? 1,
      price: line.price,
    })),
  );
  const decisions = fixture.decisions ?? [];
  // The row on the raw path: `_id` in Extended JSON because that is what `aggregateRaw`
  // returns, and the order id as the plain string, which is the shape this whole row is about.
  db.order_cases.aggregateRaw.mockResolvedValue(
    decisions.length ? [{ _id: { $oid: "case-1" }, orderId }] : [],
  );
  db.case_events.findMany.mockResolvedValue(
    decisions.map((decision) => ({
      caseId: "case-1",
      amountMinor: decision.amountMinor,
      metadata: decision.lines === undefined ? null : { lines: decision.lines },
    })),
  );
  return fetchRefundedLineDeductions("shop-1");
};

// Two products at 500 each, so the order is worth 1,000 before any coupon.
const twoLines = [
  { productId: "product-a", price: 500 },
  { productId: "product-b", price: 500 },
];

beforeEach(() => {
  jest.clearAllMocks();
});

describe("a refund a decision explains comes off its own products", () => {
  it("takes the refund off the product whose line came back, and nothing off the other", async () => {
    // The case the row was filed with: line A refunded in full. Before this, each
    // product took 250 and A read 250 having had all 500 back.
    const deductions = await read({
      order: { total: 1_000, refundedMinor: 500_00 },
      lines: twoLines,
      decisions: [
        { amountMinor: 500_00, lines: [{ lineId: "line-a", productId: "product-a", amountMinor: 500_00 }] },
      ],
    });

    expect(deductions.get("product-a")).toBe(500);
    expect(deductions.get("product-b") ?? 0).toBe(0);
  });

  it("takes a full refund off every product, so the card reads zero on each", async () => {
    const deductions = await read({
      order: { total: 1_000, refundedMinor: 1_000_00 },
      lines: twoLines,
      decisions: [
        {
          amountMinor: 1_000_00,
          lines: [
            { lineId: "line-a", productId: "product-a", amountMinor: 500_00 },
            { lineId: "line-b", productId: "product-b", amountMinor: 500_00 },
          ],
        },
      ],
    });

    expect(deductions.get("product-a")).toBe(500);
    expect(deductions.get("product-b")).toBe(500);
  });

  it("adds up two decisions on one order, each on its own line", async () => {
    // A case decided, reopened and decided again. Both allocations count, and each
    // lands on the line it named.
    const deductions = await read({
      order: { total: 1_000, refundedMinor: 500_00 },
      lines: twoLines,
      decisions: [
        { amountMinor: 300_00, lines: [{ lineId: "line-a", productId: "product-a", amountMinor: 300_00 }] },
        { amountMinor: 200_00, lines: [{ lineId: "line-a", productId: "product-a", amountMinor: 200_00 }] },
      ],
    });

    expect(deductions.get("product-a")).toBe(500);
    expect(deductions.get("product-b") ?? 0).toBe(0);
  });

  it("ignores a decision that moved no money, so it cannot make the record look partial", async () => {
    // no_refund and replacement record no lines by design. Reading that as "this
    // refund is unexplained" would push every order that ever had a second case
    // back onto the spread.
    const deductions = await read({
      order: { total: 1_000, refundedMinor: 500_00 },
      lines: twoLines,
      decisions: [
        { amountMinor: 500_00, lines: [{ lineId: "line-a", productId: "product-a", amountMinor: 500_00 }] },
        { amountMinor: 0, lines: undefined },
      ],
    });

    expect(deductions.get("product-a")).toBe(500);
    expect(deductions.get("product-b") ?? 0).toBe(0);
  });
});

describe("a partial refund of a line", () => {
  it("takes only what went back off the product, not the whole line", async () => {
    // Order 1,000, line A 500, a decision of 200 against line A. A product's
    // deduction is in EGP while a decision stores minor units, so losing the
    // division turns 200 into 20000, the cap saturates at the line's gross, and A
    // reads as having earned nothing. Every case above refunds a line in full,
    // where the cap returns the right number by accident: this is the ordinary
    // partial return that tells the two apart.
    const deductions = await read({
      order: { total: 1_000, refundedMinor: 200_00 },
      lines: twoLines,
      decisions: [
        { amountMinor: 200_00, lines: [{ lineId: "line-a", productId: "product-a", amountMinor: 200_00 }] },
      ],
    });

    expect(deductions.get("product-a")).toBe(200);
    expect(deductions.get("product-b") ?? 0).toBe(0);
  });

  it("adds the coupon's share to a partial allocation, on the paid base", async () => {
    // The coupon order, where the cap saturates first: 1,000 of lines, a 100
    // coupon, so A and B paid 450 each, and 200 of A came back. A keeps 250, B keeps
    // 450, and the card totals 700 - the 900 paid less the 200 refunded.
    const deductions = await read({
      order: { total: 900, discountAmount: 100, refundedMinor: 200_00 },
      lines: twoLines,
      decisions: [
        { amountMinor: 200_00, lines: [{ lineId: "line-a", productId: "product-a", amountMinor: 200_00 }] },
      ],
    });

    expect(deductions.get("product-a")).toBe(250);
    expect(deductions.get("product-b")).toBe(50);
    expect(
      1_000 - (deductions.get("product-a") ?? 0) - (deductions.get("product-b") ?? 0),
    ).toBe(700);
  });
});

describe("a refund the decisions do not explain keeps the old spread", () => {
  it("spreads an order with no recorded decisions over every line, exactly as before", async () => {
    // The legacy row: a refund recorded on the order, decided before a decision
    // recorded its lines - and a provider refund made outside a case, which is the
    // same shape here.
    const deductions = await read({ order: { total: 1_000, refundedMinor: 500_00 }, lines: twoLines });

    expect(deductions.get("product-a")).toBe(250);
    expect(deductions.get("product-b")).toBe(250);
  });

  it("spreads a decision whose lines were never recorded", async () => {
    // A row written before this change: the amount is there, the lines are not.
    const deductions = await read({
      order: { total: 1_000, refundedMinor: 500_00 },
      lines: twoLines,
      decisions: [{ amountMinor: 500_00, lines: undefined }],
    });

    expect(deductions.get("product-a")).toBe(250);
    expect(deductions.get("product-b")).toBe(250);
  });

  it("spreads the whole order when the decisions account for less money than went back", async () => {
    // A case refunded 300 and a provider refund outside any case took another 200.
    // Half the money has no line, so none of it is allocated: a partial allocation
    // cannot say which of the rest belongs to which line.
    const deductions = await read({
      order: { total: 1_000, refundedMinor: 500_00 },
      lines: twoLines,
      decisions: [
        { amountMinor: 300_00, lines: [{ lineId: "line-a", productId: "product-a", amountMinor: 300_00 }] },
      ],
    });

    expect(deductions.get("product-a")).toBe(250);
    expect(deductions.get("product-b")).toBe(250);
  });

  it("spreads an order whose money has not gone back yet", async () => {
    // A reservation is not a refund: netRevenueOf still counts the whole order, so
    // nothing is deducted even though a decision named its lines.
    const deductions = await read({
      order: { total: 1_000, refundedMinor: 500_00, refundStatus: "pending" },
      lines: twoLines,
      decisions: [
        { amountMinor: 500_00, lines: [{ lineId: "line-a", productId: "product-a", amountMinor: 500_00 }] },
      ],
    });

    expect(deductions.get("product-a") ?? 0).toBe(0);
    expect(deductions.get("product-b") ?? 0).toBe(0);
  });
});

describe("a coupon comes out of the seller's share (row 924)", () => {
  it("measures a refunded line at what the buyer paid, so a returned line reads zero", async () => {
    // 1,000 of lines with a 100 coupon: the buyer paid 900, so 450 for each line,
    // and A's line came back in full for 450. Zeyad's decision is that the coupon
    // comes out of the seller's share, so A reads 0 and B reads 450 - the 450 the
    // shop kept. Before row 924 the card summed gross lines and read A 50 and B
    // 500, totalling 550 on money the shop no longer had.
    const deductions = await read({
      order: { total: 900, discountAmount: 100, refundedMinor: 450_00 },
      lines: twoLines,
      decisions: [
        { amountMinor: 450_00, lines: [{ lineId: "line-a", productId: "product-a", amountMinor: 450_00 }] },
      ],
    });

    expect(deductions.get("product-a")).toBe(500);
    expect(deductions.get("product-b")).toBe(50);
    expect(
      1_000 - (deductions.get("product-a") ?? 0) - (deductions.get("product-b") ?? 0),
    ).toBe(450);
  });

  it("takes the coupon's share off a coupon order nothing was refunded on", async () => {
    // The buyer paid 900 for 1,000 of lines and kept every line, so the seller kept
    // 900. The coupon is not the seller's money either way.
    const deductions = await read({
      order: { total: 900, discountAmount: 100, refundedMinor: 0, refundStatus: null },
      lines: twoLines,
    });

    expect(deductions.get("product-a")).toBe(50);
    expect(deductions.get("product-b")).toBe(50);
  });

  it("reads the coupon orders too, not only the refunded ones", async () => {
    await read({
      order: { total: 900, discountAmount: 100, refundedMinor: 0, refundStatus: null },
      lines: twoLines,
    });

    const where = db.orders.findMany.mock.calls[db.orders.findMany.mock.calls.length - 1][0].where;
    expect(where.OR).toContainEqual({ discountAmount: { gt: 0 } });
  });
});

describe("a record that cannot be read", () => {
  it("fails loudly rather than taking too little off a product", async () => {
    // A stored allocation this code cannot read is a row that says something wrong,
    // not a row with nothing in it. Reading it as empty would credit a product with
    // revenue it gave back, which on this card looks exactly like a sale.
    await expect(
      read({
        order: { total: 1_000, refundedMinor: 500_00 },
        lines: twoLines,
        decisions: [{ amountMinor: 500_00, lines: "not a list" }],
      }),
    ).rejects.toThrow(/not a list/);
  });
});

// The filter asks the payment, not the order row. This pins the arm's presence in the query, which
// is the thing that can silently vanish: an empty drift set and a correct empty result are the same
// answer to the database, so what a reader can rely on is that the arm was asked at all.
describe("the refunded-line filter asks the payment for a drift", () => {
  it("puts the uncleared drift set into the query whether or not it is empty", async () => {
    db.payment_drifts.findMany.mockResolvedValue([{ paymentIntentId: "pi_drift_1" }]);
    await read({ order: { total: 1_000, refundedMinor: 500_00 }, lines: twoLines });
    const withDrift = db.orders.findMany.mock.calls.at(-1)[0];
    expect(withDrift.where.OR).toEqual(
      expect.arrayContaining([{ paymentIntentId: { in: ["pi_drift_1"] } }]),
    );

    db.payment_drifts.findMany.mockResolvedValue([]);
    await read({ order: { total: 1_000, refundedMinor: 500_00 }, lines: twoLines });
    const withoutDrift = db.orders.findMany.mock.calls.at(-1)[0];
    expect(withoutDrift.where.OR).toEqual(
      expect.arrayContaining([{ paymentIntentId: { in: [] } }]),
    );
  });
});
