// Row 462: a provider-only refund is recorded on the order, not only in prose.
//
// The reconciliation clear could close an order as Cancelled because the payment
// provider showed the money already back in full. It said so in a refundNote
// sentence and in the audit row's metadata, and left refundedMinor and
// refundStatus alone - so every figure that sums refundedMinor (net revenue, the
// seller totals, the refund queue's own numbers) missed a refund that had really
// happened, and the order read Cancelled with a sentence in a text column.
//
// The write has to be guarded, because refundedMinor is a running total with
// several writers and the provider is the better record of what it paid. These
// assert the guard as well as the fields: an amount another writer moved in
// between makes this write match nothing and the admin is told to reload, rather
// than this one assigning a number over it.
import { transactionView } from "../helpers/interactive-transaction-fixture";

const { resetRawCommandDoubles } = require("../helpers/raw-command");

jest.mock("@packages/libs/prisma", () => {
  // Which transaction each write went through. The pin below is about the CONSEQUENCE - the order
  // closed and its log carrying the money, both committed together - so the case asserts that
  // directly instead of counting writes.
  const txState: { inTransaction: boolean; writes: Array<{ op: string; inTransaction: boolean }> } = {
    inTransaction: false,
    writes: [],
  };
  const record = (op: string) => txState.writes.push({ op, inTransaction: txState.inTransaction });
  return {
  __esModule: true,
  default: {
    __txState: txState,
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble({ "507f1f77bcf86cd799439011": 1, "order-1": 1 }),
    order_events: { findMany: jest.fn(async () => [{ seq: 1, kind: "order_placed", actorType: "buyer", at: new Date(0), data: null }]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => { record("order_events.create"); return args?.data ?? {}; }) },
    orders: { findUnique: jest.fn(), updateMany: jest.fn(async () => { record("orders.updateMany"); return { count: 1 }; }) },
    users: { findUnique: jest.fn() },
    products: { findMany: jest.fn() },
    stock_reservations: { findMany: jest.fn() },
    audit_logs: { create: jest.fn().mockResolvedValue({}) },
    // The full-refund close now also closes the order's expiry queue row, in the same transaction.
    reconciliation_work_items: { updateMany: jest.fn() },
    $transaction: jest.fn(),
  },
  };
});

// The seller's reversal for this refund is a mock here: this suite owns the order's own record.
// What it must not become is a real write against the prisma double above, which knows nothing
// about wallets.
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerInTransaction: jest.fn(async () => undefined),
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
// Rows 1190/1196: the route reads the full reading, which carries why a question could not
// be answered and the provider's amount when the money came back in part. Each case below
// names a state, so the reading is built from it unless the case names a reading of its own.
const refundReadingAtProvider: jest.Mock = jest.fn(async (order: any) => {
  const state = await refundStateAtProvider(order);
  // A case that names the old flat "unknown" means the read failed: that is the cause the
  // classification separates out, and it keeps every case below saying one thing.
  return state === "unknown" ? { state: "unaskable", why: "provider_read_failed" } : { state };
});
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  refundStateAtProvider: (...a: any[]) => refundStateAtProvider(...a),
  refundReadingAtProvider: (...a: any[]) => refundReadingAtProvider(...a),
}));

import prisma from "@packages/libs/prisma";
import { clearReconciliation } from "../../apps/order-service/src/controllers/order/reconciliation";
import { unset } from "../../packages/libs/mongo/unset";

const db = prisma as any;

const STAMP = new Date("2026-12-06T08:00:00.000Z");

