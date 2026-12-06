// Rows 206/215: the one action that clears a reconciliation stamp.
//
// A paid order whose units were already given back is stamped by the webhook
// (orders.ts flagPaidOrdersWithoutStock) and claimableOrderWhere then refuses to
// complete it, so before this nothing could clear the stamp and the order was
// unclaimable for good.
//
// The clear is not bookkeeping: it puts the order back in front of the
// completion path, which is what takes the units. So these drive the handler and
// assert both sides of that boundary - a clear refused while the units are still
// short, and a clear that goes through when they are there.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    products: { findMany: jest.fn() },
    stock_reservations: { findMany: jest.fn() },
    audit_logs: { create: jest.fn().mockResolvedValue({}) },
  },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import prisma from "@packages/libs/prisma";
import { clearReconciliation } from "../../apps/order-service/src/controllers/order/reconciliation";

const db = prisma as any;

const STAMP = new Date("2026-12-06T08:00:00.000Z");

const stampedOrder = (over: Record<string, any> = {}) => ({
  id: "order-1",
  status: "pending_payment",
  sessionId: "session-1",
  shopId: "shop-1",
  isDeleted: false,
  total: 300,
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
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.stock_reservations.findMany.mockResolvedValue([]);
  db.products.findMany.mockResolvedValue([{ id: "p1", stock: 3 }]);
});

describe("clearing a reconciliation stamp", () => {
  it("clears it when the session still holds the units", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder());
    db.stock_reservations.findMany.mockResolvedValue([{ productId: "p1", quantity: 3 }]);

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(200);
    // The lines are a relation, not columns on the order: a read without this
    // include hands the shortfall check an empty list and clears blind.
    expect(db.orders.findUnique).toHaveBeenCalledWith({
      where: { id: "507f1f77bcf86cd799439011" },
      include: { items: true },
    });
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      // Claimed on the stamp that was read, so a second clear writes nothing.
      where: { id: "order-1", needsReconciliationAt: STAMP },
      data: expect.objectContaining({
        needsReconciliationAt: null,
        reconciliationClearedBy: "admin-1",
        reconciliationClearedReason: "Seller restocked the two missing units",
        reconciliationClearedAt: expect.any(Date),
      }),
    });
    // Who cleared it and that it was a reconciliation clear are on the record.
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
    db.orders.findUnique.mockResolvedValue(stampedOrder());
    db.stock_reservations.findMany.mockResolvedValue([]);
    db.products.findMany.mockResolvedValue([{ id: "p1", stock: 3 }]);

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.orders.updateMany).toHaveBeenCalledTimes(1);
  });

  // The measured case from #522, pointed the other way: the completion path
  // takes the units, so clearing while they are gone is what completes an order
  // nobody can fulfil.
  it("refuses while the units are still gone, and writes nothing", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder());
    db.stock_reservations.findMany.mockResolvedValue([]);
    db.products.findMany.mockResolvedValue([{ id: "p1", stock: 0 }]);

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("still not there") }),
    );
    expect(db.orders.updateMany).not.toHaveBeenCalled();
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
    expect(db.orders.updateMany).not.toHaveBeenCalled();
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
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses an order that carries no stamp", async () => {
    db.orders.findUnique.mockResolvedValue(
      stampedOrder({ needsReconciliationAt: null, reconciliationReason: null }),
    );

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.audit_logs.create).not.toHaveBeenCalled();
  });

  it("requires a reason", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder());

    const { res } = await call({ reason: "ok" });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("reports a clear another admin made first instead of overwriting it", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder());
    db.stock_reservations.findMany.mockResolvedValue([{ productId: "p1", quantity: 3 }]);
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(db.audit_logs.create).not.toHaveBeenCalled();
  });

  it("refuses a caller who is not an admin", async () => {
    db.orders.findUnique.mockResolvedValue(stampedOrder());

    const res = makeRes();
    await clearReconciliation(
      { params: { orderId: "507f1f77bcf86cd799439011" }, body: { reason: "restocked it" }, user: { id: "u1", role: "user" } } as any,
      res,
      jest.fn(),
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });
});
