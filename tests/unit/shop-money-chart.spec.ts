// Two chart bases, and the one thing that makes them different: the day the money moved.
//
// The dashboard chart was a single series summed over orders by their creation date, and its
// caption said it was net of recorded chargeback losses. So a loss decided today on an order
// placed forty days ago was subtracted from forty days ago - the wallet dropped today and the
// chart that should explain the drop showed nothing there, while a bar nobody could account
// for went down on a day nothing happened.
//
// These cases hold the split: the sales series is the order's own money on the day it was
// placed and is NOT net of a chargeback loss; the money series is what the ledger recorded,
// on the day the row was written, and it is the only one that may say "net of recorded
// chargeback losses".
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("@packages/libs/prisma", () => {
  const state: any = { orders: [], ledger: [] };
  const api = {
    // Declared, not defaulted: the money readers now ask the payment for an uncleared drift, and a
    // double without the member is a TypeError rather than a silent empty answer.
    payment_drifts: { findMany: jest.fn(async () => []) },
    shops: { findUnique: async () => ({ id: "shop-1" }) },
    orders: { findMany: async () => state.orders.map((row: any) => ({ ...row })) },
    ledger_entries: { findMany: async () => state.ledger.map((row: any) => ({ ...row })) },
  };
  (globalThis as any).__chart = state;
  return { __esModule: true, default: api };
});

import { fetchShopMoneyChart, fetchShopRevenueData } from "../../apps/seller-service/src/utils/dashboardData";

import { getShopRevenue } from "../../apps/seller-service/src/controllers/seller/analytics";
import { reportedRevenueOf } from "@packages/utils/order-status";

/** Call the dashboard endpoint the way the chart does, and return its body. */
const callEndpoint = async (query: Record<string, unknown>) => {
  let body: any;
  const res: any = { status: () => ({ json: (value: any) => { body = value; } }) };
  await getShopRevenue({ seller: { id: "seller-1" }, query }, res, (error: any) => {
    throw error;
  });
  return body;
};

const state = () => (globalThis as any).__chart;
const dayMs = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => new Date(Date.now() - n * dayMs);

const order = (over: Record<string, unknown> = {}) => ({
  total: 500,
  paymentMethod: "Credit Card",
  platformFeeMinor: 5000,
  platformFeeRecordedAt: new Date(),
  refundedMinor: null,
  refundSettledMinor: null,
  refundStatus: null,
  refundUnattributedAt: null,
  chargebackLostMinor: null,
  isDeleted: false,
  status: "Paid",
  createdAt: daysAgo(40),
  ...over,
});

const sum = (series: any[]) => series[0].data.reduce((total: number, point: any) => total + point.y, 0);

beforeEach(() => {
  state().orders = [];
  state().ledger = [];
});

it("keeps a chargeback loss off the sales series, where it did not happen", async () => {
  // The order was placed forty days ago and the bank took 100 today. On the sales basis the
  // order is worth what it sold for less refunds: 500. The loss is not a fact about the day it
  // was placed.
  state().orders = [order({ chargebackLostMinor: 10_000 })];

  const sales = await fetchShopRevenueData("seller-1", "90d");

  expect(sales[0].id).toBe("sales");
  expect(sum(sales)).toBe(500);
});

it("puts the loss on the day the money moved, in the money series", async () => {
  // The same order: the earning credit was written when the order was delivered, and the
  // chargeback debit was written today. The money series is the ledger's own arithmetic.
  state().ledger = [
    { amountMinor: 45_000, direction: "credit", createdAt: daysAgo(38) },
    { amountMinor: 10_000, direction: "debit", createdAt: new Date() },
  ];

  const money = await fetchShopMoneyChart("seller-1", "90d");

  expect(money[0].id).toBe("money");
  // 450 credited less 100 taken back.
  expect(sum(money)).toBe(350);
  // And the debit lands on today's bucket rather than on the sale's day.
  const today = money[0].data[money[0].data.length - 1].y;
  const saleDay = money[0].data.find((point: any, index: number) => index === money[0].data.length - 3)?.y ?? 0;
  expect(today).toBe(-100);
  expect(saleDay).toBe(0);
});

it("subtracts a debit rather than adding its amount", async () => {
  state().ledger = [
    { amountMinor: 5_000, direction: "debit", createdAt: new Date() },
  ];

  const money = await fetchShopMoneyChart("seller-1", "30d");

  // A debit read as a credit would show the seller money they had just lost.
  expect(sum(money)).toBe(-50);
});

it("leaves a day with no movement at zero rather than at a guessed figure", async () => {
  state().ledger = [{ amountMinor: 1_000, direction: "credit", createdAt: new Date() }];

  const money = await fetchShopMoneyChart("seller-1", "7d");

  // Every day in the window is a point: an empty day is a recorded zero, not a missing row.
  expect(money[0].data).toHaveLength(7);
  expect(money[0].data.filter((point: any) => point.y === 0).length).toBe(6);
});

it("answers the ledger's series from the same endpoint when the chart asks for it", async () => {
  // One endpoint, two bases. The dispatch is what this asserts: the flag selects the ledger's
  // series and its absence selects the sales series, so the chart does not need a route of its
  // own and no new authorization surface appears.
  state().orders = [order({ chargebackLostMinor: 10_000 })];
  state().ledger = [{ amountMinor: 45_000, direction: "credit", createdAt: daysAgo(38) }];

  const sales = await callEndpoint({ period: "90d" });
  const money = await callEndpoint({ period: "90d", series: "money" });

  expect(sales[0].id).toBe("sales");
  expect(money[0].id).toBe("money");
});

it("serves the sales basis by default, which is a different figure from the basis it used to serve", async () => {
  // The default path's basis changed in this cut: the sales series sums with netRevenueOf, so a
  // recorded chargeback loss is not subtracted from the day the order was sold. It is the money
  // series that carries the loss, on the day the ledger recorded it.
  //
  // This case is written to fail if that changes back: on this fixture the endpoint answers 500
  // and the basis it used to serve answers 400, so reverting netRevenueOf to reportedRevenueOf
  // inside fetchShopRevenueData reds the first assertion rather than passing as a delegation
  // check would.
  const sold = order({ chargebackLostMinor: 10_000 });
  state().orders = [sold];

  const sales = await callEndpoint({ period: "90d" });

  expect(sum(sales)).toBe(500);
  expect(reportedRevenueOf(sold, null)).toBe(400);
  expect(sum(sales)).not.toBe(reportedRevenueOf(sold, null));
});
