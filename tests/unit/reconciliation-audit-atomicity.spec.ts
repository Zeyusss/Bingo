// Row 1247: the audit row for a reconciliation decision must commit with the write it
// describes, or not at all.
//
// Both closes in reconciliation.ts answer the money question in a durable write and then
// call writeAuditLog after it. `writeAuditLog` is best effort by design (audit-log.ts:103-107):
// it catches its own failure, logs it and returns, so a failing audit collection leaves a
// closed order - or a recorded chargeback loss - with no independent record that anyone
// decided it. The person's name and reason are on the order, but the audit log's copy, the
// one that is not writable by the same caller, is simply missing.
//
// These assert the property the fix has to give: when the audit cannot be written, the
// decision must not stand. A transaction that throws leaves nothing behind, so the harness
// below puts the store back the way Mongo would - which is what makes the assertion about
// the order's state meaningful rather than a claim about mock calls.
import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    order_events: { findMany: jest.fn(async () => [{ seq: 1, kind: "order_placed", actorType: "buyer", at: new Date(0), data: null }]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    users: { findUnique: jest.fn() },
    products: { findMany: jest.fn(), findUnique: jest.fn() },
    stock_reservations: { findMany: jest.fn(), updateMany: jest.fn() },
    audit_logs: { create: jest.fn() },
    $transaction: jest.fn(),
    $runCommandRaw: jest.fn(),
  },
}));

const completeOrders = jest.fn();
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: (...a: any[]) => completeOrders(...a),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error {},
}));

const refundStateAtProvider = jest.fn();
const refundReadingAtProvider = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  refundStateAtProvider: (...a: any[]) => refundStateAtProvider(...a),
  refundReadingAtProvider: (...a: any[]) => refundReadingAtProvider(...a),
}));

const syncSellerLedgerInTransaction = jest.fn();
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerInTransaction: (...a: any[]) => syncSellerLedgerInTransaction(...a),
}));

