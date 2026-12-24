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
    order_cases: { findMany: jest.fn(async () => []), aggregateRaw: jest.fn(async () => []) },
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
  db.order_cases.aggregateRaw.mockResolvedValue([]);
  db.ledger_entries.findMany.mockResolvedValue([]);
  const res = makeRes();
  await getRecentOrders({ query: {} } as any, res, jest.fn());

  expect(db.order_events.findMany).toHaveBeenCalledTimes(1);
  expect(db.order_cases.aggregateRaw).toHaveBeenCalledTimes(1);
  expect(db.ledger_entries.findMany).toHaveBeenCalledTimes(1);
  expect(db.order_cases.aggregateRaw.mock.calls[0][0].pipeline[0].$match.orderId.$in).toEqual(["ord-1", "ord-2", "ord-3"]);
  expect(res.json.mock.calls[0][0].orders).toHaveLength(3);
});

it("reads the log only for the rows whose snapshot cannot answer", async () => {
  // The count above is not the assertion on its own: three reads for three orders and three reads
  // for one order are the same number. What makes it an assertion is a row whose snapshot is
  // current, because a per-row log read of a three-row page passes the count by coincidence and
  // the case then certifies the cost it exists to catch. So this fixture has one row the fold can
  // answer from its own snapshot, one it cannot, and one whose snapshot says Cancelled - the second
  // condition the handler filters on.
  //
  // What is counted here is call sites, not round trips. The log, case and cash reads are awaited
  // together in one Promise.all, so "one call each" says how many queries the handler builds for
  // the page; it says nothing about how many sequential round trips a request pays for.
  const current = {
    version: 3,
    status: "Paid",
    deliveryStatus: "Delivered",
    moneyState: "paid",
    refundedMinor: 0,
    paymentTerms: "prepaid",
    problemOpen: false,
    problemResolved: false,
    caseOpen: false,
    wasDelivered: true,
    wasCancelled: false,
    committedMinor: null,
    // A readable snapshot carries every required field. This one is a current snapshot written
    // before the unattributable-refund mark had a field, so the field is present as null rather than
    // making the row unreadable and sending the case down the log path it is not about.
    unattributedAt: null,
    unknownKinds: [],
  };
  db.orders.findMany.mockResolvedValue([
    orderRow({ id: "ord-fresh", stateProjection: current, stateVersion: 3 }),
    orderRow({ id: "ord-stale", stateProjection: null, stateVersion: 3 }),
    orderRow({ id: "ord-cancelled", stateProjection: { ...current, status: "Cancelled" }, stateVersion: 3 }),
  ]);
  db.products.findMany.mockResolvedValue([]);
  db.order_events.findMany.mockResolvedValue([]);
  db.order_cases.aggregateRaw.mockResolvedValue([]);
  db.ledger_entries.findMany.mockResolvedValue([]);

  await getRecentOrders({ query: {} } as any, makeRes(), jest.fn());

  // One read, for the two rows that need it - and the fresh row is not in it, which is the half a
  // call count cannot see.
  expect(db.order_events.findMany).toHaveBeenCalledTimes(1);
  expect(db.order_events.findMany.mock.calls[0][0].where.orderId).toEqual({ in: ["ord-stale", "ord-cancelled"] });
  // The other two are keyed on the widget's own take, so the fresh row is in both.
  expect(db.order_cases.aggregateRaw.mock.calls[0][0].pipeline[0].$match.orderId.$in).toEqual(["ord-fresh", "ord-stale", "ord-cancelled"]);
  expect(db.ledger_entries.findMany.mock.calls[0][0].where.orderId.in).toEqual(["ord-fresh", "ord-stale", "ord-cancelled"]);
});
