/**
 * @jest-environment jsdom
 */
// The order list's refund line for a case that failed (review of the refund copy).
//
// A case's automatic refund can fail while the order keeps no refund status at
// all: the order still reads Paid. The detail payload carries that as
// `refundFailed` and its page prints the sentence, but the list payload did not
// carry the flag, so the same order showed the failure on its own page and
// nothing at all in the list.
jest.mock("stripe", () => ({ __esModule: true, default: class Stripe { constructor() {} } }));
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn() },
    products: { findMany: jest.fn() },
    // The list's cases are the both-types aggregation now: a typed `findMany` cannot see a row
    // holding a plain string `orderId`, which is the miss the read exists to stop.
    order_cases: { findMany: jest.fn(), aggregateRaw: jest.fn(async () => []) },
    // The headline the list now serves is folded from the log, so the payload's read asks
    // for the page's events and for the cash rows that name a hand payout.
    order_events: { findMany: jest.fn(async () => []) },
    ledger_entries: { findMany: jest.fn(async () => []) },
  },
}));
jest.mock("@packages/error-handler", () => ({
  NotFoundError: class NotFoundError extends Error {},
  ValidationError: class ValidationError extends Error {},
  AuthError: class AuthError extends Error {},
}));
jest.mock("@tanstack/react-query", () => ({ useQuery: jest.fn() }));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }) }));
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({ __esModule: true, default: { get: jest.fn() } }));

import { render, screen, cleanup } from "@testing-library/react";
import { useQuery } from "@tanstack/react-query";
import prisma from "@packages/libs/prisma";
import { getUserOrders } from "../../apps/order-service/src/controllers/order/orders";
import OrdersTable from "../../apps/user-ui/src/shared/components/tables/orders-table";

const db = prisma as any;
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findMany.mockResolvedValue([]);
  db.products.findMany.mockResolvedValue([]);
  db.order_cases.findMany.mockResolvedValue([]);
  db.order_events.findMany.mockResolvedValue([]);
  db.ledger_entries.findMany.mockResolvedValue([]);
});

afterEach(cleanup);