// The row's version is read from the raw-command double's own store, not pinned to 1: the two
// halves of this fixture have to model the same world, and a constant here is a row that never
// moves while the double's store climbs - which is what made a second append in one transaction
// look like a concurrent writer.
const rowVersion = () => Number((db?.$runCommandRaw?.versions?.get("order-1") ?? 1));
const stampedOrder = (over: Record<string, any> = {}) => ({
  id: "order-1",
  status: "abandoned",
  stateVersion: rowVersion(),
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

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

const call = async () => {
  const res = makeRes();
  const next = jest.fn();
  await clearReconciliation(
    {
      params: { orderId: "507f1f77bcf86cd799439011" },
      body: { reason: "Seller restocked the two missing units" },
      user: { id: "admin-1", role: "admin" },
      requestId: "req-1",
    } as any,
    res,
    next,
  );
  return { res, next };
};

const closeWrite = () => db.orders.updateMany.mock.calls[0][0];

beforeEach(() => {
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
  jest.clearAllMocks();
  refundStateAtProvider.mockResolvedValue("none");
  db.users.findUnique.mockResolvedValue({ id: "buyer-1", name: "Buyer", email: "b@example.com" });
  db.stock_reservations.findMany.mockResolvedValue([]);
  db.products.findMany.mockResolvedValue([{ id: "p1", stock: 3 }]);
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.$transaction.mockImplementation(async (fn: any) => {
    db.__txState.inTransaction = true;
    try {
      return await fn(transactionView(db));
    } finally {
      db.__txState.inTransaction = false;
    }
  });
  db.__txState.writes.length = 0;
  // No expiry queue row for these orders: the close matches nothing and the order's own write is
  // what these cases are about.
  db.reconciliation_work_items.updateMany.mockResolvedValue({ count: 0 });
});

it("puts the provider-confirmed refund on the order's own record, in the write that closes it", async () => {
  // A hand refund in the provider writes nothing on the order, so the clear is the
  // only writer here - and the amount has to land where reports read it.
  refundStateAtProvider.mockResolvedValue("succeeded");
  db.orders.findUnique.mockImplementation(async () => stampedOrder());

  const { res } = await call();

  expect(res.status).toHaveBeenCalledWith(200);
  // The count that stood here was a proxy for one consequence: a second write could leave an order
  // closed with no refund on it. Inside this transaction that cannot happen - the close and its log
  // commit or abort together - and the append needs a write of its own, because every event append
  // moves the order's version. So the consequence is pinned directly rather than the proxy: the order
  // is closed, the log carries the money this write moved, and every write went through the same
  // transaction. The extra write is the log's version move, not a second refund.
  const settled = db.order_events.create.mock.calls
    .map((c: any[]) => c[0].data)
    .filter((d: any) => d?.kind === "refund_settled");
  expect(settled).toHaveLength(1);
  // 30000 here because this row settles nothing before the write: it pins the consequence (the log
  // carries the money, the order is closed, both in one transaction), not the increment. The row that
  // distinguishes an increment from a total is in clear-reconciliation.spec, where the column and the
  // marker already stand at 20000 and the event must say 10000 against a 30000 total.
  expect(settled[0].data).toMatchObject({ amountMinor: 30000 });
  const close = db.orders.updateMany.mock.calls[0][0];
  expect(close.data).toMatchObject({ status: "Cancelled", refundedMinor: 30000 });
  expect(db.__txState.writes.length).toBeGreaterThanOrEqual(2);
  expect(db.__txState.writes.every((w: any) => w.inTransaction)).toBe(true);
  const write = closeWrite();
  expect(write.data).toEqual(
    expect.objectContaining({
      status: "Cancelled",
      refundStatus: "refunded",
      // Nothing is owed once the money is back, and the three sibling writes that
      // set this status clear it in the same write.
      refundOwedMinor: null, refundSettledBaseMinor: null,
      // The order's total in minor units - the unit the ledger, the provider and
      // a case decision all use.
      refundedMinor: 30000,
    }),
  );
  // Guarded on the state it read: absent, null or zero all mean "nothing
  // refunded", and a plain null filter would match none of the absent rows.
  expect(write.where.AND).toEqual([
    { OR: [...unset("refundedMinor").OR, { refundedMinor: 0 }] },
  ]);
  expect(db.audit_logs.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      metadata: expect.objectContaining({
        refundedMinor: 30000,
        totalMinor: 30000,
        refundRecordedOnTheOrder: true,
      }),
    }),
  });
});

it("completes the record when the order knew of a smaller refund than the provider paid", async () => {
  // The provider shows this order's payment refunded in full while the order
  // records a tenth of it. The full amount is what is true, and the write is
  // pinned to the value it read so it cannot land on a different one.
  refundStateAtProvider.mockResolvedValue("succeeded");
  db.orders.findUnique.mockImplementation(async () => stampedOrder({ refundedMinor: 10000 }));

  const { res } = await call();

  expect(res.status).toHaveBeenCalledWith(200);
  const write = closeWrite();
  expect(write.data.refundedMinor).toBe(30000);
  expect(write.where.AND).toEqual([{ refundedMinor: 10000 }]);
});

it("leaves an amount the order already records alone, and still states the outcome", async () => {
  // The other arm of refundOutcome: the order's own record is what proved the
  // refund. Nothing to add, but the status still says the money is back.
  //
  // No refundStatus on this row on purpose. A decided status beside a full recorded amount is
  // now refused before the amount is read, because that is the shape the expiry writer leaves
  // on an order it still owes the buyer. The arm this case pins is the one with no status, and
  // that is also the clear's main path.
  db.orders.findUnique.mockImplementation(async () => stampedOrder({ refundedMinor: 30000 }));

  const { res } = await call();

  expect(res.status).toHaveBeenCalledWith(200);
  const write = closeWrite();
  expect(write.data.refundStatus).toBe("refunded");
  expect(write.data).not.toHaveProperty("refundedMinor");
  // No amount to guard, so the claim is the one it always was, plus the marker pin: the marker
  // moves on this write even when no money is added, so the claim has to say which marker it
  // read. This row carries none, so the claim asks for one that is still absent - a webhook that
  // set a marker between the read and this write makes the claim match nothing instead of adding
  // an increment on top of a figure this request never saw.
  expect(write.where).toEqual({
    id: "order-1",
    status: "abandoned",
    needsReconciliationAt: { not: null },
    OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }],
  });
});

it("writes nothing when the guarded close matches no row", async () => {
  // Another writer moved the amount, or the order moved on. The route already
  // answers a lost claim with 409 and a reload; that is what keeps this from
  // overwriting a refund someone else recorded.
  refundStateAtProvider.mockResolvedValue("succeeded");
  db.orders.findUnique.mockImplementation(async () => stampedOrder());
  db.orders.updateMany.mockResolvedValue({ count: 0 });

  const { res } = await call();

  expect(res.status).toHaveBeenCalledWith(409);
  // The claim pins the refund marker to the figure it read, so a miss can mean the
  // marker moved while the order is still stamped and still waiting. The sentence names
  // the terms and claims only that nothing was written.
  expect(res.json.mock.calls[0][0].message).toMatch(/moved while you were looking at it/);
  expect(res.json.mock.calls[0][0].message).toMatch(/Nothing was written/);
  expect(res.json.mock.calls[0][0].message).not.toMatch(/no longer waiting for reconciliation/);
  expect(db.audit_logs.create).not.toHaveBeenCalled();
  expect(completeOrders).not.toHaveBeenCalled();
});
