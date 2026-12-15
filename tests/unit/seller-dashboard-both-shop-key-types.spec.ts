// The seller dashboard's revenue card and the payments page are two readings of one question,
// and they were reading different sets of orders.
//
// `orders.shopId` is `String @db.ObjectId`, so a typed filter coerces the value to an ObjectId and
// cannot match a row written with the same id as a plain string. The payments page was corrected
// for that; the dashboard was not. On the measured shop - 135 orders keyed as ObjectId, 59 keyed as
// the same value in plain string, 84 against 31 of them paid - the dashboard's "Total Revenue",
// "Sales" and "Your earnings" counted the ObjectId side alone, and the card's own words said the
// figure counted the shop's paid orders.
//
// The store below models the coercion rather than answering whatever it is told, because a mocked
// findMany that returns the rows the test wants cannot see this class of bug at all. Each read the
// dashboard makes is applied to plain rows by the same rules the database applies to the clause.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    products: { count: jest.fn() },
    orders: { findMany: jest.fn(), count: jest.fn(), aggregateRaw: jest.fn() },
    shopAnalytics: { findUnique: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { businessDayWhere } from "../../packages/utils/day-window";
import { fetchShopStats } from "../../apps/seller-service/src/utils/dashboardData";
import { getSellerPayments } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const SHOP = "6f1a00000000000000000002";

// Inside the seller's own day, so "Paid orders today" is a question about these rows rather than
// about the hour the suite happens to run at.
const TODAY = new Date(businessDayWhere().gte.getTime() + 60 * 60 * 1000);

// One paid order the shop owns, keyed the way the column stores it. The fee is recorded on both,
// so each row has an earning and neither is counted as unpriced.
const order = (id: string, total: number, keyType: "objectId" | "string", feeMinor: number) => ({
  id,
  shopId: keyType === "objectId" ? { $oid: SHOP } : SHOP,
  total,
  paymentMethod: "Credit Card",
  platformFeeMinor: feeMinor,
  platformFeeRecordedAt: new Date("2026-12-01T09:00:00.000Z"),
  refundedMinor: 0,
  refundSettledMinor: 0,
  refundSettledBaseMinor: 0,
  refundOwedMinor: 0,
  refundStatus: null,
  refundUnattributedAt: null,
  chargebackLostMinor: 0,
  status: "Paid",
  isDeleted: false,
  createdAt: TODAY,
  user: { name: "Buyer" },
});

const ROWS = [order("o-objectid", 1000, "objectId", 10000), order("o-string", 400, "string", 4000)];

// What the database does with each clause, and nothing else: a typed `shopId` matches the ObjectId
// form only, `id: { in }` matches by id, a date range compares instants, and the rest are the plain
// equalities these two screens send.
const matches = (where: any, row: any): boolean => {
  for (const [key, want] of Object.entries(where ?? {}) as Array<[string, any]>) {
    if (key === "AND") {
      if (!(want as any[]).every((w) => matches(w, row))) return false;
      continue;
    }
    if (key === "OR") {
      if (!(want as any[]).some((w) => matches(w, row))) return false;
      continue;
    }
    if (key === "shopId") {
      // The typed filter: coerced to an ObjectId, so a row holding a string is invisible to it.
      if (row.shopId?.$oid !== want) return false;
      continue;
    }
    if (key === "id") {
      if (want && typeof want === "object" && "in" in want) {
        if (!(want.in as string[]).includes(row.id)) return false;
        continue;
      }
      if (row.id !== want) return false;
      continue;
    }
    if (key === "createdAt") {
      const at = row.createdAt.getTime();
      if (want.gte && at < want.gte.getTime()) return false;
      if (want.lte && at > want.lte.getTime()) return false;
      continue;
    }
    if (key === "isDeleted") {
      if ((row.isDeleted ?? false) !== want) return false;
      continue;
    }
    if (key === "status") {
      if (row.status !== want) return false;
      continue;
    }
    // The remaining clauses are not what this case is about.
  }
  return true;
};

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

const readPaymentsPage = async () => {
  const req: any = { seller: { id: "seller-1" }, query: { page: "1", limit: "10" } };
  const res = makeRes();
  const next = jest.fn();
  await getSellerPayments(req, res, next);
  expect(next).not.toHaveBeenCalled();
  return res.body;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findUnique.mockImplementation(async ({ where }: any) =>
    where?.sellerId
      ? { id: SHOP, isDeleted: false, sellers: { isVerified: true, isBlocked: false, isDeleted: false } }
      : { ratings: 0 },
  );
  db.products.count.mockResolvedValue(0);
  db.shopAnalytics.findUnique.mockResolvedValue(null);
  // The raw read answers the string-keyed rows for this shop - what `{ shopId: "<id>" }` matches.
  db.orders.aggregateRaw.mockResolvedValue([{ _id: { $oid: "o-string" } }]);
  db.orders.findMany.mockImplementation(async ({ where }: any) => ROWS.filter((row) => matches(where, row)));
  db.orders.count.mockImplementation(async ({ where }: any) => ROWS.filter((row) => matches(where, row)).length);
});

describe("a shop whose orders are keyed two ways", () => {
  it("counts the string-keyed order on the revenue card, and asks the database for both arms", async () => {
    const stats = await fetchShopStats("seller-1");

    // The pipeline is the shop scope. Widened to `$match: {}` this read answers every string-keyed
    // order in the database, and without this line nothing in the suite notices.
    expect(db.orders.aggregateRaw).toHaveBeenCalledWith({
      pipeline: [{ $match: { shopId: SHOP } }, { $project: { _id: 1 } }],
    });
    // And the clause itself, spelled out, because the store above models the key coercion and skips
    // every clause it does not model: a wrong clause sitting beside the right one - a refund status
    // the real client would filter everything out with, say - leaves every figure below unchanged and
    // this suite green. The pipeline is pinned the same way, and for the same reason.
    expect(db.orders.findMany).toHaveBeenCalledWith({
      where: {
        status: "Paid",
        isDeleted: false,
        AND: [{ OR: [{ shopId: SHOP }, { id: { in: ["o-string"] } }] }],
      },
      select: expect.objectContaining({ total: true, platformFeeMinor: true, paymentMethod: true }),
    });
    // The count beside the figure carries the same scope, over the seller's own day.
    expect(db.orders.count).toHaveBeenCalledWith({
      where: {
        createdAt: { gte: expect.any(Date), lte: expect.any(Date) },
        status: "Paid",
        isDeleted: false,
        AND: [{ OR: [{ shopId: SHOP }, { id: { in: ["o-string"] } }] }],
      },
    });
    // 1,000.00 and 400.00 passed through the shop, both paid, neither refunded.
    expect(stats.salesTotal).toBe(1400);
    expect(stats.totalRevenue).toBe(1400);
    // Less the 100.00 and 40.00 of recorded platform fee: 900.00 + 360.00.
    expect(stats.earningsTotal).toBe(1260);
    // The count beside the figure reads the same orders, so the card does not say "1 order" over a
    // total built from two.
    expect(stats.ordersToday).toBe(2);
  });

  it("says the same thing as the payments page about the same rows", async () => {
    const stats = await fetchShopStats("seller-1");
    const payments = await readPaymentsPage();

    expect(payments.summary.grossRevenue).toBe(1400);
    expect(stats.salesTotal).toBe(payments.summary.grossRevenue);
    expect(stats.totalRevenue).toBe(payments.summary.totalRevenue);
    expect(stats.earningsTotal).toBe(payments.summary.sellerEarnings);
  });
});
