// The control the close's refusal asks for: bring the queued refund down to what the bank took.
//
// A row whose queued refund is larger than the bank's figure cannot be closed, because recording the
// loss cancels the whole refund and leaves the remainder owed with nothing on the order saying so.
// Recording a loss also kills the refund's payer, so the refund has to come down BEFORE the loss -
// this route is that step, and it stops there. These cases pin the write, the pin it is guarded by,
// and what the buyer is told.
jest.mock("@packages/libs/prisma", () => {
  const db: any = {
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    notifications: { create: jest.fn().mockResolvedValue({}) },
  };
  return { __esModule: true, default: db };
});
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error {},
}));
jest.mock("@packages/libs/audit/audit-log", () => ({
  writeAuditLog: jest.fn().mockResolvedValue(undefined),
}));

import prisma from "@packages/libs/prisma";
import { writeAuditLog } from "@packages/libs/audit/audit-log";
import { DISPUTE_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";
import { reduceRefundToBankFigure } from "../../apps/order-service/src/controllers/order/reconciliation";
import { chargebackRefundReducedBuyerCopy } from "../../apps/order-service/src/utils/chargeback-buyer-copy";

const db = prisma as any;
const ORDER_ID = "507f1f77bcf86cd799439011";
const STAMP = new Date("2026-12-06T08:00:00.000Z");

const row = (over: Record<string, any> = {}) => ({
  id: ORDER_ID,
  status: "Paid",
  shopId: "shop-1",
  userId: "buyer-1",
  isDeleted: false,
  total: 487,
  orderNumber: "ORD-1042",
  paymentIntentId: "pi_1",
  paymentMethod: "Credit Card",
  refundStatus: "pending",
  refundedMinor: 0,
  refundOwedMinor: 40000,
  refundOwedSource: "cap",
  needsReconciliationAt: STAMP,
  reconciliationReason: DISPUTE_RECONCILIATION_REASON,
  chargebackDisputeId: "dp_1",
  chargebackLostAt: null,
  ...over,
});

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};
const statusOf = (res: any) => res.status.mock.calls.at(-1)?.[0];
const bodyOf = (res: any) => res.json.mock.calls.at(-1)?.[0];

const call = async (
  body: Record<string, any> = { reason: "Stripe shows the dispute lost for 300.00", amountMinor: 30000 },
  order: any = row(),
) => {
  db.orders.findUnique.mockResolvedValue(order);
  const res = makeRes();
  const next = jest.fn();
  await reduceRefundToBankFigure(
    { params: { orderId: ORDER_ID }, body, user: { id: "admin-1", role: "admin" }, requestId: "req-1" } as any,
    res,
    next,
  );
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.notifications.create.mockResolvedValue({});
});

it("brings the queued refund down to the bank's figure, priced on the state the person read", async () => {
  const { res } = await call();

  expect(statusOf(res)).toBe(200);
  const write = db.orders.updateMany.mock.calls.at(-1)[0];
  // The figure, where it came from, the status and the dispute are all in the pin: a second decision
  // that re-prices this refund matches nothing even when it leaves the status alone.
  // Every nullable term in both spellings, because a Mongo row that never carried a column is absent
  // rather than null - a bare `{ column: null }` matches nothing on the rows this control is for, and
  // the press would answer "the refund moved" over a row that did not move.
  expect(write.where).toEqual({
    id: ORDER_ID,
    AND: [
      { refundOwedMinor: 40000 },
      { refundStatus: "pending" },
      { refundOwedSource: "cap" },
      { chargebackDisputeId: "dp_1" },
      { OR: [{ chargebackLostAt: null }, { chargebackLostAt: { isSet: false } }] },
    ],
  });
  expect(write.data.refundOwedMinor).toBe(30000);
  // The write records where the new figure came from, because a figure that cannot say that is the
  // shape this column exists to stop.
  expect(write.data.refundOwedSource).toBe("person");
  // And nothing else about the row moves: no loss, no status, no refunded amount.
  expect(Object.keys(write.data).sort()).toEqual(["refundNote", "refundOwedMinor", "refundOwedSource"]);
  expect(write.data.refundNote).toContain("300.00");
  expect(write.data.refundNote).toContain("400.00");
});

