// The admin dashboard's recent-orders widget folds each row once, and reads the fold's inputs for
// the whole widget rather than per row.
//
// #2317 made the widget read the fold, and it is the right shape: three reads keyed on the ids of
// the ten rows the widget carries, then one fold per row. Nothing pinned that shape, though. A
// later edit that moved the reads inside the per-row map would keep every word on the screen
// correct and turn one log read into ten on a page that loads on every admin visit - a cost with
// no failing test, which is how a cost like that survives.
//
// So this case measures the reads and not the words: three orders in, one call each, with the ids
// they were given. It is the same rule the seller's dashboard widget follows, and the row it
// belongs to was raised when #2317 landed.
jest.mock("stripe", () => ({
  __esModule: true,
  default: class Stripe {
    constructor() {}
  },
}));

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
}));

jest.mock("@packages/libs/prisma", () => {
  const db: any = {
    orders: { findMany: jest.fn(async () => []), count: jest.fn(async () => 0) },
    products: { findMany: jest.fn(async () => []) },
    order_events: { findMany: jest.fn(async () => []) },
    order_cases: { findMany: jest.fn(async () => []) },
    ledger_entries: { findMany: jest.fn(async () => []) },
  };
  return { __esModule: true, default: db };
});

jest.mock("@packages/error-handler", () => ({
  NotFoundError: class NotFoundError extends Error {},
  ValidationError: class ValidationError extends Error {},
  AuthError: class AuthError extends Error {},
}));

import prisma from "@packages/libs/prisma";
import { getRecentOrders } from "../../apps/order-service/src/controllers/order/orders";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const orderRow = (over: Record<string, any> = {}) => ({
  id: "ord-1",
  status: "Paid",
  deliveryStatus: null,
  paymentMethod: "Credit Card",
  total: 500,
  refundStatus: null,
  refundSettledMinor: null,
  refundProviderRefusedAt: null,
  needsReconciliationAt: null,
  fundsFrozenAt: null,
  openCaseId: null,
  chargebackLostAt: null,
  chargebackLostMinor: null,
  stateProjection: null,
  stateVersion: 3,
  createdAt: new Date("2026-12-01T10:00:00Z"),
  user: { name: "Buyer" },
  items: [{ productId: "product-1", quantity: 1, price: 500 }],
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
});

it("reads the fold in three queries for the whole widget, not one set per row", async () => {
  // The cost this cut adds, pinned so it cannot quietly become a per-row read: the widget has a
  // `take` above it, and the log, case and cash reads are keyed on those same ids.
  db.orders.findMany.mockResolvedValue([
    orderRow({ id: "ord-1" }),
    orderRow({ id: "ord-2" }),
    orderRow({ id: "ord-3" }),
  ]);
  db.products.findMany.mockResolvedValue([]);
  db.order_events.findMany.mockResolvedValue([]);
  db.order_cases.findMany.mockResolvedValue([]);
  db.ledger_entries.findMany.mockResolvedValue([]);
  const res = makeRes();
  await getRecentOrders({ query: {} } as any, res, jest.fn());

  expect(db.order_events.findMany).toHaveBeenCalledTimes(1);
  expect(db.order_cases.findMany).toHaveBeenCalledTimes(1);
  expect(db.ledger_entries.findMany).toHaveBeenCalledTimes(1);
  expect(db.order_cases.findMany.mock.calls[0][0].where.orderId.in).toEqual(["ord-1", "ord-2", "ord-3"]);
  expect(res.json.mock.calls[0][0].orders).toHaveLength(3);
});