describe("the list payload's refundFailed flag", () => {
  it("carries the case's failed refund for the order it belongs to", async () => {
    db.orders.findMany.mockResolvedValue([
      { id: "o-failed", status: "Paid", paymentMethod: "card", total: 100, userId: "u1" },
      { id: "o-paid", status: "Paid", paymentMethod: "card", total: 200, userId: "u1" },
    ]);
    db.order_cases.aggregateRaw.mockResolvedValue([{ _id: { $oid: "case-failed" }, orderId: "o-failed", refundStatus: "failed" }]);
    const res = makeRes();

    await getUserOrders({ user: { id: "u1" }, query: {} } as any, res, jest.fn());

    const payload = res.json.mock.calls[0][0];
    const byId = Object.fromEntries(payload.orders.map((o: any) => [o.id, o]));
    expect(byId["o-failed"].refundFailed).toBe(true);
    expect(byId["o-paid"].refundFailed).toBe(false);
  });

  it("carries a refusal the cancel door recorded with no case behind it", async () => {
    // The shape this flag was blind to: the door makes the provider call itself, so there is no
    // case row to read "failed" from, and the buyer read only that the money was owed.
    db.orders.findMany.mockResolvedValue([
      // The stamp is written with `refundStatus: "manual"` in one statement, so that is the row a
      // refusal leaves - and the flag asks `providerRefusedRefund`, which needs both facts.
      { id: "o-refused", status: "Paid", paymentMethod: "card", total: 100, userId: "u1", refundStatus: "manual", refundProviderRefusedAt: new Date() },
      { id: "o-nothing-asked", status: "Paid", paymentMethod: "Paymob", total: 100, userId: "u1", refundProviderRefusedAt: null },
      // Refused and then paid back by hand: the stamp is history and the money has gone back, so
      // the list may not say the refund failed. Read raw, this row said it did.
      { id: "o-settled", status: "Cancelled", paymentMethod: "card", total: 100, userId: "u1", refundStatus: "refunded", refundSettledMinor: 10000, refundProviderRefusedAt: new Date() },
    ]);
    db.order_cases.aggregateRaw.mockResolvedValue([]);
    const res = makeRes();

    await getUserOrders({ user: { id: "u1" }, query: {} } as any, res, jest.fn());

    const payload = res.json.mock.calls[0][0];
    const byId = Object.fromEntries(payload.orders.map((o: any) => [o.id, o]));
    expect(byId["o-refused"].refundFailed).toBe(true);
    // Nothing was asked, so nothing may claim an attempt failed.
    expect(byId["o-nothing-asked"].refundFailed).toBe(false);
    // And the stamp outlives the refund: a settled row does not read as refused.
    expect(byId["o-settled"].refundFailed).toBe(false);
  });

  it("reads a case's failed status through the normaliser, whitespace and all", async () => {
    // The list's half of one order's two views. The fill is the single place the map is written,
    // so it is where the column is read once; the detail's own flag reads the same column through
    // the same accessor in the family cut that wraps it. Before that, both sides read it raw and
    // both were wrong the same way - which is the state this pins so it cannot come back.
    db.orders.findMany.mockResolvedValue([
      { id: "o-padded", status: "Paid", paymentMethod: "card", total: 100, userId: "u1" },
      { id: "o-plain", status: "Paid", paymentMethod: "card", total: 100, userId: "u1" },
    ]);
    db.order_cases.aggregateRaw.mockResolvedValue([
      { _id: { $oid: "case-padded" }, orderId: "o-padded", refundStatus: "failed " },
      { _id: { $oid: "case-plain" }, orderId: "o-plain", refundStatus: "failed" },
    ]);
    const res = makeRes();

    await getUserOrders({ user: { id: "u1" }, query: {} } as any, res, jest.fn());

    const payload = res.json.mock.calls[0][0];
    const byId = Object.fromEntries(payload.orders.map((o: any) => [o.id, o]));
    expect(byId["o-padded"].refundFailed).toBe(true);
    expect(byId["o-plain"].refundFailed).toBe(true);
  });

  it("asks once for the page's cases, not once per order", async () => {
    db.orders.findMany.mockResolvedValue([
      { id: "o-1", status: "Paid", paymentMethod: "card", total: 100, userId: "u1" },
      { id: "o-2", status: "Paid", paymentMethod: "card", total: 200, userId: "u1" },
    ]);
    await getUserOrders({ user: { id: "u1" }, query: {} } as any, makeRes(), jest.fn());
    // One read for the page, and its match names both orders - in both id types, which is why
    // the pipeline is asserted rather than a typed `where`.
    expect(db.order_cases.aggregateRaw).toHaveBeenCalledTimes(1);
    expect(db.order_cases.aggregateRaw.mock.calls[0][0].pipeline[0].$match.orderId.$in).toEqual([
      "o-1",
      "o-2",
    ]);
  });
});

describe("the order list's refund column", () => {
  it("prints a line for a Paid order whose case refund failed", () => {
    (useQuery as any).mockReturnValue({
      data: [
        {
          id: "ord_01HZX9FAILED1",
          status: "Paid",
          paymentMethod: "card",
          total: 487,
          createdAt: new Date().toISOString(),
          refundFailed: true,
          // What the server sends for this row: the headline, with the failure as its
          // refund detail. The table prints this, not a word it derived itself.
          orderHeadline: {
            label: "Paid",
            sentence: "The shop has your payment.",
            buyerUpdate: false,
            refundDetail: { sentence: "Refund failed", buyerUpdate: true },
          },
        },
      ],
      isLoading: false,
    });
    render(<OrdersTable enabled />);
    // The list has a phone card and a desktop row; both carry the line.
    expect(screen.getAllByText("Refund failed").length).toBeGreaterThan(0);
  });

  it("prints nothing when there is no refund to report", () => {
    (useQuery as any).mockReturnValue({
      data: [
        {
          id: "ord_01HZX9PLAIN22",
          status: "Paid",
          paymentMethod: "card",
          total: 487,
          createdAt: new Date().toISOString(),
        },
      ],
      isLoading: false,
    });
    render(<OrdersTable enabled />);
    expect(screen.queryByText("Refund failed")).toBeNull();
  });
});
