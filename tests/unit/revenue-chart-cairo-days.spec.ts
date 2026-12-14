// The seller revenue chart's columns are the seller's days.
//
// It bucketed with date-fns startOfDay/endOfDay, which is the *process's* local
// day. The server runs in UTC and the sellers are in Egypt, so a sale at 00:30
// Cairo was plotted on the previous day's column, under the previous day's date -
// row 418's defect on the chart, where a seller compares one day with another.
//
// Two guards, because this defect only shows where the process timezone is not
// Cairo: the windows are pinned to absolute instants (true in any timezone, and
// they cannot exist before this patch), and the chart's placement of an order
// either side of Cairo midnight is asserted as the server sees it, in UTC. On a
// machine set to Africa/Cairo the old code would coincidentally agree with the
// second assertion, which is exactly why the first one is there.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    // Declared, not defaulted: the money readers now ask the payment for an uncleared drift, and a
    // double without the member is a TypeError rather than a silent empty answer.
    payment_drifts: { findMany: jest.fn(async () => []) }, orders: { findMany: jest.fn() } },
}));

import prisma from "@packages/libs/prisma";
import { businessDaysIn } from "@packages/utils/day-window";
import { fetchShopRevenueData } from "../../apps/seller-service/src/utils/dashboardData";

const db = prisma as any;

const at = (iso: string) => ({
  total: 100,
  refundedMinor: null,
  refundStatus: null,
  refundUnattributedAt: null,
  createdAt: new Date(iso),
});

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

it("makes each column a Cairo day, whatever timezone the process is in", () => {
  jest.setSystemTime(new Date("2026-12-06T10:00:00.000Z"));

  const days = businessDaysIn(7);

  expect(days).toHaveLength(7);
  expect(days[6].label).toBe("Dec 06");
  // Cairo midnight on the 6th is 22:00Z on the 5th, and the column ends one
  // millisecond before the next Cairo midnight.
  expect(days[6].start.toISOString()).toBe("2026-12-05T22:00:00.000Z");
  expect(days[6].end.toISOString()).toBe("2026-12-06T21:59:59.999Z");
  expect(days[5].start.toISOString()).toBe("2026-12-04T22:00:00.000Z");
});

it("leaves no gap and no overlap between columns, including the day the clock changes", () => {
  // Egypt starts DST on the last Friday in April: 24 Apr 2026 is a 23-hour day.
  jest.setSystemTime(new Date("2026-04-26T10:00:00.000Z"));

  const days = businessDaysIn(7);

  expect(days[6].label).toBe("Apr 26");
  for (let i = 1; i < days.length; i++) {
    // The next day starts exactly one millisecond after the previous one ends.
    expect(days[i].start.getTime()).toBe(days[i - 1].end.getTime() + 1);
  }
  const short = days.find((d) => d.label === "Apr 24")!;
  expect(short.end.getTime() - short.start.getTime() + 1).toBe(23 * 60 * 60 * 1000);
});

it("plots a sale at 00:30 Cairo on the Cairo day it happened", async () => {
  // 10:00Z on 6 Dec is 12:00 in Cairo. The two orders are either side of Cairo
  // midnight: 22:30Z on the 5th is 00:30 on the 6th, 21:30Z is 23:30 on the 5th.
  jest.setSystemTime(new Date("2026-12-06T10:00:00.000Z"));
  db.orders.findMany.mockResolvedValue([
    at("2026-12-05T22:30:00.000Z"),
    at("2026-12-05T21:30:00.000Z"),
  ]);

  const series: any = await fetchShopRevenueData("seller-1", "7d");
  const byLabel = Object.fromEntries(series[0].data.map((p: any) => [p.x, p.y]));

  expect(series[0].data).toHaveLength(7);
  expect(series[0].data.reduce((n: number, p: any) => n + p.y, 0)).toBe(200);
  // Seven columns, every sale in exactly one of them, and the 00:30 sale on the
  // 6th. Under a UTC process timezone the old code put it on Dec 05.
  expect(byLabel["Dec 05"]).toBe(100);
  expect(byLabel["Dec 06"]).toBe(100);
});

it("puts a sale on either side of Cairo midnight in the Cairo column, not the UTC one", async () => {
  // 10:00Z on 7 Dec is 12:00 in Cairo, so the last two columns are Dec 06 and
  // Dec 07. Both instants below are the SAME UTC day - 6 December - and different
  // Cairo days: 21:30Z is 23:30 Cairo on the 6th, 22:30Z is 00:30 Cairo on the 7th.
  // Under the old code, which bucketed on the process's local day, both landed in
  // one column (Dec 06 in UTC) and the second was filed a day early.
  jest.setSystemTime(new Date("2026-12-07T10:00:00.000Z"));
  db.orders.findMany.mockResolvedValue([
    at("2026-12-06T21:30:00.000Z"),
    at("2026-12-06T22:30:00.000Z"),
  ]);

  const series: any = await fetchShopRevenueData("seller-1", "7d");
  const byLabel = Object.fromEntries(series[0].data.map((p: any) => [p.x, p.y]));

  expect(byLabel["Dec 06"]).toBe(100);
  expect(byLabel["Dec 07"]).toBe(100);
});

// The bars and the Total Revenue card above them are one basis. The card sums
// reportedRevenueOf (net of refunds and of a recorded chargeback loss); the bars summed
// netRevenueOf, which subtracts the refunds and no loss, so on a month where the bank
// took a payment the bars counted money the shop does not have and the card did not -
// a gap of exactly the loss, with nothing on screen explaining it.
it("plots the sales basis, and leaves the loss to the money chart", async () => {
  jest.setSystemTime(new Date("2026-12-06T10:00:00.000Z"));
  db.orders.findMany.mockResolvedValue([
    {
      total: 300,
      refundedMinor: null,
      refundSettledMinor: null,
      refundStatus: "disputed",
      refundUnattributedAt: null,
      chargebackLostMinor: 10000,
      createdAt: new Date("2026-12-06T09:00:00.000Z"),
    },
  ]);

  const series: any = await fetchShopRevenueData("seller-1", "7d");
  const byLabel = Object.fromEntries(series[0].data.map((p: any) => [p.x, p.y]));

  // 300.00 sold on this day, 100.00 taken by the bank on a later one. The sales bar says what
  // the shop sold: 300.00. The loss belongs to the money chart, bucketed by the day the ledger
  // recorded the debit, because subtracting it here moved money backwards in time and left the
  // day the balance actually dropped with nothing to explain it.
  expect(byLabel["Dec 06"]).toBe(300);
  // The column is still selected: the money chart's own read and the card's headline both use
  // it, and a projection that dropped it would price the loss as zero there.
  expect(db.orders.findMany.mock.calls[0][0].select.chargebackLostMinor).toBe(true);
});