it("tells the buyer, with the order named and no figure in the sentence", async () => {
  const { res } = await call();
  expect(statusOf(res)).toBe(200);

  const toBuyer = db.notifications.create.mock.calls.filter(
    (c: any[]) => c[0]?.data?.receiverId === "buyer-1",
  );
  expect(toBuyer).toHaveLength(1);
  const notice = toBuyer[0][0].data;
  expect(notice.title).toBe(chargebackRefundReducedBuyerCopy("ORD-1042").title);
  expect(notice.message).toBe(chargebackRefundReducedBuyerCopy("ORD-1042").message);
  // The number is an identifier; the amount is not in the sentence at all, because a figure in a
  // notice is read as a promise and this one is moving.
  expect(notice.message).toContain("order ORD-1042");
  expect(notice.message).not.toContain("300.00");
  expect(notice.message).not.toContain("400.00");
  // And it says where the figure lives, because a change the buyer cannot see the result of is not
  // a sentence they can act on.
  expect(notice.message).toContain("refund line");
  expect(notice.redirect_link).toBe(`/order/${ORDER_ID}`);
});

it("answers the reload sentence and writes nothing when the refund moved in between", async () => {
  db.orders.updateMany.mockResolvedValue({ count: 0 });
  const { res } = await call();

  expect(statusOf(res)).toBe(409);
  expect(String(bodyOf(res).message)).toContain("moved while you were deciding");
  expect(db.notifications.create).not.toHaveBeenCalled();
  expect(writeAuditLog).not.toHaveBeenCalled();
});

it("refuses a row with nothing to bring down, and sends the person to the close instead", async () => {
  const { res } = await call(undefined, row({ refundOwedMinor: 30000 }));

  expect(statusOf(res)).toBe(409);
  expect(String(bodyOf(res).message)).toContain("nothing here to bring down");
  expect(String(bodyOf(res).message)).toContain("Record the loss");
  expect(db.orders.updateMany).not.toHaveBeenCalled();
  expect(db.notifications.create).not.toHaveBeenCalled();
});

it("answers 200 when the buyer's notice cannot be written, because the write already landed", async () => {
  db.notifications.create.mockRejectedValueOnce(new Error("notifications are down"));
  const { res } = await call();

  expect(statusOf(res)).toBe(200);
  expect(db.orders.updateMany.mock.calls.at(-1)[0].data.refundOwedMinor).toBe(30000);
});

it("refuses a refund a case holds, with the predicate the panel offers the control on", async () => {
  // One predicate, two surfaces: the panel does not offer the control on this arm, and the route
  // refuses it here. On a `manual_pending` row the case prices its hand refund from its own decision
  // amount and the order-level settle route refuses the row, so reducing this order's cap would move
  // what the close releases and leave the decision amount recorded as refunded money that never went
  // back - two columns disagreeing about the same money, which is worse than no payer.
  const { res } = await call(undefined, row({ refundStatus: "manual_pending" }));

  expect(statusOf(res)).toBe(409);
  const message = String(bodyOf(res).message);
  expect(message).toContain("not one this action can bring down");
  expect(message).toContain("reopening the case");
  expect(db.orders.updateMany).not.toHaveBeenCalled();
  expect(db.notifications.create).not.toHaveBeenCalled();
});

it("reduces exactly the two statuses the sweep pays, and refuses the other three", async () => {
  const { refundReducibleByOperator } = require("@packages/utils/reconciliation-chargeback");
  for (const status of ["pending", "manual", " PENDING "]) {
    expect(refundReducibleByOperator({ refundStatus: status })).toBe(true);
  }
  for (const status of ["manual_pending", "unverified", "disputed", null, ""]) {
    expect(refundReducibleByOperator({ refundStatus: status })).toBe(false);
  }
});

it("refuses a row that is not waiting on a lost chargeback", async () => {
  const { res } = await call(undefined, row({ needsReconciliationAt: null }));

  expect(statusOf(res)).toBe(409);
  expect(String(bodyOf(res).message)).toContain("not waiting on a lost chargeback");
  expect(db.orders.updateMany).not.toHaveBeenCalled();
});
