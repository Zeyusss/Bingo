// Seller delivery updates: COD turns Paid on delivery, cancelled orders stay
// cancelled, shop ownership enforced, lost races answer 409.
import { transactionView } from "../helpers/interactive-transaction-fixture";

jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
// A row carrying the version the write lands on. An empty `{ value: {} }` is a row with no
// version - the state the write exists to remove - and the writer now refuses it.
    $runCommandRaw: async () => ({ value: { stateVersion: 1 } }),
    order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    $transaction: jest.fn(),
    orders: { findFirst: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
    // The shipping guard now reads the order's disputes as well as its refund column, so a double
    // without this member throws and every case here reads 500. No dispute by default.
    chargeback_disputes: { findFirst: jest.fn(async () => null) },
    shops: { findUnique: jest.fn() },
    notifications: { create: jest.fn() },
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import prisma from "@packages/libs/prisma";
// recordOrderEvent moves the projection and appends the event in one transaction.
(prisma as any).$transaction.mockImplementation(async (fn: any) => fn(transactionView(prisma)));
import { updateDeliveryStatus } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const oid = "64b7f0f0f0f0f0f0f0f0f0f0";
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
const makeReq = (deliveryStatus = "Delivered") => ({
  params: { orderId: oid },
  body: { deliveryStatus },
  seller: { id: "seller-1" },
});
const codOrder = {
  id: oid,
  shopId: "shop-1",
  status: "Pending",
  paymentMethod: "Cash on Delivery",
  deliveryStatus: "Out for Delivery",
};

let next: jest.Mock;
beforeEach(() => {
  jest.clearAllMocks();
  // Every state write claims one row and reads back the seq it landed on.
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  if (!db.orders.findUnique?.mockResolvedValue) {
    db.orders.findUnique = jest.fn().mockResolvedValue({ stateVersion: 1 });
  }
  next = jest.fn();
  // No dispute unless a case says otherwise: `clearAllMocks` clears calls, not implementations, so a
  // case that installs a dispute row would otherwise leak into every case after it.
  db.chargeback_disputes.findFirst.mockResolvedValue(null);
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.orders.findFirst.mockResolvedValue(codOrder);
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.orders.findUnique.mockResolvedValue({ ...codOrder, deliveryStatus: "Delivered", status: "Paid" });
  db.notifications.create.mockResolvedValue({});
});

describe("updateDeliveryStatus", () => {
  it("stamps deliveredAt on Delivered without paying a cash on delivery order", async () => {
    const res = makeRes();
    await updateDeliveryStatus(makeReq() as any, res as any, next);
    const data = db.orders.updateMany.mock.calls[0][0].data;
    // Receipt is confirmed by the buyer (or auto-confirmed after 7 days); the
    // seller flipping Delivered must not release the money on its own.
    expect(data.deliveryStatus).toBe("Delivered");
    expect(data.deliveredAt).toBeDefined();
    expect(data.status).toBeUndefined();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(next).not.toHaveBeenCalled();
  });

  it("refuses to ship an unpaid card order", async () => {
    db.orders.findFirst.mockResolvedValue({ ...codOrder, status: "pending_payment", paymentMethod: "Credit Card", deliveryStatus: "Ordered" });
    const res = makeRes();
    await updateDeliveryStatus(makeReq("Packed") as any, res as any, next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/not been paid/) }));
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses to ship a paid card order whose payment was refunded", async () => {
    db.orders.findFirst.mockResolvedValue({ ...codOrder, status: "Paid", paymentMethod: "Credit Card", deliveryStatus: "Ordered", refundStatus: "refunded" });
    const res = makeRes();
    await updateDeliveryStatus(makeReq("Packed") as any, res as any, next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/refunded|not been paid/) }));
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses to ship while the order's dispute is undecided, with nothing on the refund column", async () => {
    // The window the row is about: the dispute decision has committed to `chargeback_disputes` and the
    // order's own write has not landed, so `refundStatus` is null - and a guard reading the column alone
    // lets the parcel go over money the bank is taking back.
    db.orders.findFirst.mockResolvedValue({ ...codOrder, status: "Paid", paymentMethod: "Credit Card", deliveryStatus: "Ordered", refundStatus: null });
    db.chargeback_disputes.findFirst.mockResolvedValue({ id: "dispute-1" });
    const res = makeRes();
    await updateDeliveryStatus(makeReq("Packed") as any, res as any, next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/under a payment dispute/) }));
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    // The predicate itself, not only the boolean: a won dispute is excluded by construction, so the
    // case that would pass on `{ not: "open" }` or on a bare orderId read reds here.
    expect(db.chargeback_disputes.findFirst.mock.calls[0][0].where).toEqual({ orderId: oid, state: { not: "won" } });
  });

  it("does not ask the dispute table when the refund column already refuses", async () => {
    // The ordinary step costs no extra query: the dispute read is the second fact, asked only when the
    // first one did not already answer.
    db.orders.findFirst.mockResolvedValue({ ...codOrder, status: "Paid", paymentMethod: "Credit Card", deliveryStatus: "Ordered", refundStatus: "refunded" });
    const res = makeRes();
    await updateDeliveryStatus(makeReq("Packed") as any, res as any, next);
    expect(next).toHaveBeenCalled();
    expect(db.chargeback_disputes.findFirst).not.toHaveBeenCalled();
  });

  it("lets a paid card order ship", async () => {
    db.orders.findFirst.mockResolvedValue({ ...codOrder, status: "Paid", paymentMethod: "Credit Card", deliveryStatus: "Ordered" });
    const res = makeRes();
    await updateDeliveryStatus(makeReq("Packed") as any, res as any, next);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(next).not.toHaveBeenCalled();
  });

  it("claims the write while the order is still in the state it read", async () => {
    db.orders.findFirst.mockResolvedValue({ ...codOrder, status: "Paid", paymentMethod: "Credit Card", deliveryStatus: "Ordered" });
    const res = makeRes();
    await updateDeliveryStatus(makeReq("Packed") as any, res as any, next);
    expect(res.status).toHaveBeenCalledWith(200);
    // The same status, the same delivery step and no refund: two sellers (or a
    // seller and the admin) writing at once used to let Delivered go backwards.
    expect(db.orders.updateMany.mock.calls[0][0].where).toEqual({
      id: oid,
      status: "Paid",
      AND: [
        { deliveryStatus: "Ordered" },
        { OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }] },
      ],
    });
  });

  it("refuses to ship a disputed cash on delivery order", async () => {
    db.orders.findFirst.mockResolvedValue({ ...codOrder, refundStatus: "disputed" });
    const res = makeRes();
    await updateDeliveryStatus(makeReq() as any, res as any, next);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(next.mock.calls[0][0].message).toContain("refunded or is under a payment dispute");
  });

  it("ships a cash order whose label is the legacy COD", async () => {
    // The guard compared the literal "Cash on Delivery", so a row that says
    // "COD" was treated as a card order and could never ship.
    db.orders.findFirst.mockResolvedValue({ ...codOrder, paymentMethod: "COD" });
    const res = makeRes();
    await updateDeliveryStatus(makeReq() as any, res as any, next);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("does not change the payment status of a card order", async () => {
    db.orders.findFirst.mockResolvedValue({ ...codOrder, status: "Paid", paymentMethod: "Credit Card" });
    const res = makeRes();
    await updateDeliveryStatus(makeReq() as any, res as any, next);
    const data = db.orders.updateMany.mock.calls[0][0].data;
    expect(data.deliveryStatus).toBe("Delivered");
    expect(data.status).toBeUndefined();
  });

  it("refuses to move a cancelled order", async () => {
    db.orders.findFirst.mockResolvedValue({ ...codOrder, status: "Cancelled" });
    const res = makeRes();
    await updateDeliveryStatus(makeReq() as any, res as any, next);
    expect(next).toHaveBeenCalled();
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a row whose columns are active when the log's head says Cancelled", async () => {
    // The cancellation the gate must not miss is the one the log recorded and the column did not
    // catch up to: the row still reads Paid/Out for Delivery, and a seller who shipped it would be
    // sending goods against an order the log says was cancelled. Drive: drop either log condition
    // from the gate and this case is the only one that reds - the column-only case above stays green.
    db.orders.findFirst.mockResolvedValue({ ...codOrder, status: "Paid", paymentMethod: "Credit Card" });
    db.order_events.findMany.mockResolvedValue([
      { orderId: oid, seq: 1, kind: "placed", actorType: "buyer", at: new Date("2026-12-01T10:00:00Z"), data: null },
      { orderId: oid, seq: 2, kind: "cancelled", actorType: "seller", at: new Date("2026-12-01T11:00:00Z"), data: null },
    ]);

    const res = makeRes();
    await updateDeliveryStatus(makeReq() as any, res as any, next);

    expect(next).toHaveBeenCalled();
    expect(String(next.mock.calls[0][0]?.message)).toBe("This order was cancelled.");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses when the log cancelled the order and a later event rewrote the status column", async () => {
    // The shape only the fold can answer: the log ended this order and then an event wrote the
    // status column again, so `status` reads Paid and the projected delivery column reads the
    // parcel's last step. Neither column says cancelled and `wasCancelled` does. Drive: drop
    // `headState?.wasCancelled` from the gate and this is the only case that reds.
    db.orders.findFirst.mockResolvedValue({ ...codOrder, status: "Paid", paymentMethod: "Credit Card" });
    db.order_events.findMany.mockResolvedValue([
      { orderId: oid, seq: 1, kind: "placed", actorType: "buyer", at: new Date("2026-12-01T10:00:00Z"), data: null },
      { orderId: oid, seq: 2, kind: "cancelled", actorType: "seller", at: new Date("2026-12-01T11:00:00Z"), data: null },
      { orderId: oid, seq: 3, kind: "receipt_confirmed", actorType: "system", at: new Date("2026-12-01T12:00:00Z"), data: null },
    ]);

    const res = makeRes();
    await updateDeliveryStatus(makeReq() as any, res as any, next);

    expect(next).toHaveBeenCalled();
    expect(String(next.mock.calls[0][0]?.message)).toBe("This order was cancelled.");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("lets the step through when the log's head is active, so the refusal above is the log speaking", async () => {
    // The control for the case above: same row, same columns, a log that never cancelled. Without
    // it the refusal could be coming from something else in the fixture and still pass.
    db.orders.findFirst.mockResolvedValue({ ...codOrder, status: "Paid", paymentMethod: "Credit Card" });
    db.order_events.findMany.mockResolvedValue([
      { orderId: oid, seq: 1, kind: "placed", actorType: "buyer", at: new Date("2026-12-01T10:00:00Z"), data: null },
    ]);

    const res = makeRes();
    await updateDeliveryStatus(makeReq() as any, res as any, next);

    expect(db.orders.updateMany).toHaveBeenCalled();
  });

  it("says which step it could not tell, rather than naming the fields it wanted", async () => {
    // The update arrived without the step. The seller picked it from a control on the order,
    // so the sentence sends them back there; "Missing order ID or delivery status." named the
    // route's own arguments instead.
    const res = makeRes();
    await updateDeliveryStatus(
      { params: { orderId: oid }, body: {}, seller: { id: "seller-1" } } as any,
      res as any,
      next,
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: "We could not tell which order or which step this was for, so nothing was changed. Open the order again and set the step." }),
    );
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("rejects an unknown delivery status", async () => {
    const res = makeRes();
    await updateDeliveryStatus(makeReq("Teleported") as any, res as any, next);
    expect(next).toHaveBeenCalled();
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("answers 403 for an order that belongs to another shop", async () => {
    db.orders.findFirst.mockResolvedValue(null);
    db.orders.findUnique.mockResolvedValue({ id: oid });
    const res = makeRes();
    await updateDeliveryStatus(makeReq() as any, res as any, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("answers 409 when the order changed underneath it", async () => {
    db.orders.updateMany.mockResolvedValue({ count: 0 });
    const res = makeRes();
    await updateDeliveryStatus(makeReq() as any, res as any, next);
    expect(res.status).toHaveBeenCalledWith(409);
  });
});

// The admin order screen calls the same controller through an admin-only route.
// Before that route existed every admin got "Access Denied ! You are not a
// seller." and the status control did nothing.
describe("updateDeliveryStatus as an admin", () => {
  const adminReq = (deliveryStatus = "Delivered") => ({
    params: { orderId: oid },
    body: { deliveryStatus },
    role: "admin",
    admin: { id: "admin-1" },
  });

  it("moves any shop's order without looking up a seller shop", async () => {
    db.orders.findUnique
      .mockResolvedValueOnce(codOrder)
      .mockResolvedValueOnce({ ...codOrder, deliveryStatus: "Delivered" });
    const res = makeRes();
    await updateDeliveryStatus(adminReq() as any, res as any, next);
    // The seller's own shop lookup is keyed on the seller; the admin path must not
    // make it. The one shop read left is the seller ledger's release window for the
    // order's shop, which the delivered step triggers by crediting the earning.
    expect(db.shops.findUnique).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: { sellerId: expect.anything() } }),
    );
    expect(db.orders.findFirst).not.toHaveBeenCalled();
    expect(db.orders.updateMany).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("still refuses a cancelled order", async () => {
    db.orders.findUnique.mockResolvedValueOnce({
      ...codOrder,
      status: "Cancelled",
      deliveryStatus: "Cancelled",
    });
    const res = makeRes();
    await updateDeliveryStatus(adminReq() as any, res as any, next);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });

  it("still refuses to move a delivered order backwards", async () => {
    db.orders.findUnique.mockResolvedValueOnce({
      ...codOrder,
      deliveryStatus: "Delivered",
    });
    const res = makeRes();
    await updateDeliveryStatus(adminReq("Packed") as any, res as any, next);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });

  it("answers 404 for an order that does not exist", async () => {
    db.orders.findUnique.mockResolvedValueOnce(null);
    const res = makeRes();
    await updateDeliveryStatus(adminReq() as any, res as any, next);
    expect(next).toHaveBeenCalled();
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });
});

// A jump is not a transition. Ordered straight to Delivered in one call records
// no shipment and no handover, and on a card order the money is already with the
// seller by then: Delivered is what ends the buyer's window to dispute it.
describe("updateDeliveryStatus one step at a time", () => {
  it("refuses to jump an order straight to Delivered", async () => {
    db.orders.findFirst.mockResolvedValue({ ...codOrder, deliveryStatus: "Ordered" });
    const res = makeRes();
    await updateDeliveryStatus(makeReq("Delivered") as any, res as any, next);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(next.mock.calls[0][0].message).toContain("one step at a time");
    expect(next.mock.calls[0][0].message).toContain("the next step is Packed");
  });

  it("refuses to skip a step in the middle", async () => {
    db.orders.findFirst.mockResolvedValue({ ...codOrder, deliveryStatus: "Packed" });
    const res = makeRes();
    await updateDeliveryStatus(makeReq("Out for Delivery") as any, res as any, next);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(next.mock.calls[0][0].message).toContain("the next step is Shipped");
  });

  it("moves the order to the step that follows", async () => {
    db.orders.findFirst.mockResolvedValue({ ...codOrder, deliveryStatus: "Shipped" });
    const res = makeRes();
    await updateDeliveryStatus(makeReq("Out for Delivery") as any, res as any, next);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(next).not.toHaveBeenCalled();
  });
});

// deliveryStatus is a free string in the schema. A value off the ladder must not
// strand the order, and the message must not talk about an order being undefined.
describe("updateDeliveryStatus with a delivery status off the ladder", () => {
  it("offers the first step to an order whose status is not one it knows", async () => {
    db.orders.findFirst.mockResolvedValue({ ...codOrder, deliveryStatus: "Returned" });
    const res = makeRes();
    await updateDeliveryStatus(makeReq("Ordered") as any, res as any, next);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("names the value it read when it refuses a step past the first", async () => {
    db.orders.findFirst.mockResolvedValue({ ...codOrder, deliveryStatus: "Returned" });
    const res = makeRes();
    await updateDeliveryStatus(makeReq("Packed") as any, res as any, next);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    const message = next.mock.calls[0][0].message;
    expect(message).toContain("Returned");
    expect(message).not.toContain("undefined");
  });
});

// Shipping is where the promise is made. Nothing wrote estimatedDeliveryAt
// before this, so the buyer's order page had no date to show and a not-received
// case counted from the moment the buyer asked instead of from the date the
// parcel was due.
describe("updateDeliveryStatus when an order ships", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const packedPaid = {
    ...codOrder,
    status: "Paid",
    paymentMethod: "Credit Card",
    deliveryStatus: "Packed",
  };
  // Ten days out, derived from the clock: a literal date here starts failing as
  // a past date the day it arrives.
  const namedDay = new Date(Date.now() + 10 * DAY).toISOString().slice(0, 10);
  const namedLabel = new Date(`${namedDay}T12:00:00.000Z`).toLocaleDateString("en-GB", {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
    year: "numeric",
  });

  const ship = (extra: Record<string, any> = {}) => ({
    params: { orderId: oid },
    body: { deliveryStatus: "Shipped", ...extra },
    seller: { id: "seller-1" },
  });

  it("refuses to ship without the date the buyer should expect the parcel", async () => {
    // It used to promise seven days on the seller's behalf and show that date to the buyer as
    // "Estimated delivery", which the column's contract forbids: a platform constant must never read
    // as the seller's promise. That date also dated the seller's release, so the platform promised on
    // the seller's behalf and then moved the buyer's money on a promise nobody made. There is no
    // fallback now - the seller names the date.
    db.orders.findFirst.mockResolvedValue(packedPaid);
    const res = makeRes();

    await updateDeliveryStatus(ship() as any, res as any, next);

    expect(db.orders.updateMany).not.toHaveBeenCalled();
    const refused = next.mock.calls[0][0];
    expect(refused.message).toMatch(/date the buyer should expect the parcel/);
  });

  it("freezes the declared date and the shipment in the same claim as the estimate", async () => {
    db.orders.findFirst.mockResolvedValue(packedPaid);
    const res = makeRes();
    const named = new Date(Date.now() + 5 * DAY).toISOString().slice(0, 10);

    await updateDeliveryStatus(ship({ estimatedDeliveryAt: named }) as any, res as any, next);

    expect(res.status).toHaveBeenCalledWith(200);
    const data = db.orders.updateMany.mock.calls[0][0].data;
    // The estimate is what the buyer reads and later steps may rewrite. The declaration is frozen
    // here because the release clock counts from it, and the shipment starts its fourteen-day cap.
    expect(new Date(data.deliveryDeclaredAt).toISOString()).toBe(data.estimatedDeliveryAt.toISOString());
    expect(data.shippedAt).toBeInstanceOf(Date);
    expect(data.estimatedDeliverySource).toBe("seller");
  });

  it("keeps the date the seller named and records that it was theirs", async () => {
    db.orders.findFirst.mockResolvedValue(packedPaid);
    const res = makeRes();

    await updateDeliveryStatus(ship({ estimatedDeliveryAt: namedDay }) as any, res as any, next);

    expect(res.status).toHaveBeenCalledWith(200);
    const data = db.orders.updateMany.mock.calls[0][0].data;
    // Stored at midday UTC: one calendar date, whatever zone reads it.
    expect(new Date(data.estimatedDeliveryAt).toISOString()).toBe(`${namedDay}T12:00:00.000Z`);
    expect(data.estimatedDeliverySource).toBe("seller");
  });

  it("records a date an admin supplied as an override, not as the seller's promise", async () => {
    // The admin screen moves any shop's order. Its date is not the seller's, and
    // the column's vocabulary has a word for it - the branch used to write
    // "seller" for every supplied date, so admin_override was never written.
    db.orders.findUnique.mockResolvedValue(packedPaid);
    const res = makeRes();

    await updateDeliveryStatus(
      { params: { orderId: oid }, body: { deliveryStatus: "Shipped", estimatedDeliveryAt: namedDay }, role: "admin", user: { id: "admin-1" } } as any,
      res as any,
      next,
    );

    expect(res.status).toHaveBeenCalledWith(200);
    const data = db.orders.updateMany.mock.calls[0][0].data;
    expect(data.estimatedDeliverySource).toBe("admin_override");
    expect(new Date(data.estimatedDeliveryAt).toISOString()).toBe(`${namedDay}T12:00:00.000Z`);
  });

  it("cuts a timestamp to its calendar date before storing it", async () => {
    // The seller screen's date input cannot send a time, but the route reads the
    // field from the body, so an API caller can. Stored intact it would be one
    // instant that reads as the next day east of UTC.
    db.orders.findFirst.mockResolvedValue(packedPaid);
    const res = makeRes();

    await updateDeliveryStatus(
      ship({ estimatedDeliveryAt: `${namedDay}T23:30:00.000Z` }) as any,
      res as any,
      next,
    );

    expect(res.status).toHaveBeenCalledWith(200);
    const data = db.orders.updateMany.mock.calls[0][0].data;
    expect(new Date(data.estimatedDeliveryAt).toISOString()).toBe(`${namedDay}T12:00:00.000Z`);
  });

  it("tells the buyer the date in the shipment notice", async () => {
    db.orders.findFirst.mockResolvedValue(packedPaid);
    const res = makeRes();

    await updateDeliveryStatus(ship({ estimatedDeliveryAt: namedDay }) as any, res as any, next);

    const notice = db.notifications.create.mock.calls[0][0].data;
    expect(notice.message).toContain(`Estimated delivery: ${namedLabel}`);
  });

  it("refuses a date that has already passed", async () => {
    db.orders.findFirst.mockResolvedValue(packedPaid);
    const res = makeRes();

    await updateDeliveryStatus(ship({ estimatedDeliveryAt: "2020-01-01" }) as any, res as any, next);

    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/already passed/) }),
    );
  });

  it("writes no promise on a step that is not the shipment", async () => {
    db.orders.findFirst.mockResolvedValue({ ...packedPaid, deliveryStatus: "Ordered" });
    const res = makeRes();

    await updateDeliveryStatus(ship({ deliveryStatus: "Packed" }) as any, res as any, next);

    expect(res.status).toHaveBeenCalledWith(200);
    const data = db.orders.updateMany.mock.calls[0][0].data;
    expect(data.estimatedDeliveryAt).toBeUndefined();
    expect(data.estimatedDeliverySource).toBeUndefined();
  });

  // A seller's date is also the day a not-received case unlocks, so an unbounded
  // date is a lock on the buyer's case rather than a promise about the parcel.
  it("refuses a date beyond the sixty day ceiling", async () => {
    db.orders.findFirst.mockResolvedValue(packedPaid);
    const res = makeRes();
    const far = new Date(Date.now() + 400 * DAY).toISOString().slice(0, 10);

    await updateDeliveryStatus(ship({ estimatedDeliveryAt: far }) as any, res as any, next);

    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/60 days/) }),
    );
  });

  it("refuses a date the money clock will not wait on, even inside the case ceiling", async () => {
    // Thirty days is inside the sixty the not-received window allows and outside the fourteen the
    // release clock is capped at. Refused on the screen that sets it, so a seller cannot save a
    // promise the clock would silently shorten.
    db.orders.findFirst.mockResolvedValue(packedPaid);
    const res = makeRes();
    const tooLate = new Date(Date.now() + 30 * DAY).toISOString().slice(0, 10);

    await updateDeliveryStatus(ship({ estimatedDeliveryAt: tooLate }) as any, res as any, next);

    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(next.mock.calls[0][0].message).toMatch(/14 days/);
  });

  it("accepts a date inside the release cap", async () => {
    db.orders.findFirst.mockResolvedValue(packedPaid);
    const res = makeRes();
    const inside = new Date(Date.now() + 10 * DAY).toISOString().slice(0, 10);

    await updateDeliveryStatus(ship({ estimatedDeliveryAt: inside }) as any, res as any, next);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.orders.updateMany.mock.calls[0][0].data.estimatedDeliverySource).toBe("seller");
  });

  // Picking today is a promise for today at any hour. Comparing instants refused
  // it after midday in a positive-offset zone, for a date the seller had not got
  // wrong.
  it("accepts today, whatever the hour", async () => {
    db.orders.findFirst.mockResolvedValue(packedPaid);
    const res = makeRes();
    const today = new Date().toISOString().slice(0, 10);

    await updateDeliveryStatus(ship({ estimatedDeliveryAt: today }) as any, res as any, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });
});

