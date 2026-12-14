// The admin revenue chart's columns are the business's months.
//
// It bucketed with date-fns startOfMonth/endOfMonth, which is the *process's* local
// month. The server runs in UTC, so a sale at 00:30 Cairo on the 1st was plotted in
// the previous month's column - a statement about when the money came in that an
// admin reconciling against the month would find a discrepancy they cannot explain.
//
// Two guards, for the same reason as the seller's daily chart: the windows are
// pinned to absolute instants, which is true in any timezone and cannot exist before
// this patch, and the placement of an order just after Cairo midnight on the 1st is
// asserted as the server sees it, in UTC. A machine set to Africa/Cairo would
// coincidentally agree with the second assertion and hide the defect.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    // Declared, not defaulted: the money readers now ask the payment for an uncleared drift, and a
    // double without the member is a TypeError rather than a silent empty answer.
    payment_drifts: { findMany: jest.fn(async () => []) }, orders: { findMany: jest.fn() } },
}));

import prisma from "@packages/libs/prisma";
import { businessMonthsIn } from "@packages/utils/day-window";
import { fetchRevenueData } from "../../apps/admin-service/src/utils/dashboardData";

const db = prisma as any;

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

it("makes each column a Cairo month, whatever timezone the process is in", () => {
  jest.setSystemTime(new Date("2026-12-06T10:00:00.000Z"));

  const months = businessMonthsIn(6);

  expect(months).toHaveLength(6);
  expect(months[5].label).toBe("Dec");
  // Cairo midnight on 1 Dec is 22:00Z on 30 Nov, and the column ends one
  // millisecond before Cairo midnight on 1 Jan.
  expect(months[5].start.toISOString()).toBe("2026-11-30T22:00:00.000Z");
  expect(months[5].end.toISOString()).toBe("2026-12-31T21:59:59.999Z");
  expect(months[4].label).toBe("Nov");
  for (let i = 1; i < months.length; i++) {
    // The next month starts exactly one millisecond after the previous one ends.
    expect(months[i].start.getTime()).toBe(months[i - 1].end.getTime() + 1);
  }
});

it("plots a sale just after Cairo midnight on the 1st in that month", async () => {
  jest.setSystemTime(new Date("2026-12-06T10:00:00.000Z"));
  // 22:30Z on 30 Nov is 00:30 on 1 Dec in Cairo; 21:30Z is 23:30 on 30 Nov.
  const rows = [
    { total: 100, refundedMinor: null, refundStatus: null, refundUnattributedAt: null, createdAt: new Date("2026-11-30T22:30:00.000Z") },
    { total: 100, refundedMinor: null, refundStatus: null, refundUnattributedAt: null, createdAt: new Date("2026-11-30T21:30:00.000Z") },
  ];
  // The handler asks once per month, so the mock answers the window it was given.
  db.orders.findMany.mockImplementation(async (args: any) => {
    const { gte, lte } = args.where.createdAt;
    return rows.filter((r) => r.createdAt >= gte && r.createdAt <= lte);
  });

  const series: any = await fetchRevenueData();
  const byLabel = Object.fromEntries(series[0].data.map((p: any) => [p.x, p.y]));

  expect(series[0].data).toHaveLength(6);
  expect(series[0].data.reduce((n: number, p: any) => n + p.y, 0)).toBe(200);
  expect(byLabel["Nov"]).toBe(100);
  expect(byLabel["Dec"]).toBe(100);
});
