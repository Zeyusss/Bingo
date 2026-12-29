import { expectColumnWriteRidesAnAppend } from "../helpers/column-write-rides-an-append";
// Rows 206/215: the one action that clears a reconciliation stamp.
//
// A paid order whose units were already given back is stamped by the webhook
// (orders.ts flagPaidOrdersWithoutStock) and claimableOrderWhere then refuses to
// complete it, so before this nothing could clear the stamp and the order was
// unclaimable for good.
//
// Clearing the stamp alone is not enough: completeOrders is only called by the
// COD placement and the webhook, and the webhook answered this order a day ago.
// So the action completes the order itself, through completeOrders, and these
// assert both halves - the completion it performs, and the clear it refuses when
// the units are not there.
import { transactionView } from "../helpers/interactive-transaction-fixture";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    users: { findUnique: jest.fn() },
    products: { findMany: jest.fn(), findUnique: jest.fn() },
    stock_reservations: { findMany: jest.fn(), updateMany: jest.fn() },
    audit_logs: { create: jest.fn().mockResolvedValue({}) },
    // The full-refund close also closes the order's expiry queue row, in the same transaction.
    reconciliation_work_items: { updateMany: jest.fn() },
    // Row 248's re-cut releases the surplus through one transaction and one raw
    // counter write; these are the two calls that release makes.
    $transaction: jest.fn(),
    $runCommandRaw: jest.fn(),
  },
}));

const completeOrders = jest.fn();
class OutOfStockError extends Error {
  productId?: string;
}
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: (...a: any[]) => completeOrders(...a),
  OutOfStockError,
  CouponCapReachedError: class CouponCapReachedError extends Error {},
}));

// The provider is asked for the charge's refunds, because a hand refund writes
// nothing on the order. Every case below says what it answers.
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
// The seller's reversal for the refund this route records is asserted here, not exercised: what
// it does to a wallet is the writer's own suite. What this suite owns is that the refund and the
// reversal are one transaction, which is why the call is a mock with its arguments checked.
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerInTransaction: jest.fn(async () => undefined),
}));
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  refundStateAtProvider: (...a: any[]) => refundStateAtProvider(...a),
  refundReadingAtProvider: (...a: any[]) => refundReadingAtProvider(...a),
}));

import prisma from "@packages/libs/prisma";
import { clearReconciliation } from "../../apps/order-service/src/controllers/order/reconciliation";

const db = prisma as any;

const STAMP = new Date("2026-12-06T08:00:00.000Z");

