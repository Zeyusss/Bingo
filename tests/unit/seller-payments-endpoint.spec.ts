// The seller payments endpoint: one place that answers "what did this shop earn".
//
// Row 16 of the merged audit. The page used to add up its own rows and recompute
// the platform fee from a 0.1 literal; the fee it recomputed was not always the
// fee the server charged. These tests pin the three things that make the number
// trustworthy: it covers every order the filter matches rather than the page,
// the fee per order comes from the server's one rate, and a cash order is
// reported as carrying no fee because nothing was taken for it.
//
// The where clause is compared against the seller order list's, because the two
// lists answer the same question over the same rows: a filter that drifts
// between them is a total that disagrees with the list beside it.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    orders: { findMany: jest.fn(), count: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import {
  buildSellerPaymentsWhere,
  getSellerPayments,
} from "../../apps/order-service/src/controllers/order";
import { getSellerOrders } from "../../apps/order-service/src/controllers/order/orders";
import { PLATFORM_FEE_RATE, platformFee } from "@packages/utils/platform-fee";

const db = prisma as any;

const makeRes = () => {
  const res: any = { statusCode: 0, body: undefined };
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((body: any) => {
    res.body = body;
    return res;
  });
  return res;
};

const pageOrder = (id: string, total: number, paymentMethod = "Credit Card") => ({
  id,
  total,
  paymentMethod,
  status: "Paid",
  createdAt: new Date("2026-12-01T10:00:00.000Z"),
  user: { name: "Buyer" },
});

const call = async (query: Record<string, string> = {}) => {
  const req: any = { seller: { id: "seller-1" }, query: { page: "1", limit: "10", ...query } };
  const res = makeRes();
  const next = jest.fn();
  await getSellerPayments(req, res, next);
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.orders.findMany.mockResolvedValue([]);
  db.orders.count.mockResolvedValue(0);
});

describe("getSellerPayments summary", () => {
  it("totals every order the filter matches, not the page it returned", async () => {
    // The page is ten rows; the filter matches twenty-five. Both reads come from
    // the same collection, so the mock tells them apart the way the handler does:
    // the page read carries a take.
    const all = Array.from({ length: 25 }, (_, i) => pageOrder(`o${i}`, 1000));
    db.orders.findMany.mockImplementation(async (args: any) =>
      args?.take ? all.slice(0, 10) : all,
    );

    const { res } = await call();

    expect(res.statusCode).toBe(200);
    expect(res.body.payments).toHaveLength(10);
    expect(res.body.summary.totalRevenue).toBe(25000);
    expect(res.body.summary.totalPayments).toBe(25);
    // Ten rows on the page add up to 10,000. That was the old Total Revenue.
    expect(res.body.summary.totalRevenue).not.toBe(10000);
  });

  it("reports the fee the server charges, and no fee on a cash order", async () => {
    const rows = [
      pageOrder("card", 1000, "Credit Card"),
      pageOrder("cash", 1000, "Cash on Delivery"),
    ];
    db.orders.findMany.mockImplementation(async (args: any) => (args?.take ? rows : rows));

    const { res } = await call();

    const card = res.body.payments.find((p: any) => p.id === "card");
    const cash = res.body.payments.find((p: any) => p.id === "cash");
    expect(card.platformFee).toBe(1000 * PLATFORM_FEE_RATE);
    expect(card.sellerEarning).toBe(1000 - card.platformFee);
    expect(cash.platformFee).toBe(0);
    expect(cash.sellerEarning).toBe(1000);
    expect(res.body.summary.platformFeeTotal).toBe(100);
    expect(res.body.summary.sellerEarnings).toBe(1900);
  });

  it("counts collected money only: the set is Paid whatever the query asks for", async () => {
    db.orders.findMany.mockImplementation(async () => []);

    await call({ status: "all" });

    const where = db.orders.findMany.mock.calls.at(-1)?.[0]?.where;
    expect(where.status).toBe("Paid");
  });

  it("refuses a delivery status no order can hold instead of dropping it", async () => {
    const { res } = await call({ deliveryStatus: "Processing" });
    expect(res.statusCode).toBe(400);
    expect(db.orders.findMany).not.toHaveBeenCalled();
  });
});

