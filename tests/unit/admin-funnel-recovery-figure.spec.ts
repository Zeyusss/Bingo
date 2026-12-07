// Row 420, second half. The admin funnel response carried `revenue.lost` and
// `revenue.recoveryOpportunity`, both Math.round(revenueLost * 100) / 100: one
// quantity under two names, so any card bound to the second would print "Revenue
// Lost" twice. No card reads it today (the admin page types the field and renders
// only earned and lost), so the duplicate is removed rather than redefined: an
// honest "recoverable" figure would need a rule for which abandoned carts can
// still be recovered, which is a product definition and not one this fix invents.
//
// The first half of the row ("Total Checkouts Started is paid plus abandoned") was
// fixed by row 410 (#693) and is pinned in checkout-funnel-awaiting.spec.ts.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    orders: { count: jest.fn(), findMany: jest.fn(), aggregate: jest.fn() },
    order_items: { findMany: jest.fn().mockResolvedValue([]) },
    products: { findMany: jest.fn().mockResolvedValue([]) },
  },
}));

import prisma from "@packages/libs/prisma";
import { getAdminAbandonmentAnalytics } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;

it("reports revenue lost once, under one name", async () => {
  db.orders.count.mockResolvedValue(0);
  db.orders.findMany.mockResolvedValue([]);
  db.orders.aggregate.mockResolvedValue({ _sum: { total: 480.5 } });
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);

  await getAdminAbandonmentAnalytics({} as any, res, jest.fn());

  const revenue = res.json.mock.calls[0][0].revenue;
  expect(revenue.lost).toBe(480.5);
  expect(Object.keys(revenue).sort()).toEqual(["earned", "lost"]);
});