const stampedOrder = (over: Record<string, any> = {}) => ({
  id: "order-1",
  status: "abandoned",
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

// The state every admin handler runs in: isAdmin has already settled who is
// acting and put the operator on req.user.
const call = async (body: Record<string, any> = { reason: "Seller restocked the two missing units" }) => {
  const res = makeRes();
  const next = jest.fn();
  await clearReconciliation(
    {
      params: { orderId: "507f1f77bcf86cd799439011" },
      body,
      user: { id: "admin-1", role: "admin" },
      requestId: "req-1",
    } as any,
    res,
    next,
  );
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  // clearAllMocks keeps implementations, so the provider's answer is set here for
  // every case rather than left over from the one before it.
  refundStateAtProvider.mockResolvedValue("none");
  db.users.findUnique.mockResolvedValue({ id: "buyer-1", name: "Buyer", email: "b@example.com" });
  db.stock_reservations.findMany.mockResolvedValue([]);
  // The release's two writes: the row is claimed and the counter moves.
  db.stock_reservations.updateMany.mockResolvedValue({ count: 1 });
  db.products.findUnique.mockResolvedValue({ id: "p1" });
  // Every command answers a row carrying a version: the version write refuses an empty `{ value: {} }`,
  // which is a row with no version - the state that write exists to remove.
  db.$runCommandRaw.mockResolvedValue({ n: 1, ok: 1, value: { stateVersion: 1 }, cursor: { firstBatch: [] } });
  db.$transaction.mockImplementation(async (fn: any) => fn(transactionView(db)));
  // No expiry queue row for these orders: the close matches nothing and the order's own close is
  // what the cases are about.
  db.reconciliation_work_items.updateMany.mockResolvedValue({ count: 0 });
  db.products.findMany.mockResolvedValue([{ id: "p1", stock: 3 }]);
  completeOrders.mockImplementation(async (orders: any[]) => orders);
});

describe("clearing a reconciliation stamp", () => {
  it("completes the order and clears the stamp in the same claim", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder());

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(200);
    // The lines are a relation, not columns on the order: a read without this
    // include hands the shortfall check an empty list and clears blind.
    expect(db.orders.findUnique).toHaveBeenCalledWith({
      where: { id: "507f1f77bcf86cd799439011" },
      include: { items: true },
    });
    expect(completeOrders).toHaveBeenCalledTimes(1);
    const [orders, buyer, update, statuses, options] = completeOrders.mock.calls[0];
    expect(orders.map((o: any) => o.id)).toEqual(["order-1"]);
    expect(buyer).toEqual({ id: "buyer-1", name: "Buyer", email: "b@example.com" });
    // Paid, with the stamp cleared in the same write: a cleared order that is not
    // completed would be swept and refunded, which is worse than stamped.
    expect(update).toEqual(
      expect.objectContaining({
        status: "Paid",
        needsReconciliationAt: null,
        reconciliationClearedBy: "admin-1",
        reconciliationClearedReason: "Seller restocked the two missing units",
        reconciliationClearedAt: expect.any(Date),
      }),
    );
    // The clearer passes the writer's own list, so the two cannot drift.
    expect(statuses).toEqual(["pending_payment", "abandoned"]);
    expect(options).toEqual({ claimStampedOrder: true, stockOnly: true });
    // Who cleared it, and that it was a reconciliation clear, are on the record.
    expect(db.audit_logs.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actorType: "admin",
        actorId: "admin-1",
        action: "order.reconciliation_cleared",
        targetType: "order",
        targetId: "order-1",
      }),
    });
  });

  it("clears it when no row is held but the stock is there", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder({ status: "pending_payment" }));

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(completeOrders).toHaveBeenCalledTimes(1);
  });

  // The measured case from #522, pointed the other way: completion is what takes
  // the units, so clearing while they are gone is what completes an order nobody
  // can fulfil.
  it("refuses while the units are still gone, and completes nothing", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder());
    db.products.findMany.mockResolvedValue([{ id: "p1", stock: 0 }]);

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("still not there") }),
    );
    expect(completeOrders).not.toHaveBeenCalled();
    expect(db.audit_logs.create).not.toHaveBeenCalled();
  });

  // A partial hold is not half covered: commitReservation commits the row and
  // reports the product committed whatever its quantity, so the rest of the line
  // is skipped and the order goes Paid for units never taken.
  it("refuses a partial hold even when the rest is in stock", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder());
    db.stock_reservations.findMany.mockResolvedValue([{ productId: "p1", quantity: 1 }]);
    db.products.findMany.mockResolvedValue([{ id: "p1", stock: 5 }]);

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(completeOrders).not.toHaveBeenCalled();
  });

  // Row 248. A hold larger than the need used to pass this check (held >=
  // needed), and completion then converted the session's whole held row:
  // commitReservation moves all of it from reservedStock into totalSales, so the
  // units the order does not contain were recorded as sold while the response
  // said they came from available stock. The clear now refuses that shape and
  // leaves the surplus to a person, because the excess has to be released rather
  // than sold or reported as available.
  it("refuses a hold larger than the need instead of selling the excess", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder());
    db.stock_reservations.findMany.mockResolvedValue([{ id: "r1", productId: "p1", quantity: 5 }]);
    db.products.findMany.mockResolvedValue([{ id: "p1", stock: 0 }]);

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("holds 5 for an order of 3"),
      }),
    );
    expect(completeOrders).not.toHaveBeenCalled();
    expect(db.audit_logs.create).not.toHaveBeenCalled();
  });

  // The refusal told an admin to "release the surplus hold, then clear it" and no
  // route could do that. The excess is now released at the point of refusal, and
  // only the excess: the row keeps the hold the order needs, so the clear that
  // follows converts what the order contains.
  it("releases exactly the excess and keeps the hold the order needs", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder());
    db.stock_reservations.findMany.mockResolvedValue([{ id: "r1", productId: "p1", quantity: 5 }]);
    db.products.findMany.mockResolvedValue([{ id: "p1", stock: 0 }]);

    const { res } = await call();

    // 5 held for an order of 3: two units go back, three stay held.
    expect(db.stock_reservations.updateMany).toHaveBeenCalledWith({
      where: { id: "r1", state: "held", quantity: { gte: 2 } },
      data: { quantity: { decrement: 2 } },
    });
    expect(db.stock_reservations.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { quantity: { decrement: 5 } } }),
    );
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("The surplus was released (2 of p1 unit(s))"),
      }),
    );
  });

  // The excess can span more than one held row for the same product. When the
  // first row moves under the clear (its claim matches nothing), the release has
  // to carry on with the next row rather than stop: a silent break leaves the 409
  // with neither the released nor the stuck clause, which is a refusal that names
  // no next step.
  it("releases across two held rows when the first one moves under it", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder());
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "r1", productId: "p1", quantity: 2 },
      { id: "r2", productId: "p1", quantity: 3 },
    ]);
    db.products.findMany.mockResolvedValue([{ id: "p1", stock: 0 }]);
    // r1 no longer holds what was read; r2 still does.
    db.stock_reservations.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValue({ count: 1 });

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("The surplus was released (2 of p1 unit(s))"),
      }),
    );
  });

  // Every row for the product can move under the clear, and then nothing was
  // released. The 409 has to say what is still surplus and what to do next -
  // without this case the unplaced sentence is a path no test drives.
  it("names the units still surplus when every row moves under it", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder());
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "r1", productId: "p1", quantity: 2 },
      { id: "r2", productId: "p1", quantity: 3 },
    ]);
    db.products.findMany.mockResolvedValue([{ id: "p1", stock: 0 }]);
    db.stock_reservations.updateMany.mockResolvedValue({ count: 0 });

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("2 of p1 unit(s) are still surplus"),
      }),
    );
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("clear it again to re-read it"),
      }),
    );
  });

  // A stuck take must not end the attempt for the product: a later row's smaller
  // take can still fit under the same counter.
  it("keeps trying smaller rows after the counter refuses a large take", async () => {
    db.orders.findUnique.mockResolvedValue(
      stampedOrder({ items: [{ productId: "p1", quantity: 1 }] }),
    );
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "r1", productId: "p1", quantity: 5 },
      { id: "r2", productId: "p1", quantity: 1 },
    ]);
    db.products.findMany.mockResolvedValue([{ id: "p1", stock: 0 }]);
    // The counter covers one unit: the take of 5 fails, the take of 1 succeeds.
    db.$runCommandRaw
      .mockResolvedValueOnce({ n: 0, ok: 1, cursor: { firstBatch: [] } })
      .mockResolvedValue({ n: 1, ok: 1, cursor: { firstBatch: [] } });

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("The surplus was released (1 of p1 unit(s))"),
      }),
    );
  });

  // The advice has to stay true when the release cannot happen: a counter short
  // of the excess leaves the row held, and the message says so instead of telling
  // an admin to clear it again.
  it("says the surplus could not be released when the counter is short", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder());
    db.stock_reservations.findMany.mockResolvedValue([{ id: "r1", productId: "p1", quantity: 5 }]);
    db.products.findMany.mockResolvedValue([{ id: "p1", stock: 0 }]);
    // The counter write matches nothing: reservedStock does not cover the excess.
    db.$runCommandRaw.mockResolvedValue({ n: 0, ok: 1, cursor: { firstBatch: [] } });

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("could not be released"),
      }),
    );
  });

  // The exact hold is still the ordinary case and must not be caught by the
  // refusal above.
  it("clears it when the session holds exactly what the order needs", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder());
    db.stock_reservations.findMany.mockResolvedValue([{ productId: "p1", quantity: 3 }]);
    db.products.findMany.mockResolvedValue([{ id: "p1", stock: 0 }]);

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(completeOrders).toHaveBeenCalledTimes(1);
  });

  // Two sizes of one shirt are two lines carrying one product id, so the lines
  // are totalled before they are compared with the hold.
  it("totals an order's lines per product before checking them", async () => {
    db.orders.findUnique.mockResolvedValue(
      stampedOrder({
        items: [
          { productId: "p1", quantity: 1 },
          { productId: "p1", quantity: 1 },
        ],
      }),
    );
    db.stock_reservations.findMany.mockResolvedValue([{ productId: "p1", quantity: 1 }]);
    db.products.findMany.mockResolvedValue([{ id: "p1", stock: 1 }]);

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(completeOrders).not.toHaveBeenCalled();
  });

  // If completion fails the clear must not stand: the claim and the clear are one
  // write, so the transaction rolled back and the order still carries its stamp.
  it("refuses, and says nothing changed, when completion runs out of stock", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder());
    const outOfStock = new OutOfStockError("out of stock");
    (outOfStock as any).productId = "p1";
    completeOrders.mockRejectedValue(outOfStock);

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("still on it") }),
    );
    expect(db.audit_logs.create).not.toHaveBeenCalled();
  });

  it("refuses when the claim matched nothing, instead of reporting a completion", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder());
    completeOrders.mockResolvedValue([]);

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("no longer waiting") }),
    );
    expect(db.audit_logs.create).not.toHaveBeenCalled();
  });

  it("closes the order as Cancelled when its record shows the whole total refunded", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder({ refundedMinor: 30000 }));
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(200);
    // The close and the clear are one write, claimed on the status the order was
    // read in: a row cannot leave the queue without stating its outcome. The marker is
    // claimed too, at the value this request read - absent on this fixture - because the
    // write raises it and a marker that moved in between has to make the claim miss.
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: {
        id: "order-1",
        status: "abandoned",
        needsReconciliationAt: { not: null },
        OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }],
      },
      data: expect.objectContaining({
        status: "Cancelled",
        needsReconciliationAt: null,
        reconciliationClearedBy: "admin-1",
        reconciliationClearedReason: "Seller restocked the two missing units",
        reconciliationClearedAt: expect.any(Date),
        // The shared formatter's spelling: amount first, code after.
        refundNote: expect.stringContaining("300.00 EGP"),
      }),
    });
    // Nothing was completed: the buyer has the money back.
    expect(completeOrders).not.toHaveBeenCalled();
    expect(db.audit_logs.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "order.reconciliation_closed_refunded",
        targetType: "order",
        targetId: "order-1",
        metadata: expect.objectContaining({
          status: "Cancelled",
          completed: false,
          refundedMinor: 30000,
          totalMinor: 30000,
        }),
      }),
    });
    expect(res.json.mock.calls[0][0].order).toEqual({ id: "order-1", status: "Cancelled" });
    // The seller's side of that refund, in the same transaction as the order's own write.
    const { syncSellerLedgerInTransaction } = require("../../apps/order-service/src/utils/seller-ledger-write");
    expect(syncSellerLedgerInTransaction).toHaveBeenCalledTimes(1);
    expect(syncSellerLedgerInTransaction).toHaveBeenCalledWith(
      "order-1",
      expect.anything(),
      { refundEventId: "reconciliation-refunded-in-full" },
    );
  });

  it("appends the refund's order event with the increment, not the figure the row now holds", async () => {
    // The clear moves the column from a provider reading and, before this cut, appended nothing, so
    // the row carried a settled figure with no event behind it. The assertion is against what the
    // writer actually recorded - the event's own fields - rather than against the fact that a call
    // happened.
    refundStateAtProvider.mockResolvedValue("succeeded");
    db.orders.findUnique.mockResolvedValue(
      stampedOrder({ refundedMinor: 20000, refundSettledMinor: 20000 }),
    );
    db.orders.updateMany.mockResolvedValue({ count: 1 });
    // The log already carries the earlier settlement, which is what gives the increment something to
    // be an increment of: 20000 recorded before, 30000 after, so the event says 10000.
    db.order_events.findMany.mockResolvedValue([
      { seq: 1, kind: "refund_settled", actorType: "system", at: new Date("2026-12-01T10:00:00Z"), data: { amountMinor: 20000, full: false } },
    ]);

    const { res } = await call();
    expect(res.status).toHaveBeenCalledWith(200);

    const recorded = db.order_events.create.mock.calls
      .map((c: any[]) => c[0].data)
      .filter((d: any) => d?.kind === "refund_settled");
    expect(recorded).toHaveLength(1);
    expect(recorded[0].data).toMatchObject({ amountMinor: 10000 });
    // The log's sum is the column's figure: the 20000 it already carried plus this write's 10000.
    // The clear's column write and the event that records the money ride one transaction: the
    // row's figure goes to 30000, the movement this clear made is 10000, and the `refund_settled`
    // append on the same handle carries that 10000 - the increment, which is this case's claim.
    expectColumnWriteRidesAnAppend(db, { figureMinor: 10_000 });
    const written = db.orders.updateMany.mock.calls[0][0].data.refundedMinor;
    expect(written).toBe(30000);
    expect(recorded[0].data.amountMinor + 20000).toBe(written);
  });

  it("closes it when the provider shows a refund the order does not know about", async () => {
    refundStateAtProvider.mockResolvedValue("succeeded");
    db.orders.findUnique.mockResolvedValue(stampedOrder());
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.orders.updateMany.mock.calls[0][0].data.status).toBe("Cancelled");
    expect(completeOrders).not.toHaveBeenCalled();
  });

  it("refuses a partial refund and leaves the stamp where it is", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder({ refundedMinor: 10000 }));

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].message).toMatch(/came back in part/);
    // A Cancelled status would say the buyer got the whole order back. They did
    // not, so the row stays where a person can see it.
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(completeOrders).not.toHaveBeenCalled();
    expect(db.audit_logs.create).not.toHaveBeenCalled();
  });

  it("refuses while the order's money is on its way back", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder({ refundStatus: "pending" }));

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].message).toMatch(/already in the refund path/);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("reports the row as moved on when the close claim matches nothing", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder({ refundedMinor: 30000 }));
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    // The claim pins the refund marker to the figure it read, so a miss can mean the
    // marker moved while the order is still stamped and still waiting. The sentence
    // names the terms and claims only that nothing was written.
    expect(res.json.mock.calls[0][0].message).toMatch(/moved while you were looking at it/);
    expect(res.json.mock.calls[0][0].message).toMatch(/Nothing was written/);
    expect(res.json.mock.calls[0][0].message).not.toMatch(/no longer waiting for reconciliation/);
    expect(db.audit_logs.create).not.toHaveBeenCalled();
  });

  // Row 1168. The provider's answer was "unknown", so "has any of this money gone back?"
  // was never settled. This used to complete the order - a refund on a rail with no refund
  // listing became a delivery the buyer paid for twice. It refuses instead, and nothing is
  // written: the stamp stays where a person can see the row.
  it("refuses when the provider's answer is unknown and the order records nothing", async () => {
    refundStateAtProvider.mockResolvedValue("unknown");
    db.orders.findUnique.mockResolvedValue(stampedOrder());
    completeOrders.mockResolvedValue([{ id: "order-1", status: "Paid" }]);

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    const message = res.json.mock.calls[0][0].message;
    expect(message).toMatch(/record shows no refund/);
    expect(message).toMatch(/could not be established/);
    expect(message).not.toMatch(/nothing came back/i);
    expect(message).toMatch(/still on it/);
    expect(completeOrders).not.toHaveBeenCalled();
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.audit_logs.create).not.toHaveBeenCalled();
  });

  it("refuses an order that carries no stamp", async () => {
    db.orders.findUnique.mockResolvedValue(
      stampedOrder({ needsReconciliationAt: null, reconciliationReason: null }),
    );

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(completeOrders).not.toHaveBeenCalled();
    expect(db.audit_logs.create).not.toHaveBeenCalled();
  });

  // An order with no lines passes every stock check and then completes with
  // nothing taken, which would make the response's "its stock was taken from what
  // is available now" false.
  it("refuses an order that has no lines at all", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder({ items: [] }));

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("no items recorded") }),
    );
    expect(completeOrders).not.toHaveBeenCalled();
    expect(db.audit_logs.create).not.toHaveBeenCalled();
  });

  // findUnique with an undefined id throws, so a row without a buyer would have
  // come back as a 500 rather than a refusal that keeps the stamp.
  it("refuses an order with no buyer recorded instead of throwing", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder({ userId: null }));

    const { res, next } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("no buyer recorded") }),
    );
    expect(next).not.toHaveBeenCalled();
    expect(completeOrders).not.toHaveBeenCalled();
  });

  it("requires a reason", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder());

    const { res } = await call({ reason: "ok" });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(completeOrders).not.toHaveBeenCalled();
  });

  it("refuses a caller who is not an admin", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder());

    const res = makeRes();
    await clearReconciliation(
      {
        params: { orderId: "507f1f77bcf86cd799439011" },
        body: { reason: "restocked it" },
        user: { id: "u1", role: "user" },
      } as any,
      res,
      jest.fn(),
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(completeOrders).not.toHaveBeenCalled();
  });
});

