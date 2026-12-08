// Row 804, part 2, on the card that was still spreading: the seller dashboard's
// top-selling list.
//
// The card used to read every refund as a fraction of the order: each line kept
// `netRevenueOf(order) / orderLinesGross` of what the buyer paid, so a line that
// came back whole still showed revenue and a line that stayed showed a refund.
// On total 1,000 with line A at 200 fully refunded and line B at 800, A read 160
// earned and 40 refunded where the truth is 0 and 200, and B read 640 and 160
// where the truth is 800 and 0. The card's own total stayed right, which is why no
// screenshot showed it - but the ranking is built from the per-product revenue, so
// a fully refunded product could outrank one that kept its money.
//
// A decision now records the lines it gave back (order_cases.decisionLines, and
// the same allocation on the decision event), so the card reads that record and
// falls back to the spread only for an order the record does not explain. The
// fallback cases below are the ones that make the fallback real: no decision at
// all, a decision that explains only part of the refund, and two decisions on one
// reopened case - which is why the read is of the events and not of the field a
// second decision overwrites.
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
import {
  recordedRefundExplains,
  refundedMinorByProduct,
  storedAllocations,
} from "@packages/utils/case-lines";
import { fetchShopTopSellingProducts } from "../../apps/seller-service/src/utils/dashboardData";

const db = prisma as any;

const product = (id: string) => ({
  id,
  title: `Product ${id}`,
  category: "Category",
  ratings: 4.5,
  images: [{ url: `https://cdn.example/${id}.png` }],
});

const order = (input: {
  id: string;
  total: number;
  refundedMinor: number | null;
  refundStatus?: string | null;
}) => ({
  id: input.id,
  total: input.total,
  refundedMinor: input.refundedMinor,
  refundOwedMinor: null,
  refundStatus: input.refundStatus ?? null,
  refundUnattributedAt: null,
  isDeleted: false,
  platformFeeMinor: 0,
  paymentMethod: "card",
});

const line = (input: {
  id: string;
  productId: string;
  price: number;
  quantity?: number;
  order: ReturnType<typeof order>;
}) => ({
  id: input.id,
  orderId: input.order.id,
  productId: input.productId,
  price: input.price,
  quantity: input.quantity ?? 1,
  order: input.order,
});

const decision = (input: {
  caseId: string;
  amountMinor: number;
  lines: Array<{ lineId: string; productId: string; amountMinor: number }>;
}) => ({
  caseId: input.caseId,
  amountMinor: input.amountMinor,
  metadata: { lines: input.lines },
});

const answerWith = (input: {
  lines: ReturnType<typeof line>[];
  cases?: Array<{ id: string; orderId: string }>;
  decisions?: ReturnType<typeof decision>[];
}) => {
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.products.findMany.mockResolvedValue([
    product("a"),
    product("b"),
    product("c"),
  ]);
  db.order_items.findMany
    .mockResolvedValueOnce(input.lines)
    .mockResolvedValueOnce(input.lines);
  db.order_cases.findMany.mockResolvedValue(input.cases ?? []);
  db.case_events.findMany.mockResolvedValue(input.decisions ?? []);
};

const rowOf = (result: any, productId: string) =>
  result.items.find((item: any) => item.id === productId);

// Total 1,000, line A 200 and line B 800, nothing refunded: the fixture every
// case below starts from.
const TWO_LINES = () => {
  const o1 = order({ id: "o1", total: 1000, refundedMinor: null });
  return [
    line({ id: "lA", productId: "a", price: 200, order: o1 }),
    line({ id: "lB", productId: "b", price: 800, order: o1 }),
  ];
};

beforeEach(() => {
  jest.clearAllMocks();
  db.order_cases.findMany.mockResolvedValue([]);
  db.case_events.findMany.mockResolvedValue([]);
});

