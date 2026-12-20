// The reconciliation queue: a stamped order needs a person, and until this list
// existed the only place that said so was the one notification written when the
// stamp landed. Miss the notification and an order with the buyer's money taken
// and its stock back was invisible.
//
// These cover the list behind the screen: which orders it holds, the order they
// come in, that it is paginated rather than unbounded, and that the buyer in the
// payload is id and name only.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => {
  const client: any = {
    orders: { findMany: jest.fn(), count: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
  };
  client.$transaction = jest.fn((fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(client)));
  return { __esModule: true, default: client };
});
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: jest.fn(),
  refundAlreadyIssued: jest.fn(),
  refundStateAtProvider: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import { getReconciliationQueue } from "../../apps/order-service/src/controllers/order";
import { stampedOrderWhere } from "../../apps/order-service/src/utils/order-list-filters";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const call = async (query: any = {}) => {
  const res = makeRes();
  await getReconciliationQueue({ query } as any, res, jest.fn());
  return res;
};

const stamped = (id: string, at: string) => ({
  id,
  status: "abandoned",
  total: 300,
  paymentMethod: "Credit Card",
  needsReconciliationAt: new Date(at),
  reconciliationReason: "Payment captured for an order whose stock is no longer held.",
  createdAt: new Date("2026-12-06T08:00:00Z"),
  user: { id: "buyer-1", name: "Buyer" },
  shop: { id: "shop-1", name: "Shop" },
});

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findMany.mockResolvedValue([]);
  db.orders.count.mockResolvedValue(0);
});

describe("the reconciliation queue", () => {
  it("reads only stamped, live orders", async () => {
    await call();

    expect(db.orders.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: stampedOrderWhere() }),
    );
    expect(db.orders.count).toHaveBeenCalledWith({ where: stampedOrderWhere() });
  });

  it("lists the oldest stamp first, with the id as the tiebreak", async () => {
    await call();

    expect(db.orders.findMany.mock.calls[0][0].orderBy).toEqual([
      { needsReconciliationAt: "asc" },
      { id: "asc" },
    ]);
  });

  it("pages, so the list cannot grow without a bound", async () => {
    db.orders.count.mockResolvedValue(57);
    await call({ page: "3", limit: "20" });

    const args = db.orders.findMany.mock.calls[0][0];
    expect(args.skip).toBe(40);
    expect(args.take).toBe(20);

    const body = (await call({ page: "1", limit: "20" })).json.mock.calls[0][0];
    expect(body).toEqual(
      expect.objectContaining({ currentPage: 1, totalPages: 3, total: 57 }),
    );
  });

  it("caps the page size rather than trusting the query string", async () => {
    await call({ limit: "500" });

    expect(db.orders.findMany.mock.calls[0][0].take).toBe(50);
  });

  it("returns both stamped orders, in the order the query asked for", async () => {
    db.orders.findMany.mockResolvedValue([
      stamped("order-older", "2026-12-01T09:00:00Z"),
      stamped("order-newer", "2026-12-05T09:00:00Z"),
    ]);
    db.orders.count.mockResolvedValue(2);

    const res = await call();
    const body = res.json.mock.calls[0][0];

    expect(body.orders.map((row: any) => row.id)).toEqual(["order-older", "order-newer"]);
    expect(body.total).toBe(2);
  });

  it("sends the buyer's id and name and nothing else", async () => {
    await call();

    const select = db.orders.findMany.mock.calls[0][0].select;
    expect(select.user).toEqual({ select: { id: true, name: true } });
    expect(select.shop).toEqual({ select: { id: true, name: true } });
    // The fields the screen needs to decide, and no address, items or intent.
    // The two refund fields are what stop the row offering a completion the clear
    // route refuses: an order whose money has gone back shows no button.
    expect(Object.keys(select).sort()).toEqual([
      // The chargeback record: the refusal tells a dispute the bank has decided from one it is
      // still deciding, so both columns have to arrive with the row (row 2233).
      "chargebackLostAt",
      "chargebackLostMinor",
      "createdAt",
      "id",
      "needsReconciliationAt",
      // The label the buyer reads on their own page, and the one support searches by. The row is
      // decided by a person who then names it to somebody, so the screen needs the number as well
      // as the id - and the id stays, because it is the URL and the provider's reference.
      "orderNumber",
      "paymentMethod",
      // Row 1189: the screen decides the row's action from the kind, with the sentence as
      // the fallback, so the kind has to arrive with the row.
      "reconciliationKind",
      "reconciliationReason",
      // An amount the order says is owed back. It is a refund on the record with no committed
      // figure, and without it the screen classified such a row as untouched and offered the
      // close on money the order already says is owed (row five). It is part of the list this
      // case pins, not an exception to it: a key added to the select without a line here is a
      // key nobody decided on.
      "refundOwedMinor",
      // The marker a legacy cap was measured from, so the refusal prices what is still owed rather
      // than the whole total the column carries (row 2233).
      "refundSettledBaseMinor",
      // The money that moved. The screen classifies the row's action from this and names the
      // committed figure beside it: the cap alone offered "Close as refunded" on a reservation,
      // which closes an order as Cancelled on money that never left.
      "refundSettledMinor",
      "refundStatus",
      "refundedMinor",
      "shop",
      "status",
      "total",
      "user",
    ]);
  });
});