describe("the ids the provider's answer named", () => {
  // The reading is a union and `refundIds` lives only on the arms that name refunds. The read is
  // narrowed now that the require is typed, and this case is what distinguishes "the ids this
  // answer named" from "no ids": replacing the narrowing with `[]` left every suite green before it.
  beforeEach(() => {
    db.orders.findUnique.mockResolvedValue(stampedOrder());
    db.orders.updateMany.mockResolvedValue({ count: 1 });
    refundReadingAtProvider.mockResolvedValue({ state: "succeeded", refundIds: ["re_1", "re_2"] });
  });


  it("carries them onto the order's settled list", async () => {
    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(200);
    const write = db.orders.updateMany.mock.calls
      .map((c: any[]) => c[0])
      .find((w: any) => w?.data?.refundSettledIds !== undefined);
    expect(write?.data?.refundSettledIds).toEqual({ push: ["re_1", "re_2"] });
  });

});

describe("a malformed order id", () => {
  it("is refused with the guard's own 404 before the order is read", async () => {
    const res = makeRes();
    const next = jest.fn();
    await clearReconciliation(
      {
        params: { orderId: "nope" },
        body: { reason: "Seller restocked the two missing units" },
        user: { id: "admin-1", role: "admin" },
        requestId: "req-1",
      } as any,
      res,
      next,
    );

    expect(next).toHaveBeenCalledTimes(1);
    const error: any = next.mock.calls[0][0];
    expect(error.statusCode).toBe(404);
    expect(error.message).toMatch(/Invalid order ID format/);
    // The guard is above the read: a guard moved below it would still refuse and would still have
    // asked the store about an id that cannot exist.
    expect(db.orders.findUnique).not.toHaveBeenCalled();
    expect(completeOrders).not.toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });
});
