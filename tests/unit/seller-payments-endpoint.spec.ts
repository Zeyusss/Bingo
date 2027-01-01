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
    // The shop-scope read: a shop's orders keyed two ways (ObjectId and string).
    orders: { findMany: jest.fn(), count: jest.fn(), aggregateRaw: jest.fn(async () => []) },
  },
}));

import prisma from "@packages/libs/prisma";
import {
  buildSellerPaymentsWhere,
  getSellerPayments,
} from "../../apps/order-service/src/controllers/order";
import { getSellerOrders } from "../../apps/order-service/src/controllers/order/orders";
import { PLATFORM_FEE_RATE, platformFeeMinorUnits } from "@packages/utils/platform-fee";
import { EMPTY_ORDER_STATE } from "@packages/utils/order-state";
import { withShopScope } from "../../packages/utils/shop-scoped-orders";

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
  // What payment.ts writes when it mints the intent: the same number the intent
  // carries in metadata. A fixture without it would be an order whose fee was
  // never recorded, which is its own case below.
  platformFeeMinor: platformFeeMinorUnits(total, PLATFORM_FEE_RATE),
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

  it("counts an unverified refund in its own count, never in the total", async () => {
    // Verification outranks price: the provider has not been read, so a capped unverified row
    // is neither a figure to send nor a row missing a price. It gets a count that names itself
    // so the page can say which of the three things it is looking at.
    db.orders.findMany.mockResolvedValue([
      { ...pageOrder("o1", 300), refundStatus: "unverified", refundOwedMinor: 45000 },
      { ...pageOrder("o2", 100), refundStatus: "manual", refundOwedMinor: null },
    ]);

    const { res } = await call();

    expect(res.body.summary.owedTotal).toBe(0);
    expect(res.body.summary.owedVerifyingCount).toBe(1);
    expect(res.body.summary.owedUnknownCount).toBe(1);
  });

  it("sends each row the word its Status column prints, from the same reading as the counts", async () => {
    // The table printed the raw collection status, so every one of these rows read a green
    // "Paid" while the counts above named them. The word is computed where the counts are, so
    // the two cannot name different populations.
    db.orders.findMany.mockImplementation(async (args: any) => {
      const rows = [
        { ...pageOrder("o1", 300), refundStatus: "refunded", refundSettledMinor: 30000 },
        { ...pageOrder("o2", 300), refundStatus: "unverified", refundOwedMinor: 30000 },
        { ...pageOrder("o3", 300), refundStatus: "manual", refundOwedMinor: null },
        pageOrder("o4", 300),
      ];
      return args?.take ? rows : rows;
    });

    const { res } = await call();

    expect(res.body.payments.map((payment: any) => payment.paymentWord)).toEqual([
      "Refund issued",
      "Refund not confirmed",
      "Refund pending",
      "Paid",
    ]);
    // And the status those rows carry is still "Paid" on every one of them, which is what the
    // column used to print.
    expect(res.body.payments.every((payment: any) => payment.status === "Paid")).toBe(true);
  });

  it("reports nothing owed on the three healthy orders that used to add up to 2,700.00", async () => {
    // The tile read the sum of every paid order's total, because a healthy order carries
    // no refundStatus and the reader priced a null status as a cap of the whole order.
    // 300 + 1,500 + 900 was 2,700.00 of money the platform was not holding.
    const rows = [pageOrder("a", 300), pageOrder("b", 1500), pageOrder("c", 900)];
    db.orders.findMany.mockImplementation(async (args: any) => (args?.take ? rows : rows));

    const { res } = await call();

    expect(res.body.summary.totalPayments).toBe(3);
    expect(res.body.summary.totalRevenue).toBe(2700);
    expect(res.body.summary.owedTotal).toBe(0);
  });

  it("prices a row the snapshot carries a commitment for, instead of counting it unknown", async () => {
    // The row this cut is about: no cap column, and a fold that carries the commitment. The loop
    // called `refundOwedReading(order)` with no log, so this row answered `unpriced` and landed in
    // `owedUnknownCount` while the same endpoint built the fold sixty lines below and handed it to
    // the payload - the seller's own summary saying "one refund nobody priced" about a row whose
    // order card printed the figure.
    //
    // The second row is the control and it is the half that keeps the fix honest: no snapshot at
    // all, so the fold is null and the row stays unknown. A fix that priced both would be reading
    // a commitment out of nothing.
    const snapshot = { ...EMPTY_ORDER_STATE, version: 1, committedMinor: 9000, refundedMinor: 0 };
    const rows = [
      {
        ...pageOrder("priced-by-the-fold", 300),
        refundStatus: "manual",
        refundOwedMinor: null,
        stateProjection: snapshot,
        stateVersion: 1,
      },
      { ...pageOrder("no-snapshot", 300), refundStatus: "manual", refundOwedMinor: null },
    ];
    db.orders.findMany.mockImplementation(async (args: any) => (args?.take ? rows : rows));

    const { res } = await call();

    expect(res.body.summary.owedTotal).toBe(90);
    expect(res.body.summary.owedUnknownCount).toBe(1);

    // And the row itself carries the reading the total was priced from, so the Owed column under
    // the total cannot print "No cap recorded" about a row the total just priced. Without this the
    // summary and the row beside it disagree - the exact defect the comment above the total is
    // about, moved one layer out.
    const priced = res.body.payments.find((payment: any) => payment.id === "priced-by-the-fold");
    const unpriced = res.body.payments.find((payment: any) => payment.id === "no-snapshot");
    expect(priced.owedReading).toEqual({ kind: "priced", owedMinor: 9000 });
    expect(unpriced.owedReading).toEqual({ kind: "unpriced" });
  });

  it("still reports a queued refund on the tile", async () => {
    // The other side of the same tile: a row with a refund queued and a cap recorded is
    // money still to send, and it has to survive the fix.
    const queued = { ...pageOrder("q", 300), refundStatus: "manual", refundOwedMinor: 200_00 };
    const rows = [pageOrder("a", 300), queued];
    db.orders.findMany.mockImplementation(async (args: any) => (args?.take ? rows : rows));

    const { res } = await call();

    expect(res.body.summary.owedTotal).toBe(200);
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

describe("the refunds behind the net figure (row 407)", () => {
  it("reports what was taken and what went back, and the two explain the net", async () => {
    const rows = [
      pageOrder("kept", 1000),
      // A fully refunded order: still `Paid`, worth nothing to the shop.
      { ...pageOrder("refunded", 400), refundedMinor: 40000, refundStatus: "refunded" },
      // Partly refunded and settled: keeps 750 of its 1000.
      { ...pageOrder("part", 1000), refundedMinor: 25000, refundStatus: "refunded" },
    ];
    db.orders.findMany.mockImplementation(async (args: any) => (args?.take ? rows : rows));

    const { res } = await call();

    // 2400 through the shop, 650 given back, 1750 kept.
    expect(res.body.summary.grossRevenue).toBe(2400);
    expect(res.body.summary.refundsTotal).toBe(650);
    expect(res.body.summary.totalRevenue).toBe(1750);
    // The two lines the page prints beside the net have to add up to it, or the
    // explanation is its own disagreement.
    expect(res.body.summary.grossRevenue - res.body.summary.refundsTotal).toBeCloseTo(
      res.body.summary.totalRevenue,
      10,
    );
  });

  it("does not count a reservation as money returned", async () => {
    const rows = [{ ...pageOrder("reserved", 500), refundedMinor: 50000, refundStatus: "manual_pending" }];
    db.orders.findMany.mockImplementation(async (args: any) => (args?.take ? rows : rows));

    const { res } = await call();

    expect(res.body.summary.totalRevenue).toBe(500);
    expect(res.body.summary.grossRevenue).toBe(500);
    expect(res.body.summary.refundsTotal).toBe(0);
  });

  it("does not count a partial refund as returned before it settles (row 840)", async () => {
    // A partial under "pending" has been asked for, not settled. The status
    // table decides, so nothing is subtracted and the refunds line stays at zero
    // until the money is actually out.
    const rows = [{ ...pageOrder("inflight", 500), refundedMinor: 25000, refundStatus: "pending" }];
    db.orders.findMany.mockImplementation(async (args: any) => (args?.take ? rows : rows));

    const { res } = await call();

    expect(res.body.summary.totalRevenue).toBe(500);
    expect(res.body.summary.grossRevenue).toBe(500);
    expect(res.body.summary.refundsTotal).toBe(0);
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

    // The shop scope is applied by both handlers after their own filters, through the one helper -
    // the double answers no string-keyed ids here, so this is the plain typed arm. Applying it to the
    // payments side rather than comparing the raw builders keeps the two comparable now that neither
    // carries a top-level `shopId`.
    const paymentsWhere = withShopScope({ ...(built as any).where }, "shop-1", []);
    expect(paymentsWhere).toEqual(listWhere);
  });

  it("scopes both lists by the shop the same way when the shop has string-keyed orders", async () => {
    // The clause the two endpoints must agree on is the one this whole cut is about, so the parity
    // above is also asserted with the anomaly present rather than only on the empty case.
    db.orders.aggregateRaw.mockResolvedValue([{ _id: { $oid: "string-keyed" } }]);

    const req: any = { seller: { id: "seller-1" }, query: { page: "1", limit: "10", status: "Paid" } };
    await getSellerOrders(req, makeRes(), jest.fn());
    const listWhere = db.orders.findMany.mock.calls.at(-1)?.[0]?.where;

    const paymentsWhere = withShopScope(
      { ...(buildSellerPaymentsWhere({}, "shop-1") as any).where },
      "shop-1",
      ["string-keyed"],
    );
    expect(paymentsWhere).toEqual(listWhere);
    expect(listWhere.AND).toEqual([{ OR: [{ shopId: "shop-1" }, { id: { in: ["string-keyed"] } }] }]);
  });
});

describe("the fee is the one recorded on the order, not the current rate", () => {
  // `orders.platformFeeMinor` is written when the payment intent is minted, from
  // the same number the intent carries as `application_fee_amount` - so it is what
  // the platform actually took. This endpoint used to apply `PLATFORM_FEE_RATE` at
  // render time instead, which restated every historical order's fee whenever the
  // constant moved, and disagreed with the refund, which follows the recorded fee
  // (`processRefund` sends `refund_application_fee` from the intent). The first
  // case carries a fee the rate cannot produce, so the formula cannot pass it.
  it("reports the recorded platformFeeMinor where the rate would say otherwise", async () => {
    const rows = [{ ...pageOrder("a", 1000), platformFeeMinor: 1500 }];
    db.orders.findMany.mockImplementation(async (args: any) => (args?.take ? rows : rows));

    const { res } = await call();

    expect(res.body.payments[0].platformFee).toBe(15);
    expect(res.body.payments[0].sellerEarning).toBe(985);
    expect(res.body.summary.platformFeeTotal).toBe(15);
    expect(res.body.summary.sellerEarnings).toBe(985);
    // The rate would have said 100.00 and left the shop 900.00.
    expect(res.body.payments[0].platformFee).not.toBe(1000 * PLATFORM_FEE_RATE);
  });

  // Zero is a rate an admin can set - a waived commission - so a card order can
  // carry a recorded zero. The marker the fee write puts down with it is what
  // says so: the shop keeps the whole total, and the order belongs in the totals
  // rather than in the count of orders whose fee is unknown.
  it("reads a marked zero commission as a recorded zero, not an unknown fee", async () => {
    const rows = [
      {
        ...pageOrder("waived", 1000),
        platformFeeMinor: 0,
        platformFeeRecordedAt: new Date("2026-12-01T10:00:05.000Z"),
      },
    ];
    db.orders.findMany.mockImplementation(async (args: any) => (args?.take ? rows : rows));

    const { res } = await call();

    expect(res.body.payments[0].feeRecorded).toBe(true);
    expect(res.body.payments[0].platformFee).toBe(0);
    expect(res.body.payments[0].sellerEarning).toBe(1000);
    expect(res.body.summary.unrecordedFeePayments).toBe(0);
    expect(res.body.summary.platformFeeTotal).toBe(0);
    // The full 1,000, not 0: a null earning used to drop the order out of this
    // total, which is the collapse this case exists to stop.
    expect(res.body.summary.sellerEarnings).toBe(1000);
  });

  // The same column without the marker is a fee that was never written - a
  // legacy row, or a write that failed and was logged. It stays unknown: the row
  // says so, its revenue still counts, and it stays out of the fee and earning
  // totals rather than crediting the shop the platform's cut.
  it("names what the rows it left out are worth, not only how many there are", async () => {
    // One order with a recorded fee and one without. The earnings figure counts the first and
    // not the second - that is deliberate, the second's earning is unknown - so the response
    // carries the second's order value beside the count. A count with no figure is a number a
    // seller cannot reconcile against anything on the screen.
    const rows = [
      { ...pageOrder("priced", 1000) },
      { ...pageOrder("unpriced", 2500), platformFeeMinor: 0 },
    ];
    db.orders.findMany.mockImplementation(async (args: any) => (args?.take ? rows : rows));

    const { res } = await call();

    expect(res.body.summary.unrecordedFeePayments).toBe(1);
    expect(res.body.summary.unrecordedFeeTotal).toBe(2500);
    // The figure the totals carry is the priced order's alone.
    expect(res.body.summary.sellerEarnings).toBe(900);
  });

  it("still reports an unmarked zero as not recorded", async () => {
    const rows = [{ ...pageOrder("legacy", 1000), platformFeeMinor: 0 }];
    db.orders.findMany.mockImplementation(async (args: any) => (args?.take ? rows : rows));

    const { res } = await call();

    expect(res.body.payments[0].feeRecorded).toBe(false);
    expect(res.body.payments[0].platformFee).toBeNull();
    expect(res.body.payments[0].sellerEarning).toBeNull();
    expect(res.body.summary.unrecordedFeePayments).toBe(1);
    expect(res.body.summary.sellerEarnings).toBe(0);
    expect(res.body.summary.totalRevenue).toBe(1000);
  });

  // The coupon comes out of the shop's share, so the fee on a coupon order is
  // taken on what the order was worth before the code, and the shop is left
  // exactly the discount short. Two orders of the same pre-coupon value, one of
  // them carrying a 200 code, is the whole rule in one comparison: the coded shop
  // earns 700 where the plain one earns 900, and the 200 between them is the
  // discount, not a share of it.
  it("leaves a coupon order's shop exactly the discount short", async () => {
    // What payment.ts records on a coupon order: the rate applied to 1,000, not
    // to the 800 the buyer paid.
    const coded = {
      ...pageOrder("coded", 800),
      discountAmount: 200,
      platformFeeMinor: platformFeeMinorUnits(800 + 200, PLATFORM_FEE_RATE),
    };
    const plain = pageOrder("plain", 1000);
    const rows = [coded, plain];
    db.orders.findMany.mockImplementation(async (args: any) => (args?.take ? rows : rows));

    const { res } = await call();

    expect(res.body.payments[0].platformFee).toBe(100);
    expect(res.body.payments[0].sellerEarning).toBe(700);
    // The rate applied to the charge would have said 80 and left the shop 720.
    expect(res.body.payments[0].platformFee).not.toBe(800 * PLATFORM_FEE_RATE);
    // Same pre-coupon value, no code: 900. The gap is the whole discount.
    expect(res.body.payments[1].sellerEarning - res.body.payments[0].sellerEarning).toBe(200);
    // And on each order the two shares still exhaust what the buyer paid.
    expect(res.body.payments[0].platformFee + res.body.payments[0].sellerEarning).toBe(800);
    expect(res.body.payments[1].platformFee + res.body.payments[1].sellerEarning).toBe(1000);
    // The summary adds the rows up rather than recomputing anything.
    expect(res.body.summary.platformFeeTotal).toBe(200);
    expect(res.body.summary.sellerEarnings).toBe(1600);
  });

  it("splits the recorded fee with a refund the way Stripe reverses it", async () => {
    // 400 of 1,000 given back, so the fee that stays is the share of the charge
    // that stayed: 1,500 minor units * 600 / 1,000 = 900, not the rate's 60.00.
    const rows = [
      {
        ...pageOrder("partial", 1000),
        platformFeeMinor: 1500,
        refundedMinor: 40000,
        refundStatus: "refunded",
        refundUnattributedAt: null,
      },
    ];
    db.orders.findMany.mockImplementation(async (args: any) => (args?.take ? rows : rows));

    const { res } = await call();

    expect(res.body.payments[0].platformFee).toBe(9);
    expect(res.body.payments[0].sellerEarning).toBe(591);
    expect(res.body.summary.platformFeeTotal).toBe(9);
  });

  it("keeps the whole recorded fee while a refund is only a reservation", async () => {
    // refundRecord writes the whole total with a status that is not "refunded":
    // the money has not moved, so neither the revenue nor the fee move.
    const rows = [
      {
        ...pageOrder("reserved", 1000),
        platformFeeMinor: 1500,
        refundedMinor: 100000,
        refundStatus: "pending",
        refundUnattributedAt: null,
      },
    ];
    db.orders.findMany.mockImplementation(async (args: any) => (args?.take ? rows : rows));

    const { res } = await call();

    expect(res.body.payments[0].platformFee).toBe(15);
    expect(res.body.payments[0].sellerEarning).toBe(985);
  });

  it("carries no fee on a cash order even when the column holds one", async () => {
    // Nothing was taken online for a cash order, so there is no intent and no
    // application fee; the branch is the payment method, not the column.
    const rows = [{ ...pageOrder("cash", 1000, "Cash on Delivery"), platformFeeMinor: 10000 }];
    db.orders.findMany.mockImplementation(async (args: any) => (args?.take ? rows : rows));

    const { res } = await call();

    expect(res.body.payments[0].platformFee).toBe(0);
    expect(res.body.payments[0].sellerEarning).toBe(1000);
  });

  it("says the fee is not recorded rather than reporting it as none", async () => {
    // A row written before the column existed, or one whose write in payment.ts
    // failed and was logged. The column defaults to 0, so on a card order a 0
    // cannot be told apart from "never written" - and reporting that as no fee
    // would hand the platform's cut to the shop. The fee and the earning are
    // unknown; the revenue is not, so it still counts.
    const rows = [
      { ...pageOrder("legacy", 1000), platformFeeMinor: 0 },
      pageOrder("recorded", 1000),
    ];
    db.orders.findMany.mockImplementation(async (args: any) => (args?.take ? rows : rows));

    const { res } = await call();

    const byId = (id: string) => res.body.payments.find((p: any) => p.id === id);
    expect(byId("legacy").platformFee).toBeNull();
    expect(byId("legacy").sellerEarning).toBeNull();
    expect(byId("legacy").feeRecorded).toBe(false);
    expect(byId("recorded").feeRecorded).toBe(true);

    // The summary counts what it can: revenue over both rows, fee and earnings
    // over the one whose fee is recorded, and the number it left out, so a
    // partial total cannot be read as a whole one.
    expect(res.body.summary.totalRevenue).toBe(2000);
    expect(res.body.summary.platformFeeTotal).toBe(100);
    expect(res.body.summary.sellerEarnings).toBe(900);
    expect(res.body.summary.unrecordedFeePayments).toBe(1);
  });

  it("does not invent a fraction of a piastre", async () => {
    // 10% of 0.04 EGP is 0.4 piastres, and the intent never charged a fraction of
    // a piastre: platformFeeMinorUnits floors it, so what payment.ts records is 0
    // - which this reports as not recorded, not as a fee of nothing.
    const rows = [pageOrder("c", 0.04)];
    db.orders.findMany.mockImplementation(async (args: any) => (args?.take ? rows : rows));

    const { res } = await call();

    expect(res.body.payments[0].platformFee).toBeNull();
    expect(res.body.payments[0].feeRecorded).toBe(false);
    expect(res.body.summary.unrecordedFeePayments).toBe(1);
  });

  it("asks the database for the fee column it now depends on", async () => {
    await call();

    const summaryRead = db.orders.findMany.mock.calls.at(-1)?.[0];
    expect(summaryRead?.select?.platformFeeMinor).toBe(true);
    expect(summaryRead?.select?.total).toBe(true);
  });
});

describe("a held refund nobody priced", () => {
  it("is counted beside the owed total instead of adding a silent zero to it", async () => {
    // One row the queue priced (150.00) and one it could not (no cap, status manual):
    // `refundOwedOf` answers the whole order for the second (measured, not zero), so without
    // the classification the total counts a refund nobody priced at the order's full value -
    // the inversion this row is about.
    db.shops.findUnique.mockResolvedValue({ id: "shop-1", sellerId: "seller-1" });
    db.orders.findMany.mockResolvedValue([
      {
        _id: "o1",
        total: 300,
        status: "Paid",
        refundStatus: "manual",
        refundOwedMinor: 15000,
        refundedMinor: 0,
        refundSettledMinor: 0,
        refundUnattributedAt: null,
        paymentMethod: "Credit Card",
        platformFeeMinor: 1000,
        sellerEarningMinor: 29000,
        createdAt: new Date("2026-12-01T10:00:00Z"),
      },
      {
        _id: "o2",
        total: 200,
        status: "Paid",
        refundStatus: "manual",
        refundOwedMinor: null,
        refundedMinor: 0,
        refundSettledMinor: 0,
        refundUnattributedAt: null,
        paymentMethod: "Credit Card",
        platformFeeMinor: 1000,
        sellerEarningMinor: 19000,
        createdAt: new Date("2026-12-01T11:00:00Z"),
      },
    ]);
    db.orders.count.mockResolvedValue(2);

    const res = makeRes();
    await getSellerPayments({ seller: { _id: "seller-1" } } as any, res, { query: {} } as any);

    const summary = res.body.summary ?? res.body.data?.summary;
    expect(summary.owedTotal).toBe(150);
    expect(summary.owedUnknownCount).toBe(1);
  });
});

describe("the same row before and after it is priced", () => {
  const row = (over: Record<string, any> = {}) => ({
    _id: "o1",
    total: 300,
    status: "Paid",
    refundStatus: "manual",
    refundOwedMinor: null,
    refundedMinor: 0,
    refundSettledMinor: 0,
    refundUnattributedAt: null,
    paymentMethod: "Credit Card",
    platformFeeMinor: 1000,
    sellerEarningMinor: 29000,
    createdAt: new Date("2026-12-01T10:00:00Z"),
    ...over,
  });

  it("moves a row from the count into the total when a cap is recorded", async () => {
    // The count is not a permanent stain on the shop: once the queue records what it owes,
    // the same row is priced and the count falls. This is the case that proves the count
    // responds to a later price rather than only to the fixture's shape.
    db.shops.findUnique.mockResolvedValue({ id: "shop-1", sellerId: "seller-1" });
    db.orders.count.mockResolvedValue(1);

    db.orders.findMany.mockResolvedValue([row()]);
    const unpriced = makeRes();
    await getSellerPayments({ seller: { _id: "seller-1" } } as any, unpriced, { query: {} } as any);
    const before = unpriced.body.summary ?? unpriced.body.data?.summary;
    expect(before.owedTotal).toBe(0);
    expect(before.owedUnknownCount).toBe(1);

    db.orders.findMany.mockResolvedValue([row({ refundOwedMinor: 15000 })]);
    const priced = makeRes();
    await getSellerPayments({ seller: { _id: "seller-1" } } as any, priced, { query: {} } as any);
    const after = priced.body.summary ?? priced.body.data?.summary;
    expect(after.owedTotal).toBe(150);
    expect(after.owedUnknownCount).toBe(0);
  });
});

describe("the release delay the page names", () => {
  it("reports the shop's own hold, not a platform default", async () => {
    // sellers.releaseDelayDays is the per-shop override the ledger honours, so a page that printed a
    // default regardless would describe someone else's term on the one screen that answers "when can
    // I withdraw this".
    db.shops.findUnique.mockResolvedValue({ id: "shop-1", sellers: { releaseDelayDays: 9 } });
    db.orders.findMany.mockResolvedValue([]);

    const res = makeRes();
    await getSellerPayments({ seller: { _id: "seller-1" } } as any, res, { query: {} } as any);

    const summary = res.json.mock.calls[0][0].summary;
    expect(summary.releaseDelayDays).toBe(9);
    // An override is its own answer, not a rung: the page says so rather than naming a rung the shop
    // is not being judged on.
    expect(summary.releaseRung).toBe("override");
    expect(summary.releaseShortfall).toEqual([]);
  });

  it("puts a shop with no override on the ladder's new rung, counted from the sale", async () => {
    // No override, and the facts read answers nothing this shop traded: the new rung's fourteen days
    // are in force. It used to answer the seven-day platform default, which was the old rule - a
    // wait counted from the delivery.
    db.shops.findUnique.mockResolvedValue({
      id: "shop-1",
      sellers: { releaseDelayDays: null, createdAt: new Date() },
    });
    db.orders.findMany.mockResolvedValue([]);

    const res = makeRes();
    await getSellerPayments({ seller: { _id: "seller-1" } } as any, res, { query: {} } as any);

    const summary = res.json.mock.calls[0][0].summary;
    expect(summary.releaseDelayDays).toBe(14);
    expect(summary.releaseRung).toBe("new");
    expect(summary.releaseCountsFrom).toBe("sale");
    // The floor under the sale clock travels with it, from the same read.
    expect(summary.releaseBufferDays).toBe(3);
  });
});

describe("the payment word, from the fold", () => {
  it("does not print Paid on a row the fold says was refunded in full", async () => {
    db.orders.findMany.mockResolvedValue([
      {
        ...pageOrder("order-fold-refunded", 500),
        refundedMinor: 0,
        refundSettledMinor: 0,
        refundStatus: "Paid",
        refundUnattributedAt: null,
        stateProjection: {
          version: 4,
          status: "Paid",
          deliveryStatus: null,
          moneyState: "refunded",
          paymentTerms: null,
          refundedMinor: 0,
          committedMinor: 0,
          problemOpen: false,
          problemResolved: false,
          caseOpen: false,
          wasDelivered: true,
          wasCancelled: false,
          unattributedAt: null,
          unknownKinds: [],
        },
        stateVersion: 4,
      },
      pageOrder("order-no-fold", 500),
    ]);

    const { res } = await call();
    const [foldRefunded, noFold] = res.body.payments;

    expect(foldRefunded.paymentWord).toBe("Refund issued");
    expect(foldRefunded.sellerEarning).toBe(0);
    expect(noFold.paymentWord).toBe("Paid");
  });
});

describe("the fold snapshot, which the query reads and the response does not carry", () => {
  // The money figures on this page are priced from the fold as well as from the columns, so the row
  // query asks for `stateProjection` and `stateVersion`. The response is the boundary: this handler
  // spread the row into its answer, so every row of a seller's Payments page carried the snapshot on
  // the wire, and nothing failed because no case drove this response at all. The other three readers
  // of NET_MONEY_SELECT answer through a view; this case is what says this one does too.
  it("answers through the view, so a row that carries the snapshot does not put it on the wire", async () => {
    db.orders.findMany.mockResolvedValue([
      {
        ...pageOrder("order-1", 500),
        stateProjection: { version: 4, state: { headline: "refunded" } },
        stateVersion: 4,
      },
    ]);

    const { res } = await call();
    const row = res.body.payments[0];

    expect(row.stateProjection).toBeUndefined();
    expect(row.stateVersion).toBeUndefined();
    // The projection kept the row: the columns and the buyer's name are still there, so the case
    // cannot pass by answering with nothing.
    expect(row.id).toBe("order-1");
    expect(row.total).toBe(500);
    expect(row.user).toEqual({ name: "Buyer" });
    expect(row.platformFee).toBeDefined();
    expect(row.paymentWord).toBeDefined();
  });

  it("asks the sum query for the snapshot too, because it prices the same rows the page prints", async () => {
    // This case used to assert the opposite, and that was the bug: narrowing the second read to the
    // columns saved a JSON blob per matching row and made the summary price the columns while the
    // rows beside it priced the fold. A total is not a cheaper kind of row.
    db.orders.findMany.mockResolvedValue([pageOrder("order-1", 500)]);

    await call();

    const sumSelect = db.orders.findMany.mock.calls[1][0].select;
    expect(sumSelect.stateProjection).toBe(true);
    expect(sumSelect.stateVersion).toBe(true);
    // And still the money columns, so the snapshot did not displace what the sums read.
    expect(sumSelect.total).toBe(true);
    expect(sumSelect.platformFeeMinor).toBe(true);
    expect(sumSelect.paymentMethod).toBe(true);
    expect(sumSelect.refundStatus).toBe(true);
  });

  it("prices the summary from the same source as the rows, so the totals equal the rows under them", async () => {
    // The claim this cut actually makes, tested as an equality rather than as a select: a case
    // asserting what a query selects can be satisfied by a query selecting the right thing into a
    // loop that does not use it, which is exactly what the narrowed read did.
    const divergent = {
      ...pageOrder("order-divergent", 500),
      refundedMinor: 0,
      refundSettledMinor: 0,
      refundStatus: "Paid",
      refundUnattributedAt: null,
      stateProjection: {
        version: 4,
        status: "Paid",
        deliveryStatus: null,
        moneyState: "refunded",
        paymentTerms: null,
        refundedMinor: 0,
        committedMinor: 0,
        problemOpen: false,
        problemResolved: false,
        caseOpen: false,
        wasDelivered: true,
        wasCancelled: false,
        unattributedAt: null,
        unknownKinds: [],
      },
      stateVersion: 4,
    };
    const plain = pageOrder("order-plain", 500);
    db.orders.findMany.mockResolvedValue([divergent, plain]);

    const { res } = await call();

    // The row the fold says was refunded in full prices at nothing, on its row and in the total.
    expect(res.body.payments[0].sellerEarning).toBe(0);
    expect(res.body.payments[1].sellerEarning).toBe(450);
    // The summary is the sum of the rows above it: 0 + 450, not 450 + 450.
    expect(res.body.summary.sellerEarnings).toBe(450);
    expect(res.body.summary.totalRevenue).toBe(500);
    expect(res.body.summary.refundsTotal).toBe(500);
  });
});