describe("row 804: the card reads the lines a decision refunded", () => {
  it("takes the refund off the product whose line came back, not off both", async () => {
    const o1 = order({ id: "o1", total: 1000, refundedMinor: 20000, refundStatus: "refunded" });
    answerWith({
      lines: [
        line({ id: "lA", productId: "a", price: 200, order: o1 }),
        line({ id: "lB", productId: "b", price: 800, order: o1 }),
      ],
      cases: [{ id: "case-1", orderId: "o1" }],
      decisions: [
        decision({
          caseId: "case-1",
          amountMinor: 20000,
          lines: [{ lineId: "lA", productId: "a", amountMinor: 20000 }],
        }),
      ],
    });

    const result = await fetchShopTopSellingProducts("seller-1");

    // A's line came back whole: no revenue, all of it refunded.
    expect(rowOf(result, "a").revenue).toBeCloseTo(0);
    expect(rowOf(result, "a").refunded).toBeCloseTo(200);
    // B kept everything it was paid.
    expect(rowOf(result, "b").revenue).toBeCloseTo(800);
    expect(rowOf(result, "b").refunded).toBeCloseTo(0);
    // The card's totals are unchanged by the attribution: the same 800 net and
    // the same 200 refunded, only on the right product now.
    expect(result.totalRevenue).toBeCloseTo(800);
    expect(result.refundsTotal).toBeCloseTo(200);
    expect(result.grossRevenue).toBeCloseTo(1000);
  });

  it("keeps a fully refunded product out of the ranking it used to lead", async () => {
    // A was refunded in full, B kept its money, and C is a small product that
    // stayed. The old spread gave A 90 of revenue and C 50, so A ranked above C.
    const o1 = order({ id: "o1", total: 1000, refundedMinor: 90000, refundStatus: "refunded" });
    const o2 = order({ id: "o2", total: 50, refundedMinor: null });
    answerWith({
      lines: [
        line({ id: "lA", productId: "a", price: 900, order: o1 }),
        line({ id: "lB", productId: "b", price: 100, order: o1 }),
        line({ id: "lC", productId: "c", price: 50, order: o2 }),
      ],
      cases: [{ id: "case-1", orderId: "o1" }],
      decisions: [
        decision({
          caseId: "case-1",
          amountMinor: 90000,
          lines: [{ lineId: "lA", productId: "a", amountMinor: 90000 }],
        }),
      ],
    });

    const result = await fetchShopTopSellingProducts("seller-1");

    expect(rowOf(result, "a").revenue).toBeCloseTo(0);
    expect(rowOf(result, "b").revenue).toBeCloseTo(100);
    expect(rowOf(result, "c").revenue).toBeCloseTo(50);
    // B kept the most, then C, and the product that gave everything back is last.
    expect(result.items.map((item: any) => item.id)).toEqual(["b", "c", "a"]);
  });

  it("reads both decisions on a reopened case instead of the field a second one overwrites", async () => {
    // Two decisions, 100 each, on one order: the first gave line A back, the
    // second gave line B back. order_cases.decisionLines holds only the second,
    // so a reader of that field would credit A's 100 to a product that never
    // returned.
    const o1 = order({ id: "o1", total: 1000, refundedMinor: 20000, refundStatus: "refunded" });
    answerWith({
      lines: [
        line({ id: "lA", productId: "a", price: 200, order: o1 }),
        line({ id: "lB", productId: "b", price: 800, order: o1 }),
      ],
      cases: [{ id: "case-1", orderId: "o1" }],
      decisions: [
        decision({
          caseId: "case-1",
          amountMinor: 10000,
          lines: [{ lineId: "lA", productId: "a", amountMinor: 10000 }],
        }),
        decision({
          caseId: "case-1",
          amountMinor: 10000,
          lines: [{ lineId: "lB", productId: "b", amountMinor: 10000 }],
        }),
      ],
    });

    const result = await fetchShopTopSellingProducts("seller-1");

    expect(rowOf(result, "a").revenue).toBeCloseTo(100);
    expect(rowOf(result, "a").refunded).toBeCloseTo(100);
    expect(rowOf(result, "b").revenue).toBeCloseTo(700);
    expect(rowOf(result, "b").refunded).toBeCloseTo(100);
  });
});

