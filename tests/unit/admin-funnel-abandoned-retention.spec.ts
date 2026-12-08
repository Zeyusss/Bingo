// The admin funnel's abandonment figures against the lifecycle sweep.
//
// Row 451 (the drift) and row 471 (nothing pinned the rate).
//
// Every abandoned read in `getAdminAbandonmentAnalytics` filtered
// `isDeleted: false`. Abandoned orders are soft-deleted by the lifecycle sweep
// on a retention timer, so a soft-deleted abandoned order leaves the funnel's
// denominator while its checkout still happened. Today the sweep's window and
// the funnel's 30-day window are disjoint, which is why the drift has never
// been visible; move either window and the rate rises for unchanged behaviour.
//
// The seller handler next door already settled the rule the other way and says
// so in its own comment: the abandoned read deliberately does not filter on
// isDeleted, because the flag records retention, not a correction of history.
//
// This spec drives the handler over a fixture of orders and answers every
// query from that fixture by applying the where clause the handler actually
// passed. The assertion carrying the behaviour is the rate itself: with the
// retention filter in place the same six abandoned checkouts read 40% and the
// soft-deleted one is invisible in the lost revenue, the recovery count and the
// top-products list.

jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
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
import { getAdminAbandonmentAnalytics } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;

type Order = {
  id: string;
  status: string;
  isDeleted: boolean;
  ageDays: number;
  total: number;
  recoveryEmailSentAt: string | null;
  items: { productId: string; quantity: number; price: number }[];
};

const order = (
  id: string,
  status: string,
  ageDays: number,
  extra: Partial<Order> = {}
): Order => ({
  id,
  status,
  isDeleted: false,
  ageDays,
  total: 100,
  recoveryEmailSentAt: null,
  items: [],
  ...extra,
});

// Six abandoned checkouts inside the 30-day window: four the sweep has not
// reached, two it soft-deleted. One more abandoned checkout sits outside the
// window entirely, where the retention flag cannot matter either way.
const ORDERS: Order[] = [
  order("p1", "Paid", 5),
  order("p2", "Paid", 5),
  order("p3", "Paid", 5),
  order("p4", "Paid", 20),
  order("a1", "abandoned", 6, {
    recoveryEmailSentAt: "2026-12-05T10:00:00.000Z",
    items: [{ productId: "prod-live", quantity: 1, price: 100 }],
  }),
  order("a2", "abandoned", 6),
  order("a3", "abandoned", 6),
  order("a4", "abandoned", 6),
  order("a5", "abandoned", 6, {
    isDeleted: true,
    recoveryEmailSentAt: "2026-12-05T11:00:00.000Z",
    items: [{ productId: "prod-swept", quantity: 2, price: 50 }],
  }),
  order("a6", "abandoned", 20, { isDeleted: true }),
  order("a7", "abandoned", 40),
  order("w1", "pending_payment", 3),
  order("c1", "Cancelled", 10),
];

const createdAgeDays = (o: Order) => o.ageDays;
const cutoffDays = (gte: Date) => (Date.now() - new Date(gte).getTime()) / 86_400_000;

const matches = (o: Order, where: any = {}) => {
  if (typeof where.status === "string" && o.status !== where.status) return false;
  if (where.status?.in && !where.status.in.includes(o.status)) return false;
  if (where.isDeleted !== undefined && o.isDeleted !== where.isDeleted) return false;
  if (where.createdAt?.gte && createdAgeDays(o) > cutoffDays(where.createdAt.gte)) return false;
  if (where.recoveryEmailSentAt?.not === null && o.recoveryEmailSentAt === null) return false;
  return true;
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.orders.count.mockImplementation(async (args: any) =>
    ORDERS.filter((o) => matches(o, args?.where)).length
  );
  db.orders.findMany.mockResolvedValue([]);
  db.orders.aggregate.mockImplementation(async (args: any) => ({
    _sum: {
      total: ORDERS.filter((o) => matches(o, args?.where)).reduce((sum, o) => sum + o.total, 0),
    },
  }));
  db.order_items.findMany.mockImplementation(async (args: any) =>
    ORDERS.filter((o) => matches(o, args?.where?.order)).flatMap((o) =>
      o.items.map((item) => ({ ...item, productId: item.productId }))
    )
  );
  db.products.findMany.mockImplementation(async (args: any) =>
    (args?.where?.id?.in ?? []).map((id: string) => ({ id, title: `title of ${id}` }))
  );
});

const run = async () => {
  const res = makeRes();
  await getAdminAbandonmentAnalytics({} as any, res, jest.fn());
  return res.json.mock.calls[0][0];
};

describe("the admin funnel counts every checkout that started (row 451)", () => {
  it("keeps a soft-deleted abandoned order in the denominator and the rate", async () => {
    const body = await run();
    // Six abandoned checkouts happened inside the window, four of them still
    // un-swept. The rate is over the checkouts that started: 4 + 6 + 1 + 1.
    expect(body.funnel.totalAbandoned).toBe(6);
    expect(body.funnel.totalCheckoutsStarted).toBe(12);
    // With the retention filter in place this reads 40% over 10 checkouts.
    expect(body.funnel.abandonmentRate).toBe(50);
    expect(body.funnel.conversionRate).toBe(33);
  });

  it("keeps a soft-deleted abandoned order in the seven-day rate", async () => {
    const body = await run();
    expect(body.last7Days.abandoned).toBe(5);
    expect(body.last7Days.completed).toBe(3);
    // With the retention filter in place: 3 of 7, 43%.
    expect(body.last7Days.conversionRate).toBe(38);
  });

  it("keeps a soft-deleted abandoned order's total in lost revenue", async () => {
    const body = await run();
    // Six abandoned checkouts at 100 each; 400 when the two swept rows drop out.
    expect(body.revenue.lost).toBe(600);
  });

  it("counts recovery emails and pending recovery over the same set", async () => {
    const body = await run();
    expect(body.recovery.emailsSent).toBe(2);
    expect(body.recovery.pendingRecovery).toBe(4);
  });

  it("keeps a soft-deleted abandoned order's lines in the top abandoned products", async () => {
    const body = await run();
    expect(body.topAbandonedProducts[0]).toMatchObject({
      productId: "prod-swept",
      abandonedCount: 2,
      revenueLost: 100,
    });
    expect(body.topAbandonedProducts.map((p: any) => p.productId)).toContain("prod-live");
  });
});
