// The cancelled-after-payment stamp, from both ends.
//
// The first three cases pin the clause: the where has two filters on optional columns, and both
// were bare once - a plain `null` matches only an explicit null on this schema, and a negation does
// not match an absent field at all - so a row that refunded nothing was dropped by three-valued
// logic and never stamped. They drive the builder against rows, because the defect is which rows
// the write reaches and a case that pins the object would pass on a where that matched nothing.
//
// The last three drive `createOrder`'s cancelled-after-payment arm from the door, because every
// fixture that arrived with the stamp already on the row left the writer unpinned: a regression
// that stopped writing it kept the reader's cases green while the buyer read "nothing to claim for"
// over their own money. The door-driven case asserts against the builder's output rather than
// re-spelling the clause, so the two halves cannot drift into two spellings of one predicate.

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(), updateMany: jest.fn(), findUnique: jest.fn() },
    products: { updateMany: jest.fn() },
    stock_reservations: {
      count: jest.fn().mockResolvedValue(0),
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    notifications: { create: jest.fn() },
  },
}));
jest.mock("@packages/libs/notify/admins", () => ({ adminRecipient: () => "admin-1" }));

const recordReconciliation = jest.fn();
jest.mock("../../apps/order-service/src/utils/reconciliation-queue", () => ({
  recordReconciliation: (...args: any[]) => recordReconciliation(...args),
  refundIsUnsettled: jest.fn(() => false),
  refundSettlementOf: jest.fn(() => null),
}));

class OutOfStockError extends Error {}
class CouponCapReachedError extends Error {
  constructor(public couponCode = "", public orderId = "", public reason = "cap") {
    super("coupon cap reached");
  }
}
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), success: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  tellBuyerAboutTheRefund: jest.fn(),
  OutOfStockError,
  CouponCapReachedError,
}));
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: jest.fn(),
  refundAlreadyIssued: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import { stripe } from "../../apps/order-service/src/controllers/order/shared";
import { createOrder } from "../../apps/order-service/src/controllers/order/orders";
import { CANCELLED_AFTER_PAYMENT_REASON } from "@packages/utils/reconciliation-reason";
import { prismaDouble } from "../helpers/prisma-double";
import { cancelledAfterPaymentStampWhere } from "../../apps/order-service/src/utils/cancelled-after-payment";
import { guardSharedDouble } from "../helpers/shared-double-guard";

const db = prisma as any;
const cache = redis as any;
const webhooks = (stripe as any).webhooks;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

const run = async () => {
  webhooks.constructEvent.mockReturnValue({
    id: "evt_1",
    type: "payment_intent.succeeded",
    data: {
      object: { id: "pi_1", amount_received: 5000, metadata: { sessionId: "session-1", userId: "user-1" } },
    },
  });
  const res = makeRes();
  const next = jest.fn();
  await createOrder(
    { headers: { "stripe-signature": "sig" }, rawBody: Buffer.from("{}") } as any,
    res,
    next,
  );
  return { res, next };
};
beforeEach(() => {
  jest.clearAllMocks();
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue("OK");
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  // Every door case arms this read with a once-queue or a standing answer and nothing put it back,
  // so the case after it started on the previous case's session reads. The guard named it on the
  // first case that followed one that armed it; the reset is what makes the set honest.
  db.orders.findMany.mockReset();
  db.orders.findMany.mockResolvedValue([]);
});

// The mocked client is one object created once at module load and never re-created per case, so its
// members outlive a case and can leak. db.orders.updateMany and db.orders.findMany are not watched:
// the beforeEach above puts both back every case, and a member put back every case cannot leak.
guardSharedDouble("cancelled-after-payment-stamp client", prisma as any, [
  "orders.findUnique",
  "products.updateMany",
  "stock_reservations.count",
  "stock_reservations.findUnique",
  "stock_reservations.findFirst",
  "stock_reservations.findMany",
  "stock_reservations.create",
  "stock_reservations.updateMany",
  "users.findUnique",
  "users.findFirst",
  "notifications.create",
]);


const SCHEMA = { orders: ["id", "status", "refundStatus", "refundedMinor"] };

const row = (id: string, over: Record<string, any> = {}) => ({
  id,
  status: "Cancelled",
  ...over,
});