// The gate reads the log's head, not the columns (row: a card order whose status column is behind
// its log refuses every delivery step, so the heal never runs for the rows it was built for).
//
// The screen a person is looking at prints the fold. A gate that reads the column answers a
// different question from the screen, and when the two disagree the person is lied to and cannot
// tell which is wrong. These two cases are the shapes the drive found: a card row whose column still
// says pending_payment while its log says the payment settled, and the same row one step later.
describe("the delivery gate reads the log's head", () => {
  const settledLog = [
    { seq: 1, kind: "order_placed", actorType: "buyer", at: new Date("2026-12-01T10:00:00Z"), data: {} },
    { seq: 2, kind: "payment_settled", actorType: "provider", at: new Date("2026-12-01T10:01:00Z"), data: {} },
  ];

  it("ships a card order whose column is behind its log", async () => {
    db.orders.findFirst.mockResolvedValue({
      ...codOrder,
      status: "pending_payment",
      paymentMethod: "Credit Card",
      deliveryStatus: "Ordered",
    });
    db.order_events.findMany.mockResolvedValue(settledLog);

    const res = makeRes();
    await updateDeliveryStatus(makeReq("Packed") as any, res as any, next);

    // The log says the payment settled, so the gate must not answer the column's older word.
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.orders.updateMany).toHaveBeenCalled();
  });

  it("takes the step the log's head names, not the column's", async () => {
    // The other half of the same wrong input: the column is behind, so it would accept a step the
    // log has already passed. The column says Ordered, which would take Packed; the head says
    // Shipped, so Packed is backwards and the answer is a refusal.
    db.orders.findFirst.mockResolvedValue({
      ...codOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      deliveryStatus: "Ordered",
    });
    db.order_events.findMany.mockResolvedValue([
      ...settledLog,
      { seq: 3, kind: "packed", actorType: "seller", at: new Date("2026-12-01T11:00:00Z"), data: {} },
      { seq: 4, kind: "shipped", actorType: "seller", at: new Date("2026-12-02T11:00:00Z"), data: {} },
    ]);

    const res = makeRes();
    await updateDeliveryStatus(makeReq("Packed") as any, res as any, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/back to Packed/) }));
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });
});