import prisma from "@packages/libs/prisma";
import { DISPUTE_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";
import {
  clearReconciliation,
  closeLostChargeback,
} from "../../apps/order-service/src/controllers/order/reconciliation";

const db = prisma as any;
const ORDER_ID = "507f1f77bcf86cd799439011";
const STAMP = new Date("2026-12-06T08:00:00.000Z");

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

// The order document both routes write, held where a test can look at it after the
// failure, plus the audit rows that actually landed.
type Store = { order: Record<string, any>; auditRows: number; auditAttempts: number };

// A double for the database in the shape these two routes use it. `db` is the untransacted
// client and `tx` the one a transaction hands its callback. A write inside a transaction
// lands on the store, and a throw inside one puts the store back: that is the only thing
// about a transaction these tests depend on.
const harness = (order: Record<string, any>, auditFails: boolean) => {
  const store: Store = { order: { ...order }, auditRows: 0, auditAttempts: 0 };

  const writeOrder = async (args: any) => {
    Object.assign(store.order, args?.data ?? {});
    return { count: 1 };
  };
  const auditCreate = async () => {
    store.auditAttempts += 1;
    if (auditFails) throw new Error("the audit collection is unavailable");
    store.auditRows += 1;
    return {};
  };

  // A transaction client for the collections this route touches, and an answer for any
  // other call it makes: the assertions are about the order document and the audit row,
  // so everything else only has to not throw.
  const permissiveCollection = () =>
    new Proxy(
      {},
      {
        get: (_target, method) =>
          jest.fn(async () => {
            if (method === "findMany" || method === "aggregate") return [];
            if (method === "findFirst" || method === "findUnique") return null;
            return { count: 1 };
          }),
      },
    );
  // The version the row reports has to be the one the raw double's store holds, not a constant: a
  // constant row beside a climbing store is one double modelling two worlds, and the second event
  // append in a transaction then looks like a concurrent writer.
  const rawDouble: any = require("../helpers/raw-command").rawCommandDouble({ "507f1f77bcf86cd799439011": 1 });
  const versionNow = () => Number(rawDouble?.versions?.get("507f1f77bcf86cd799439011") ?? 1);
  const tx: any = new Proxy(
    {
      order_events: { findMany: jest.fn(async () => [{ seq: 1, kind: "order_placed", actorType: "buyer", at: new Date(0), data: null }]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
      $runCommandRaw: rawDouble,
      orders: { updateMany: jest.fn(writeOrder), findUnique: jest.fn(async () => ({ stateVersion: versionNow() })) },
      audit_logs: { create: jest.fn(auditCreate) },
    },
    {
      get: (target: any, prop) =>
        prop in target ? target[prop] : permissiveCollection(),
    },
  );

  db.orders.updateMany.mockImplementation(writeOrder);
  db.audit_logs.create.mockImplementation(auditCreate);
  db.$transaction.mockImplementation(async (fn: any) => {
    // A shallow copy is enough - the routes write top-level fields - and it keeps the
    // Date values as Date objects, which is what the assertions compare against.
    const before = { ...store.order };
    try {
      return await fn(asTransactionHandle(tx));
    } catch (error) {
      store.order = before;
      throw error;
    }
  });

  return { store, tx };
};

const callClear = async () => {
  const res = makeRes();
  const next = jest.fn();
  await clearReconciliation(
    {
      params: { orderId: ORDER_ID },
      body: { reason: "Seller restocked the two missing units" },
      user: { id: "admin-1", role: "admin" },
      requestId: "req-1",
    } as any,
    res,
    next,
  );
  return { res, next };
};

const callLostChargeback = async () => {
  const res = makeRes();
  const next = jest.fn();
  await closeLostChargeback(
    {
      params: { orderId: ORDER_ID },
      body: { reason: "Stripe shows the dispute closed as lost", amountMinor: 30000 },
      user: { id: "admin-1", role: "admin" },
      requestId: "req-1",
    } as any,
    res,
    next,
  );
  return { res, next };
};

const stampedOrder = (over: Record<string, any> = {}) => ({
  id: ORDER_ID,
  status: "abandoned",
  stateVersion: 1,
  sessionId: "session-1",
  shopId: "shop-1",
  userId: "buyer-1",
  isDeleted: false,
  total: 300,
  paymentIntentId: "pi_1",
  paymentMethod: "Credit Card",
  items: [{ productId: "p1", quantity: 3 }],
  needsReconciliationAt: STAMP,
  reconciliationReason: "Payment captured for an order whose stock is no longer held.",
  ...over,
});

const lostChargebackOrder = (over: Record<string, any> = {}) => ({
  id: ORDER_ID,
  status: "Paid",
  stateVersion: 1,
  shopId: "shop-1",
  userId: "buyer-1",
  isDeleted: false,
  total: 300,
  paymentIntentId: "pi_1",
  paymentMethod: "Credit Card",
  refundStatus: "disputed",
  refundedMinor: 0,
  needsReconciliationAt: STAMP,
  reconciliationReason: DISPUTE_RECONCILIATION_REASON,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  refundStateAtProvider.mockResolvedValue("succeeded");
  // The clear reads the provider through refundReadingAtProvider and decides from
  // refundOutcome; "succeeded" is the arm that closes the order as Cancelled with the
  // refund on its record.
  refundReadingAtProvider.mockResolvedValue({ state: "succeeded" });
  completeOrders.mockResolvedValue([]);
  syncSellerLedgerInTransaction.mockResolvedValue({ written: [], dropped: null, refusals: [] });
  // The clear reads the buyer, the holds and the stock before it decides anything about
  // the money, so a case that only cares about the audit still has to answer them.
  db.users.findUnique.mockResolvedValue({ id: "buyer-1", name: "Buyer", email: "b@example.com" });
  db.stock_reservations.findMany.mockResolvedValue([]);
  db.products.findMany.mockResolvedValue([{ id: "p1", stock: 3 }]);
});

describe("an audit row that cannot be written", () => {
  it("does not leave the order closed when the refunded close cannot be audited", async () => {
    // The provider has paid the order back in full, so the clear closes it as Cancelled
    // with the refund on the record. The audit row is the independent copy of that
    // decision, and it is the only one that is not on the order itself.
    db.orders.findUnique.mockResolvedValue(stampedOrder());
    const { store, tx } = harness(stampedOrder(), true);

    const { res, next } = await callClear();
    expect(store.auditAttempts).toBe(1);
    // The decision must not stand: the order is still waiting for a person.
    expect(store.order.needsReconciliationAt).toEqual(STAMP);
    expect(store.order.status).toBe("abandoned");
    expect(store.auditRows).toBe(0);
    // And the caller is told it failed, rather than shown a 200 over a close that was
    // rolled back.
    expect(res.status).not.toHaveBeenCalledWith(200);
    expect(next).toHaveBeenCalled();
    // The write and the audit go through the same client, which is what makes them one
    // commit: the untransacted client must not have written the order.
    expect(tx.orders.updateMany).toHaveBeenCalled();
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("does not record the chargeback loss when the audit cannot be written", async () => {
    // The loss write and the seller's debit already share one commit; the audit row that
    // says a person recorded the bank's decision has to be in it too.
    db.orders.findUnique.mockResolvedValue(lostChargebackOrder());
    const { store, tx } = harness(lostChargebackOrder(), true);

    const { res, next } = await callLostChargeback();

    expect(store.auditAttempts).toBe(1);
    expect(store.order.needsReconciliationAt).toEqual(STAMP);
    expect(store.order.chargebackLostMinor).toBeUndefined();
    expect(store.auditRows).toBe(0);
    expect(res.status).not.toHaveBeenCalledWith(200);
    expect(next).toHaveBeenCalled();
    expect(tx.orders.updateMany).toHaveBeenCalled();
  });
});