const stamped = async (rows: any[]) => {
  const db = prismaDouble(SCHEMA as any, { orders: rows } as any);
  const result = await db.client.orders.updateMany({
    where: cancelledAfterPaymentStampWhere(rows.map((one) => one.id)),
    data: { needsReconciliationAt: new Date("2026-12-21T10:00:00.000Z"), reconciliationKind: "cancelled_after_payment" },
  });
  return { count: result.count, ids: db.rows.orders.filter((one: any) => one.needsReconciliationAt).map((one: any) => one.id) };
};

describe("the cancelled-after-payment stamp", () => {
  it("reaches the row whose refundedMinor was never set, which is the row that refunded nothing", async () => {
    const out = await stamped([row("absent")]);

    expect(out.count).toBe(1);
    expect(out.ids).toEqual(["absent"]);
  });

  it("reaches a row that says zero and a row that never carried the column, and not the one that refunded", async () => {
    const out = await stamped([
      row("absent"),
      row("zero", { refundedMinor: 0 }),
      row("refunded", { refundedMinor: 5_000 }),
    ]);

    expect(out.count).toBe(2);
    expect(out.ids.sort()).toEqual(["absent", "zero"]);
  });

  it("leaves a row that already carries a refund status alone, whatever the figure says", async () => {
    // The status clause is the other half: a row whose refund is on the record is a refund that
    // happened, so stamping it as money-with-us would send a person after money that is back.
    const out = await stamped([
      row("pending", { refundStatus: "pending" }),
      row("refunded", { refundStatus: "refunded" }),
    ]);

    expect(out.count).toBe(0);
    expect(out.ids).toEqual([]);
  });

it("stamps a cancelled order the money landed on, pairing a null refund status with an absent one", async () => {
  // The row the arm has to catch: cancelled, no refund recorded, and the payment that reached it
  // carrying money. The fixture is built from the door's own read, not from a row that already
  // carries the stamp - that is the whole point of the case.
  // Two reads, in this order: the pending/abandoned half of the session (empty - the cron has
  // already closed it), then every order on the session, which is where the cancelled row is.
  db.orders.findMany
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([
      { id: "o-cancelled", status: "Cancelled", paymentIntentId: "pi_1", refundStatus: null, refundedMinor: 0 },
    ]);

  const { res } = await run();

  expect(res.status).toHaveBeenCalledWith(200);
  const stamp = db.orders.updateMany.mock.calls.at(-1)?.[0];
  expect(stamp).toBeTruthy();
  expect(stamp.where.id).toEqual({ in: ["o-cancelled"] });
  expect(stamp.where.status).toBe("Cancelled");
  // Asserted against the builder's own output, not against a re-spelling of the clause: the clause
  // itself is the three cases above this one, and two spellings of one predicate is how this file
  // came to conflict with the cut that extracted it. What this case pins is that the door passes the
  // ids it just read into that builder.
  expect(stamp.where).toEqual(cancelledAfterPaymentStampWhere(["o-cancelled"]));
  expect(stamp.data.reconciliationKind).toBe("cancelled_after_payment");
  expect(stamp.data.reconciliationReason).toBe(CANCELLED_AFTER_PAYMENT_REASON);
  expect(stamp.data.needsReconciliationAt).toBeInstanceOf(Date);
});

it("queues a paid session with no order rows under its own kind", async () => {
  // The other arm: the payment landed and no order row exists at all, which no sweep here can find.
  db.orders.findMany.mockResolvedValue([]);

  const { res } = await run();

  expect(res.status).toHaveBeenCalledWith(500);
  expect(recordReconciliation).toHaveBeenCalledWith(
    expect.objectContaining({
      intentId: "pi_1",
      sessionId: "session-1",
      kind: "paid intent whose checkout session has no order rows",
    }),
  );
  // Nothing to stamp, so no stamp: the arm that writes one must not run over an empty set.
  expect(db.orders.updateMany).not.toHaveBeenCalled();
});

it("names the same order on the queue record as it stamps", async () => {
  // The stamp and the queue record have to name one order, or a person reads a record about money
  // on a row the stamp never touched.
  db.orders.findMany
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([
      { id: "o-cancelled", status: "Cancelled", paymentIntentId: "pi_1", refundStatus: null, refundedMinor: 0 },
    ]);

  await run();

  expect(recordReconciliation).toHaveBeenCalledWith(
    expect.objectContaining({ intentId: "pi_1", orderIds: ["o-cancelled"] }),
  );
});

});
