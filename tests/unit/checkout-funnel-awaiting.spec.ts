// "X% of checkouts complete" over a denominator that left out two kinds of
// checkout.
//
// Row 410. Both rates - the seller's "Cart Abandonment Insights" and the admin
// funnel - divided completed by completed plus abandoned. A cash-on-delivery
// order (`Pending`) and a checkout session with no money behind it
// (`pending_payment`) were in neither term, so on a COD-heavy shop the rate was
// computed over the checkouts that had already resolved and could not show a
// drop-off before abandonment.
//
// The fix is a third bucket. These tests pin the arithmetic: with the same
// three orders, the old rate is 100% and the new one is 33%.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    // Declared, not defaulted: the money readers now ask the payment for an uncleared drift, and a
    // double without the member is a TypeError rather than a silent empty answer.
    payment_drifts: { findMany: jest.fn(async () => []) },
    shops: { findUnique: jest.fn() },
    orders: {
      count: jest.fn(),
      findMany: jest.fn(),
      aggregate: jest.fn(),
      aggregateRaw: jest.fn().mockResolvedValue([]),
    },
    order_items: {
      findMany: jest.fn().mockResolvedValue([]),
      aggregateRaw: jest.fn().mockResolvedValue([]),
    },
    products: { findMany: jest.fn().mockResolvedValue([]) },
  },
}));

import prisma from "@packages/libs/prisma";
import {
  getAdminAbandonmentAnalytics,
  getSellerAbandonmentAnalytics,
} from "../../apps/order-service/src/controllers/order";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.orders.findMany.mockResolvedValue([]);
  db.orders.aggregate.mockResolvedValue({ _sum: { total: 0 } });
});

describe("the admin funnel's denominator (row 410)", () => {
  const counts = (paid: number, abandoned: number, awaiting: number, cancelled = 0) => {
    db.orders.count.mockImplementation(async (args: any) => {
      const status = args?.where?.status;
      if (status === "Cancelled") return cancelled;
      if (status === "Paid") return paid;
      if (status === "abandoned") return abandoned;
      if (status?.in?.includes("pending_payment")) return awaiting;
      return 0;
    });
  };

  it("counts a checkout that is awaiting payment in the started figure", async () => {
    counts(1, 0, 2);
    const res = makeRes();
    await getAdminAbandonmentAnalytics({} as any, res, jest.fn());

    const funnel = res.json.mock.calls[0][0].funnel;
    // Old: started = 1 + 0 = 1, conversion = 100% - a shop with two checkouts
    // still open read a perfect rate. New: started = 3, conversion = 33%.
    expect(funnel.totalCheckoutsStarted).toBe(3);
    expect(funnel.totalAwaitingPayment).toBe(2);
    expect(funnel.conversionRate).toBe(33);
  });

  it("keeps the three buckets adding up to the first stage", async () => {
    counts(4, 3, 5);
    const res = makeRes();
    await getAdminAbandonmentAnalytics({} as any, res, jest.fn());

    const funnel = res.json.mock.calls[0][0].funnel;
    expect(funnel.totalCompleted + funnel.totalAbandoned + funnel.totalAwaitingPayment).toBe(
      funnel.totalCheckoutsStarted,
    );
    expect(funnel.totalCheckoutsStarted).toBe(12);
    expect(funnel.conversionRate).toBe(33);
  });

  it("counts a cancelled order in the denominator", async () => {
    // 1 paid, 3 cancelled: old rate 100%, new 25%. Dropping cancellations raised
    // the rate for exactly the shops that cancel most.
    counts(1, 0, 0, 3);
    const res = makeRes();
    await getAdminAbandonmentAnalytics({} as any, res, jest.fn());

    const funnel = res.json.mock.calls[0][0].funnel;
    expect(funnel.totalCancelled).toBe(3);
    expect(funnel.totalCheckoutsStarted).toBe(4);
    expect(funnel.conversionRate).toBe(25);
  });

  it("reads the two statuses that mean started-and-unpaid, and nothing else", async () => {
    counts(0, 0, 0);
    const res = makeRes();
    await getAdminAbandonmentAnalytics({} as any, res, jest.fn());

    const awaiting = db.orders.count.mock.calls
      .map((c: any) => c[0].where)
      .find((w: any) => w?.status?.in);
    expect(awaiting.status.in).toEqual(["pending_payment", "Pending"]);
    expect(awaiting.isDeleted).toBe(false);
  });
});

describe("the seller's rate uses the same denominator (row 410)", () => {
  it("divides by every checkout that started", async () => {
    db.orders.count.mockImplementation(async (args: any) => {
      const status = args?.where?.status;
      if (status === "Cancelled") return 1;
      if (status === "Paid") return 1;
      if (status === "abandoned") return 1;
      if (status?.in?.includes("pending_payment")) return 1;
      return 0;
    });

    const res = makeRes();
    const next = jest.fn();
    await getSellerAbandonmentAnalytics({ seller: { id: "seller-1" } } as any, res, next);
    if (next.mock.calls.length) throw next.mock.calls[0][0];

    const body = res.json.mock.calls[0][0];
    // Old: 1 / (1 + 1) = 50%. New: 1 / 4 = 25%.
    expect(body.overallConversionRate).toBe(25);
    expect(body.checkoutFunnel).toEqual({
      started: 4,
      completed: 1,
      abandoned: 1,
      awaitingPayment: 1,
      cancelled: 1,
      conversionRate: 25,
    });
  });
});
