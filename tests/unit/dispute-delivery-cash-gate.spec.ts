// The delivery-problem gate asks the same question the page does (row 2561).
//
// The buyer's page offers "report a delivery problem" on a cash order, and the server refused it
// with `order.paymentMethod !== "Cash on Delivery"`. The column stores whatever the checkout wrote,
// so a row stored as "COD" or "cash on delivery" was offered the control and then told it could not
// be reported - the one route a buyer has to stop the auto-confirm, closed on a spelling.
//
// The gate is the subject, not the predicate: the predicate was never the broken part, so these
// cases drive the route and read the row it left behind.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn(), eval: jest.fn() },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), warning: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import prisma from "@packages/libs/prisma";
import { disputeDelivery } from "../../apps/order-service/src/controllers/order/orders";
import { prismaDouble } from "../helpers/prisma-double";
import {
  DELIVERY_DISPUTE_OPEN_STATUSES,
  DELIVERY_DISPUTE_UNSET_COLUMNS,
  canReportDeliveryProblem,
} from "@packages/utils/delivery-dispute";
import { unset } from "@packages/libs/mongo/unset";

const SCHEMA = {
  orders: [
    "id", "userId", "shopId", "status", "paymentMethod", "deliveryStatus", "deliveryConfirmedAt",
    "deliveryDisputedAt", "deliveryDisputeNote", "stateVersion", "lastEventAt", "stateProjection",
    "isDeleted", "deletedAt", "createdAt", "updatedAt", "total", "sessionId", "paymentIntentId",
    "refundStatus", "refundedMinor", "refundSettledMinor", "shop", "orderNumber",
  ],
  shops: ["id", "sellerId"],
  // The delivery gate reads the order's log head now, so the double has to be able to answer the
  // log: an empty log is the ordinary answer for a row nothing has been recorded against, and a
  // double without the model throws instead of answering.
  order_events: ["id", "orderId", "seq", "kind", "actorType", "actorId", "at", "data", "idempotencyKey", "createdAt", "position"],
  notifications: ["id", "title", "message", "creatorId", "receiverId", "redirect_link"],
  users: ["id", "name", "email", "role"],
};

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

let double: ReturnType<typeof prismaDouble>;
const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const delivered = (over: Record<string, any> = {}) => ({
  id: ORDER_ID,
  userId: "buyer-1",
  shopId: "shop-1",
  status: "Pending",
  paymentMethod: "Cash on Delivery",
  deliveryStatus: "Delivered",
  isDeleted: false,
  stateVersion: 0,
  shop: { sellerId: "seller-1" },
  ...over,
});

const report = async (row: Record<string, any>) => {
  double.setRows("orders", [row]);
  const res = makeRes();
  const next = jest.fn();
  await disputeDelivery(
    { params: { orderId: ORDER_ID }, user: { id: "buyer-1" }, body: { note: "the box was empty" } } as any,
    res,
    next,
  );
  return { res, next };
};

const storedOrder = () => double.rows.orders[0] as any;

beforeEach(() => {
  double = prismaDouble(SCHEMA, { orders: [], notifications: [], users: [], order_events: [] });
  for (const key of Object.keys(db)) delete db[key];
  Object.assign(db, double.client);
  jest.clearAllMocks();
});

describe("the delivery-problem gate accepts a delivered order that is pending or paid, whatever it was paid with", () => {
  it("accepts a row stored as COD", async () => {
    // The row this cut exists for: the page offers the control, the column says COD.
    const { res, next } = await report(delivered({ paymentMethod: "COD" }));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(storedOrder().deliveryDisputedAt).toBeInstanceOf(Date);
    expect(storedOrder().deliveryDisputeNote).toBe("the box was empty");
  });

  it("accepts a row stored as cash-on-delivery", async () => {
    const { res, next } = await report(delivered({ paymentMethod: "Cash-on-Delivery" }));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(storedOrder().deliveryDisputedAt).toBeInstanceOf(Date);
  });

  it("still accepts the spelling the compare used to require", async () => {
    const { res, next } = await report(delivered({ paymentMethod: "Cash on Delivery" }));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });
});