describe("row 804: the fallback, for an order the record does not explain", () => {
  it("spreads by value when no decision recorded lines", async () => {
    const o1 = order({ id: "o1", total: 1000, refundedMinor: 20000, refundStatus: "refunded" });
    answerWith({
      lines: [
        line({ id: "lA", productId: "a", price: 200, order: o1 }),
        line({ id: "lB", productId: "b", price: 800, order: o1 }),
      ],
      cases: [],
      decisions: [],
    });

    const result = await fetchShopTopSellingProducts("seller-1");

    // The arithmetic this card used before the record existed, unchanged.
    expect(rowOf(result, "a").revenue).toBeCloseTo(160);
    expect(rowOf(result, "a").refunded).toBeCloseTo(40);
    expect(rowOf(result, "b").revenue).toBeCloseTo(640);
    expect(rowOf(result, "b").refunded).toBeCloseTo(160);
    expect(result.totalRevenue).toBeCloseTo(800);
  });

  it("falls back whole when the decision explains only part of the refund", async () => {
    // A decision gave back 100 and the order says 200 went back, so the record
    // cannot say which line the other 100 belongs to. Half-allocating it would be
    // a guess, so the whole order takes the spread.
    const o1 = order({ id: "o1", total: 1000, refundedMinor: 20000, refundStatus: "refunded" });
    answerWith({
      lines: [
        line({ id: "lA", productId: "a", price: 200, order: o1 }),
        line({ id: "lB", productId: "b", price: 800, order: o1 }),
      ],
      cases: [{ id: "case-1", orderId: "o1" }],
      decisions: [
        decision({
          caseId: "case-1",
          amountMinor: 10000,
          lines: [{ lineId: "lA", productId: "a", amountMinor: 10000 }],
        }),
      ],
    });

    const result = await fetchShopTopSellingProducts("seller-1");

    expect(rowOf(result, "a").revenue).toBeCloseTo(160);
    expect(rowOf(result, "b").revenue).toBeCloseTo(640);
  });

  it("falls back whole when a refunding decision named no lines", async () => {
    const o1 = order({ id: "o1", total: 1000, refundedMinor: 20000, refundStatus: "refunded" });
    answerWith({
      lines: [
        line({ id: "lA", productId: "a", price: 200, order: o1 }),
        line({ id: "lB", productId: "b", price: 800, order: o1 }),
      ],
      cases: [{ id: "case-1", orderId: "o1" }],
      decisions: [decision({ caseId: "case-1", amountMinor: 20000, lines: [] })],
    });

    const result = await fetchShopTopSellingProducts("seller-1");

    expect(rowOf(result, "a").revenue).toBeCloseTo(160);
    expect(rowOf(result, "b").revenue).toBeCloseTo(640);
  });
});

describe("the criterion the two services share", () => {
  it("wants every refunding decision to name lines and the amounts to add up", () => {
    const allocation = [{ lineId: "l1", productId: "p1", amountMinor: 10000 }];
    expect(
      recordedRefundExplains({
        moneyBackMinor: 10000,
        recorded: [{ amountMinor: 10000, allocations: allocation }],
      }),
    ).toBe(true);
    // Nothing went back, so there is nothing to explain.
    expect(
      recordedRefundExplains({
        moneyBackMinor: 0,
        recorded: [{ amountMinor: 10000, allocations: allocation }],
      }),
    ).toBe(false);
    // No record at all.
    expect(recordedRefundExplains({ moneyBackMinor: 10000, recorded: [] })).toBe(false);
    // The amounts disagree with the money that went back.
    expect(
      recordedRefundExplains({
        moneyBackMinor: 20000,
        recorded: [{ amountMinor: 10000, allocations: allocation }],
      }),
    ).toBe(false);
    // One decision named no lines, so the order is only partly explained.
    expect(
      recordedRefundExplains({
        moneyBackMinor: 10000,
        recorded: [
          { amountMinor: 5000, allocations: allocation },
          { amountMinor: 5000, allocations: [] },
        ],
      }),
    ).toBe(false);
  });

  it("sums the allocations per product in minor units", () => {
    const byProduct = refundedMinorByProduct([
      {
        amountMinor: 30000,
        allocations: [
          { lineId: "l1", productId: "p1", amountMinor: 10000 },
          { lineId: "l2", productId: "p1", amountMinor: 20000 },
        ],
      },
    ]);
    expect(byProduct.get("p1")).toBe(30000);
  });

  it("throws on a row it cannot read rather than reporting less money back", () => {
    expect(() => storedAllocations({ lineId: "l1" }, "case c1")).toThrow(/case c1/);
    expect(() => storedAllocations([{ lineId: "l1" }], "case c1")).toThrow(/case c1/);
  });
});