describe("what the summary counts is what the shop kept (row 407)", () => {
  // A row of data where the old arithmetic is wrong, in the shape a refund makes:
  // three orders of 1,000 EGP, one untouched, one refunded in full, one refunded
  // by 400. The endpoint used to sum `total` and charge the fee on it, so the
  // page said 3,000 revenue and 2,700 earnings - and the dashboard card beside it,
  // which sums netRevenueOf, said 1,600. The seller was reading two different
  // answers to "what did I earn" on two screens, and the payments page was the
  // one that was wrong.
  const refunded = (id: string, refundedMinor: number | null, refundStatus: string | null) => ({
    ...pageOrder(id, 1000),
    refundedMinor,
    refundStatus,
    refundUnattributedAt: null,
  });

  it("subtracts refunds from revenue, from the fee and from the earnings", async () => {
    const rows = [
      refunded("kept", null, null),
      refunded("refunded-in-full", 100000, "refunded"),
      refunded("refunded-by-400", 40000, "refunded"),
    ];
    db.orders.findMany.mockImplementation(async (args: any) => (args?.take ? rows : rows));

    const { res } = await call();

    // Old: 3000 revenue, 300 fee, 2700 earnings. New: what the shop kept.
    expect(res.body.summary.totalRevenue).toBe(1600);
    expect(res.body.summary.platformFeeTotal).toBe(160);
    expect(res.body.summary.sellerEarnings).toBe(1440);
    // The count is still every order that took money: netting a refund must not
    // turn the list into a shorter list.
    expect(res.body.summary.totalPayments).toBe(3);
  });

  it("prints the same net figure on the row as in the summary", async () => {
    const rows = [
      refunded("kept", null, null),
      refunded("refunded-in-full", 100000, "refunded"),
      refunded("refunded-by-400", 40000, "refunded"),
    ];
    db.orders.findMany.mockImplementation(async (args: any) => (args?.take ? rows : rows));

    const { res } = await call();

    const byId = (id: string) => res.body.payments.find((p: any) => p.id === id);
    expect(byId("kept").sellerEarning).toBe(900);
    expect(byId("refunded-in-full").sellerEarning).toBe(0);
    expect(byId("refunded-by-400").sellerEarning).toBe(540);
    // The row's earning and the summary's total are the same quantity, so the page
    // cannot show a row that adds up to more than the number above it.
    const rowsSum = res.body.payments.reduce((sum: number, p: any) => sum + p.sellerEarning, 0);
    expect(rowsSum).toBeCloseTo(res.body.summary.sellerEarnings, 10);
  });

  it("counts a refund that is only reserved at its full value, not as money returned", async () => {
    // refundRecord writes the whole total into refundedMinor the moment a refund
    // is committed, under a status that is not "refunded". That is a reservation
    // a case decision is capped against, not money that has gone back, and
    // netRevenueOf says so. The endpoint inherits that rule rather than
    // subtracting the column, which would show a refund on an order whose money
    // has not moved.
    const rows = [refunded("reserved", 100000, "pending")];
    db.orders.findMany.mockImplementation(async (args: any) => (args?.take ? rows : rows));

    const { res } = await call();

    expect(res.body.summary.totalRevenue).toBe(1000);
    expect(res.body.summary.sellerEarnings).toBe(900);
  });

  it("asks the database for the refund columns it now depends on", async () => {
    // A test with a mocked query proves the mapping, not the query. This one
    // proves the one part of the query it can: the summary read selects the
    // columns netRevenueOf reads, so a later edit that drops them fails here
    // instead of silently reporting every refunded order at full value.
    await call();

    const summaryRead = db.orders.findMany.mock.calls.at(-1)?.[0];
    expect(summaryRead?.select?.refundedMinor).toBe(true);
    expect(summaryRead?.select?.refundStatus).toBe(true);
    expect(summaryRead?.select?.refundUnattributedAt).toBe(true);
    expect(summaryRead?.select?.total).toBe(true);
  });
});

describe("the payments filter matches the seller order list's", () => {
  const shapes: Record<string, string>[] = [
    {},
    { search: "buyer+tag@example.com" },
    { search: "ab12cd" },
    { deliveryStatus: "Ordered" },
    { deliveryStatus: "Delivered" },
    { dateFrom: "2026-11-01", dateTo: "2026-11-30" },
    { search: "ab12cd", deliveryStatus: "Ordered", dateFrom: "2026-11-01" },
  ];

  it.each(shapes)("builds the same where as getSellerOrders for %j", async (query) => {
    const built = buildSellerPaymentsWhere(query, "shop-1");
    expect("where" in built).toBe(true);

    const req: any = { seller: { id: "seller-1" }, query: { page: "1", limit: "10", status: "Paid", ...query } };
    const res = makeRes();
    await getSellerOrders(req, res, jest.fn());
    const listWhere = db.orders.findMany.mock.calls.at(-1)?.[0]?.where;

    expect((built as any).where).toEqual(listWhere);
  });
});

describe("the fee this endpoint reports comes from the one shared definition", () => {
  // The rate used to exist in four places; packages/utils/platform-fee is now the
  // only one, and the payment intent is charged from it (payment.ts imports
  // platformFeeMinorUnits). So the assertion is not "two copies agree" - there
  // are no two copies - but "the number this endpoint reports is that module's
  // number", which is what makes the seller's fee and the intent's fee the same
  // money.
  it("reports the shared module's fee, in major units, floored the way Stripe floors it", async () => {
    const rows = [pageOrder("a", 1000), pageOrder("b", 999.99), pageOrder("c", 0.04)];
    db.orders.findMany.mockImplementation(async (args: any) => (args?.take ? rows : rows));

    const { res } = await call();

    for (const row of res.body.payments) {
      expect(row.platformFee).toBe(platformFee(row.total));
      expect(row.sellerEarning).toBeCloseTo(row.total - platformFee(row.total), 10);
    }
    // The floored case: 10% of 0.04 EGP is 0.4 piastres, and the intent never
    // charged a fraction of a piastre, so the fee is zero rather than 0.004.
    expect(res.body.payments.find((p: any) => p.id === "c").platformFee).toBe(0);
  });
});