describe("the gate still refuses what it is for", () => {
  it("accepts a card order, because the buyer's route does not depend on how they paid", async () => {
    // This case used to assert the refusal. The report and the refund are different questions:
    // this one is "may the buyer stop the auto-confirm", and the answer does not depend on the
    // method. What the method decides is which arm sends the money back, and that is the
    // resolution's, asserted in resolve-dispute.spec.ts.
    const { res, next } = await report(delivered({ paymentMethod: "Credit Card" }));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(storedOrder().deliveryDisputedAt).toBeInstanceOf(Date);
    expect(storedOrder().deliveryDisputeNote).toBe("the box was empty");
  });

  it("refuses a row that has not been delivered, whatever it was paid with", async () => {
    const { next } = await report(delivered({ paymentMethod: "COD", deliveryStatus: "Shipped" }));

    expect(next).toHaveBeenCalledTimes(1);
    expect(String(next.mock.calls[0][0]?.message)).toMatch(/has not been delivered/i);
  });

  it("accepts a card order the provider has already settled", async () => {
    // A card order completes into `Paid` (`shared.ts:1020`), never into `Pending`: the case that
    // accepted a card order while the fixture said `Pending` was accepting a status a card order
    // never has. This is the row a card buyer actually has.
    const { res, next } = await report(delivered({ paymentMethod: "Credit Card", status: "Paid" }));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(storedOrder().deliveryDisputedAt).toBeInstanceOf(Date);
    expect(storedOrder().deliveryDisputeNote).toBe("the box was empty");
  });

  it("accepts a cash order whose collection was already recorded", async () => {
    // The other arm of the same gate: a cash order the receipt sweep has already marked paid is
    // still a delivered order the buyer can report, and the resolution sends it to a person.
    const { res, next } = await report(delivered({ paymentMethod: "Cash on Delivery", status: "Paid" }));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(storedOrder().deliveryDisputedAt).toBeInstanceOf(Date);
  });

  it("refuses a delivered order that has been cancelled, whatever it was paid with", async () => {
    // The status the gate still refuses, and the sentence is asserted rather than only the refusal:
    // the route has four refusals and three of them are other facts.
    const { res, next } = await report(delivered({ paymentMethod: "Credit Card", status: "Cancelled" }));

    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    expect(String(next.mock.calls[0][0]?.message)).toBe("This order cannot be reported as a delivery problem.");
    expect(storedOrder().deliveryDisputedAt).toBeUndefined();
  });

  it("tells the seller the order is on hold, and promises no auto-confirm on a card order", async () => {
    // The hold sentence is the one the seller reads, and on a card order there is no auto-confirm to
    // promise: a branch in copy goes back to one sentence in a later refactor unless a case holds it.
    const { next } = await report(delivered({ paymentMethod: "Credit Card", status: "Paid" }));

    expect(next).not.toHaveBeenCalled();
    const bodies = (double.rows.notifications ?? []).map((row: any) => String(row.message));
    expect(bodies.length).toBeGreaterThan(0);
    expect(bodies.every((body: string) => !/auto-confirm/i.test(body))).toBe(true);
    expect(bodies.some((body: string) => /on hold while the dispute is open/.test(body))).toBe(true);
  });

  it("keeps the cash sentence, which promises the auto-confirm the cash path has", async () => {
    const { next } = await report(delivered({ paymentMethod: "Cash on Delivery" }));

    expect(next).not.toHaveBeenCalled();
    const bodies = (double.rows.notifications ?? []).map((row: any) => String(row.message));
    expect(bodies.some((body: string) => /will not be auto-confirmed while the dispute is open/.test(body))).toBe(true);
  });

  it("asks the same question in the gate and in the claim, off one list", async () => {
    // The module exists so the gate and the claim cannot disagree, and a predicate that spells its
    // own statuses beside the list defeats it silently: the claim reads the list, the gate reads the
    // literal, and a status added to one of them changes half the route with every case green. So the
    // predicate's answer is compared to the list's membership for statuses the list does not hold,
    // and then the route is driven: what the door does is what the list says.
    for (const status of ["Pending", "Paid", "Cancelled", "Shipped", "Refunded", "Processing"]) {
      expect(canReportDeliveryProblem({ status })).toBe(DELIVERY_DISPUTE_OPEN_STATUSES.includes(status));
    }
    // The list is the two statuses a delivered order can be reported in. A third one here is a
    // decision about who may report, and it has to be made in the open rather than added quietly.
    expect([...DELIVERY_DISPUTE_OPEN_STATUSES].sort()).toEqual(["Paid", "Pending"]);

    // The refund half is one list too, and the resolution's claim reads it: a report on a row whose
    // money is already dealt with opens a dispute that no arm can close.
    expect(DELIVERY_DISPUTE_UNSET_COLUMNS).toEqual(["refundStatus"]);
    expect(canReportDeliveryProblem({ status: "Paid", refundStatus: "refunded" })).toBe(false);

    for (const row of [
      { status: "Pending" },
      { status: "Paid" },
      { status: "Cancelled" },
      { status: "Paid", refundStatus: "refunded" },
    ]) {
      double.setRows("orders", [delivered(row)]);
      const { next } = await report(delivered(row));
      const accepted = Boolean(storedOrder()?.deliveryDisputedAt) && next.mock.calls.length === 0;
      expect({ row, accepted }).toEqual({ row, accepted: canReportDeliveryProblem(row) });
    }

    // And the claim writes the same columns the gate reads. A gate that refuses a refunded row while
    // the claim would take it is a dispute opened on a row no arm can close, which is the shape this
    // half exists to prevent - so the claim's own where is read, not assumed.
    double.setRows("orders", [delivered({ status: "Paid", paymentMethod: "Credit Card" })]);
    await report(delivered({ status: "Paid", paymentMethod: "Credit Card" }));
    const claim = double.calls
      .filter((call) => call.model === "orders" && call.op === "updateMany")
      .pop();
    const and = claim?.args?.where?.AND ?? [];
    for (const column of DELIVERY_DISPUTE_UNSET_COLUMNS) {
      expect(and).toContainEqual(unset(column));
    }
  });

  it("refuses a row whose refund is already recorded, which no dispute on it could be closed", async () => {
    // The commonest refunded row there is: a card order the provider has settled and refunded. It is
    // `Paid`, so widening the gate to `Paid` made it reachable, and the resolution's claim requires
    // `refundStatus` absent on both arms - a dispute opened here would answer 409 on every arm and
    // leave the buyer's banner up with no way to close it.
    const { next } = await report(delivered({ status: "Paid", paymentMethod: "Credit Card", refundStatus: "refunded" }));

    expect(next).toHaveBeenCalledTimes(1);
    expect(String(next.mock.calls[0][0]?.message)).toBe(
      "This order cannot be reported as a delivery problem."
    );
    // Nothing was written: the refusal is before the claim, not a claim that matched nothing.
    expect(storedOrder()?.deliveryDisputedAt ?? null).toBeNull();
  });

  it("refuses a second report on the same order", async () => {
    const { next } = await report(delivered({ paymentMethod: "COD", deliveryDisputedAt: new Date() }));

    expect(next).toHaveBeenCalledTimes(1);
    expect(String(next.mock.calls[0][0]?.message)).toMatch(/already reported/i);
  });
});
