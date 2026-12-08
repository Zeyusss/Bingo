/**
 * Row 938 against a real mongod: the two reads the seller's top-selling card now
 * makes - order_cases by orderId, and case_events by caseId with the decision kinds
 * - run through the real Prisma client, and the Json `metadata` field comes back
 * through the parser that reads it.
 *
 * The unit spec for this row fakes the door, which is exactly the shape that let
 * #1020 merge green and fail at runtime: a fake answers whatever the test wrote,
 * including a field the schema does not have. So this file seeds the collections
 * and calls the card's own function, and the card's own queries are the ones that
 * run. Nothing here is mocked except the two tables a card does not touch.
 *
 * The parser is the only place a cast appears (`event.metadata as { lines?: unknown }`),
 * so the second case below asserts what that field actually is after a round trip:
 * a plain object with a `lines` array of plain objects, not a string and not a
 * wrapper, or storedAllocations throws on it.
 *
 * Needs a replica set:
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 */
import { PrismaClient } from "@prisma/client";

const url = process.env.MONGO_TEST_URL ?? "";

const scratchDatabaseUrl = (base: string): string => {
  const parsed = new URL(base);
  const name = parsed.pathname.replace(/^\//, "") || "bingo_test";
  parsed.pathname = `/${name}_row938_top_selling`;
  return parsed.toString();
};

let prisma: PrismaClient;
let fetchShopTopSellingProducts: (sellerId: string) => Promise<any>;
let storedAllocations: (value: unknown, context?: string) => any[];

const hexId = (seed: string) => seed.padEnd(24, "0").slice(0, 24);
const SHOP = hexId("a1");
const SELLER = hexId("a2");
const BUYER = hexId("a3");
const PRODUCT_A = hexId("b1");
const PRODUCT_B = hexId("b2");
const ORDER = hexId("c1");
const LINE_A = hexId("d1");
const LINE_B = hexId("d2");
const CASE = hexId("e1");

beforeAll(async () => {
  if (!/replicaSet|mongodb\+srv/.test(url)) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'.",
    );
  }
  process.env.DATABASE_URL = scratchDatabaseUrl(url);
  prisma = require("@packages/libs/prisma").default as PrismaClient;
  ({ fetchShopTopSellingProducts } = require("../../apps/seller-service/src/utils/dashboardData"));
  ({ storedAllocations } = require("@packages/utils/case-lines"));
});

afterAll(async () => {
  await prisma?.$disconnect();
});

beforeEach(async () => {
  await prisma.case_events.deleteMany({});
  await prisma.order_cases.deleteMany({});
  await prisma.order_items.deleteMany({});
  await prisma.orders.deleteMany({});
  await prisma.products.deleteMany({});
  await prisma.shops.deleteMany({});

  await prisma.shops.create({
    data: {
      id: SHOP,
      sellerId: SELLER,
      name: "Rug shop",
      slug: "rug-shop",
      address: "Cairo",
      ratings: 4.5,
    } as any,
  });
  for (const [id, title] of [
    [PRODUCT_A, "Rug"],
    [PRODUCT_B, "Lamp"],
  ] as const) {
    await prisma.products.create({
      data: {
        id,
        shopId: SHOP,
        title,
        slug: `product-${id}`,
        category: "home",
        subCategory: "rugs",
        short_description: title,
        detailed_description: title,
        regular_price: 100,
        custom_properties: {},
        ratings: 4.5,
        stock: 5,
        status: "Active",
      } as any,
    });
  }
  // Total 1,000, and 200 given back: the buyer paid 1,000, kept 800.
  await prisma.orders.create({
    data: {
      id: ORDER,
      shopId: SHOP,
      userId: BUYER,
      products: [PRODUCT_A, PRODUCT_B],
      total: 1000,
      status: "Paid",
      isDeleted: false,
      paymentMethod: "card",
      platformFeeMinor: 0,
      refundedMinor: 20000,
      refundStatus: "refunded",
      discountAmount: 0,
    } as any,
  });
  await prisma.order_items.create({
    data: { id: LINE_A, orderId: ORDER, productId: PRODUCT_A, quantity: 1, price: 200 } as any,
  });
  await prisma.order_items.create({
    data: { id: LINE_B, orderId: ORDER, productId: PRODUCT_B, quantity: 1, price: 800 } as any,
  });
});

it("takes the refund off the product whose line came back, on a real client", async () => {
  await prisma.order_cases.create({
    data: {
      id: CASE,
      orderId: ORDER,
      helpRequestId: hexId("f1"),
      userId: BUYER,
      shopId: SHOP,
      type: "refund",
      decisionOutcome: "partial_refund",
      decisionAmountMinor: 20000,
      decisionLines: [{ lineId: LINE_A, productId: PRODUCT_A, amountMinor: 20000 }],
    } as any,
  });
  await prisma.case_events.create({
    data: {
      caseId: CASE,
      kind: "decision",
      actorType: "admin",
      amountMinor: 20000,
      metadata: { lines: [{ lineId: LINE_A, productId: PRODUCT_A, amountMinor: 20000 }] },
    } as any,
  });

  const result = await fetchShopTopSellingProducts(SELLER);
  const row = (id: string) => result.items.find((item: any) => item.id === id);

  expect(row(PRODUCT_A).revenue).toBeCloseTo(0);
  expect(row(PRODUCT_A).refunded).toBeCloseTo(200);
  expect(row(PRODUCT_B).revenue).toBeCloseTo(800);
  expect(row(PRODUCT_B).refunded).toBeCloseTo(0);
  expect(result.totalRevenue).toBeCloseTo(800);
  expect(result.refundsTotal).toBeCloseTo(200);
});

it("reads both decisions of a reopened case, and metadata round-trips as the parser expects", async () => {
  await prisma.order_cases.create({
    data: {
      id: CASE,
      orderId: ORDER,
      helpRequestId: hexId("f1"),
      userId: BUYER,
      shopId: SHOP,
      type: "refund",
      decisionOutcome: "partial_refund",
      decisionAmountMinor: 10000,
      // The field a second decision overwrites: the first decision's lines are gone
      // from here, which is why the card reads the events instead.
      decisionLines: [{ lineId: LINE_B, productId: PRODUCT_B, amountMinor: 10000 }],
    } as any,
  });
  await prisma.case_events.create({
    data: {
      caseId: CASE,
      kind: "decision",
      actorType: "admin",
      amountMinor: 10000,
      metadata: { lines: [{ lineId: LINE_A, productId: PRODUCT_A, amountMinor: 10000 }] },
    } as any,
  });
  await prisma.case_events.create({
    data: {
      caseId: CASE,
      kind: "auto_decision",
      actorType: "system",
      amountMinor: 10000,
      metadata: { lines: [{ lineId: LINE_B, productId: PRODUCT_B, amountMinor: 10000 }] },
    } as any,
  });

  // The shape the read gets back, asserted rather than assumed: a plain object, with
  // a `lines` array of plain objects whose numbers came back as numbers.
  const events = await prisma.case_events.findMany({
    where: { caseId: { in: [CASE] }, kind: { in: ["decision", "auto_decision"] } },
    select: { caseId: true, amountMinor: true, metadata: true },
  });
  expect(events).toHaveLength(2);
  const metadata = events[0].metadata as any;
  expect(typeof metadata).toBe("object");
  expect(Array.isArray(metadata.lines)).toBe(true);
  expect(typeof metadata.lines[0].amountMinor).toBe("number");
  expect(storedAllocations(metadata.lines, "the refund allocation on a live case")).toEqual([
    { lineId: LINE_A, productId: PRODUCT_A, amountMinor: 10000 },
  ]);

  const result = await fetchShopTopSellingProducts(SELLER);
  const row = (id: string) => result.items.find((item: any) => item.id === id);

  // 100 back on A's line and 100 on B's, which is the whole 200 the order gave back,
  // so the record explains the order and the card uses it rather than the spread.
  expect(row(PRODUCT_A).revenue).toBeCloseTo(100);
  expect(row(PRODUCT_A).refunded).toBeCloseTo(100);
  expect(row(PRODUCT_B).revenue).toBeCloseTo(700);
  expect(row(PRODUCT_B).refunded).toBeCloseTo(100);
});

it("falls back to the spread when the order's refund has no decision behind it", async () => {
  const result = await fetchShopTopSellingProducts(SELLER);
  const row = (id: string) => result.items.find((item: any) => item.id === id);

  // The arithmetic this card read before the record existed, unchanged.
  expect(row(PRODUCT_A).revenue).toBeCloseTo(160);
  expect(row(PRODUCT_A).refunded).toBeCloseTo(40);
  expect(row(PRODUCT_B).revenue).toBeCloseTo(640);
  expect(row(PRODUCT_B).refunded).toBeCloseTo(160);
});
