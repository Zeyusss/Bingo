// Two halves of the same webhook branch:
//  - a paid session can hold a pending order and an abandoned one at once, and
//    reading only the pending half stranded the rest;
//  - a success on a session the buyer has already replaced must not put the
//    old cart in Paid next to the new one.
import { transactionView } from "../helpers/interactive-transaction-fixture";

jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn(), hget: jest.fn(), hset: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => {
  // The version the order's row moves to: the row carries 1, so the write lands on 2, and a second
  // write in the same case lands on the next number. Keyed by the order the command names.
  const orderVersions = new Map<string, number>();
  const versionMove = (command: any) => {
    const orderId = command?.query?._id?.$oid ?? command?.query?._id ?? "order";
    const next = (orderVersions.get(String(orderId)) ?? 1) + 1;
    orderVersions.set(String(orderId), next);
    return { value: { stateVersion: next }, ok: 1 };
  };
  return {
  __esModule: true,
  // The map is exposed so a case can put the row back where it starts: the writer refuses a reply
  // that is not the number its own read computed, and this store outlives every case in the file.
  __orderVersions: orderVersions,
  default: {
    $runCommandRaw: jest.fn(async (command: any) => versionMove(command)),
    order_events: { findMany: jest.fn(async () => []), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    $transaction: jest.fn(),
    orders: { findMany: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    notifications: { create: jest.fn() },
    stock_reservations: { count: jest.fn(), findMany: jest.fn() },
  },
  };
});

const completeOrders = jest.fn();
const handlePaidOrderCannotComplete = jest.fn();
const tellBuyerAboutTheRefund = jest.fn();
class OutOfStockError extends Error {}
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  // The real logger has no `warn`: its levels are info, error, warning, success
  // and debug. The fake keeps the same surface, so a wrong method name fails here
  // instead of throwing in production.
  logger: { info: jest.fn(), warning: jest.fn(), success: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: (...a: any[]) => completeOrders(...a),
  handlePaidOrderCannotComplete: (...a: any[]) => handlePaidOrderCannotComplete(...a),
  tellBuyerAboutTheRefund: (...a: any[]) => tellBuyerAboutTheRefund(...a),
  OutOfStockError,
  CouponCapReachedError: class CouponCapReachedError extends Error {},
}));

const processRefund = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: (...a: any[]) => processRefund(...a),
  refundAlreadyIssued: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
// recordOrderEvent moves the projection and appends the event in one transaction.
(prisma as any).$transaction.mockImplementation(async (fn: any) => fn(transactionView(prisma)));
import redis from "@packages/libs/redis";
import { RECONCILIATION_QUEUE_KEY } from "../../apps/order-service/src/utils/reconciliation-queue";
import { stripe, logger } from "../../apps/order-service/src/controllers/order/shared";
import { createOrder } from "../../apps/order-service/src/controllers/order/orders";
import { providerCloseNeedsNoRefundRecord } from "../../apps/order-service/src/utils/provider-refund-owned-elsewhere";
import type { RefundWriterIdentity } from "../../apps/order-service/src/utils/order-refund-record";
const { resetRawCommandDoubles } = require("../helpers/raw-command");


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

const pending = { id: "o1", status: "pending_payment", total: 100, items: [] };
const abandoned = { id: "o2", status: "abandoned", total: 50, items: [] };

const run = async (amountReceived?: number) => {
  webhooks.constructEvent.mockReturnValue({
    id: "evt_1",
    type: "payment_intent.succeeded",
    data: {
      object: {
        id: "pi_1",
        ...(amountReceived === undefined ? {} : { amount_received: amountReceived }),
        metadata: { sessionId: "session-1", userId: "user-1" },
      },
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

const versionsOf = () => (require("@packages/libs/prisma") as any).__orderVersions as Map<string, number>;

beforeEach(() => {
  resetRawCommandDoubles();
  versionsOf().clear();
  jest.clearAllMocks();
  // Every state write claims one row and reads back the seq it landed on.
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  if (!db.orders.findUnique?.mockResolvedValue) {
    // The row follows its own writes, the way the server's does: the store above is the version
    // this order has reached, so a second write in one case reads the number the first landed on.
    db.orders.findUnique = jest.fn(async (args: any) => ({
      stateVersion: versionsOf().get(String(args?.where?.id ?? "order")) ?? 1,
    }));
  }
  // The real completeOrders answers with the orders it actually claimed, and the
  // webhook compares that answer against the orders it asked to complete to find
  // the ones whose claim was lost. The double has to answer the same way.
  completeOrders.mockImplementation(async (candidates: any[]) => candidates ?? []);
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue("OK");
  db.users.findUnique.mockResolvedValue({ id: "user-1", name: "Zeyad", email: "z@example.com" });
  db.users.findFirst.mockResolvedValue({ id: "admin-1" });
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  // The session is tracked (it has reservation rows) and, by default, nothing is
  // held: the orders in most of these cases carry no lines, so nothing is short.
  db.stock_reservations.count.mockResolvedValue(1);
  db.stock_reservations.findMany.mockResolvedValue([]);
  processRefund.mockResolvedValue({ refunded: true, message: "refunded" });
});

describe("a paid session that is half pending and half abandoned", () => {
  it("claims both halves in one completion", async () => {
    db.orders.findMany.mockResolvedValue([pending, abandoned]);

    await run();

    expect(completeOrders).toHaveBeenCalledTimes(1);
    const [candidates, , , statuses] = completeOrders.mock.calls[0];
    expect(candidates.map((o: any) => o.id)).toEqual(["o1", "o2"]);
    expect(statuses).toEqual(["pending_payment", "abandoned"]);
  });
});

describe("a paid order whose units are not held any more", () => {
  // Released stock does not imply an abandoned order. A session that could not
  // be stored leaves its orders pending_payment and releases their hold
  // (payment.ts:955-990), and abandonOrder releases before it flips the status
  // (order-lifecycle.job.ts:136-159). Completing either spends another buyer's
  // reservation, because completeOrders converts reservedStock when available
  // stock runs short.
  const threeUnits = { ...pending, id: "o3", items: [{ productId: "p1", quantity: 3 }] };

  it("does not complete a pending order whose stock was already released", async () => {
    db.orders.findMany.mockResolvedValue([threeUnits]);
    db.stock_reservations.findMany.mockResolvedValue([]);

    const { res } = await run();

    expect(completeOrders).not.toHaveBeenCalled();
    expect(processRefund).not.toHaveBeenCalled();
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "o3", status: "pending_payment" },
      data: expect.objectContaining({
        paymentIntentId: "pi_1",
        needsReconciliationAt: expect.any(Date),
        reconciliationReason: expect.stringContaining("stock"),
        // Row 1189: the kind is written in the same update as the sentence, so a reader
        // that asks which fact this stamp is does not have to match the words.
        reconciliationKind: "stranded_payment",
      }),
    });
    expect(db.notifications.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        title: expect.stringContaining("needs reconciliation"),
        message: expect.stringContaining("o3"),
      }),
    });
    // The invariant two other places now lean on: "stamped means the units are
    // already back". It holds here because the stamping path writes nothing but
    // the stamp - it leaves the status it read, and the only stock read is the
    // held-rows comparison above. This mock has no stock write on the client at
    // all, so a release from here would throw rather than pass quietly.
    expect(db.orders.updateMany).toHaveBeenCalledTimes(1);
    expect(db.orders.updateMany.mock.calls[0][0].data.status).toBeUndefined();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  // A row is not a quantity: commitReservation reports the product committed
  // whenever it converts its row, so a 1-unit row pays for a 3-unit line and the
  // other two units are never taken.
  it("does not complete an order for 3 units when only 1 is still held", async () => {
    db.orders.findMany.mockResolvedValue([threeUnits]);
    db.stock_reservations.findMany.mockResolvedValue([{ productId: "p1", quantity: 1 }]);

    await run();

    expect(completeOrders).not.toHaveBeenCalled();
    expect(db.notifications.create).toHaveBeenCalledTimes(1);
  });

  // Two sizes of one shirt are two lines carrying one product id, so a per-line
  // check compares each line against the same balance and passes an order that
  // is short overall: held 1 covers a 1+1 order and sells a unit nobody took.
  it("does not complete an order whose two lines of one product exceed the hold", async () => {
    const twoSizes = {
      ...pending,
      id: "o5",
      items: [
        { productId: "p1", quantity: 1 },
        { productId: "p1", quantity: 1 },
      ],
    };
    db.orders.findMany.mockResolvedValue([twoSizes]);
    db.stock_reservations.findMany.mockResolvedValue([{ productId: "p1", quantity: 1 }]);

    await run();

    expect(completeOrders).not.toHaveBeenCalled();
    expect(db.notifications.create).toHaveBeenCalledTimes(1);
  });

  // And the balance is spent by each order's per-product total, so what one
  // order's two lines take is gone before the next order is looked at: with 2
  // held, the 1+1 order uses them all and the next order of one strands.
  it("spends each order's units from the balance before the next order", async () => {
    const twoSizes = {
      ...pending,
      id: "o5",
      items: [
        { productId: "p1", quantity: 1 },
        { productId: "p1", quantity: 1 },
      ],
    };
    const oneMore = { ...pending, id: "o6", items: [{ productId: "p1", quantity: 1 }] };
    db.orders.findMany.mockResolvedValue([twoSizes, oneMore]);
    db.stock_reservations.findMany.mockResolvedValue([{ productId: "p1", quantity: 2 }]);

    await run();

    expect(completeOrders).toHaveBeenCalledTimes(1);
    const [candidates] = completeOrders.mock.calls[0];
    expect(candidates.map((o: any) => o.id)).toEqual(["o5"]);
    expect(db.notifications.create).toHaveBeenCalledTimes(1);
  });

  it("still completes a pending order beside it, and flags only the short one", async () => {
    const oneUnit = { ...pending, id: "o4", items: [{ productId: "p2", quantity: 1 }] };
    db.orders.findMany.mockResolvedValue([oneUnit, threeUnits]);
    db.stock_reservations.findMany.mockResolvedValue([{ productId: "p2", quantity: 1 }]);

    await run();

    expect(completeOrders).toHaveBeenCalledTimes(1);
    const [candidates] = completeOrders.mock.calls[0];
    expect(candidates.map((o: any) => o.id)).toEqual(["o4"]);
    expect(db.notifications.create).toHaveBeenCalledTimes(1);
  });

  // The other half of the guard: the normal path must not be blocked.
  it("completes an order whose units are all still held", async () => {
    db.orders.findMany.mockResolvedValue([threeUnits]);
    db.stock_reservations.findMany.mockResolvedValue([{ productId: "p1", quantity: 3 }]);

    await run();

    expect(completeOrders).toHaveBeenCalledTimes(1);
    const [candidates] = completeOrders.mock.calls[0];
    expect(candidates.map((o: any) => o.id)).toEqual(["o3"]);
    expect(db.orders.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ needsReconciliationAt: expect.any(Date) }),
      }),
    );
  });

  // The guard must read what it says it reads. A mock that answers the same
  // thing whatever the filter would pass with the wrong session, the wrong
  // state or no filter at all.
  it("asks for this session's held units, not just any row", async () => {
    db.orders.findMany.mockResolvedValue([threeUnits]);

    await run();

    expect(db.stock_reservations.findMany).toHaveBeenCalledWith({
      where: { sessionId: "session-1", state: "held" },
      select: { productId: true, quantity: true },
    });
    expect(db.stock_reservations.count).toHaveBeenCalledWith({
      where: { sessionId: "session-1" },
    });
  });

  // The flag must not be written before the completion attempt: the out-of-stock
  // branch cancels and refunds every session order in those statuses, so a stamp
  // written first would survive it and leave the order stamped
  // needs-reconciliation and cancelled-and-refunded at once.
  it("does not stamp a stranded order when the pending half runs out of stock", async () => {
    const oneUnit = { ...pending, id: "o4", items: [{ productId: "p2", quantity: 1 }] };
    db.orders.findMany.mockResolvedValue([oneUnit, threeUnits]);
    db.stock_reservations.findMany.mockResolvedValue([{ productId: "p2", quantity: 1 }]);
    const outOfStock = new OutOfStockError("out of stock");
    (outOfStock as any).productId = "p2";
    completeOrders.mockRejectedValue(outOfStock);

    await run();

    expect(handlePaidOrderCannotComplete).toHaveBeenCalledWith(
      expect.objectContaining({ productId: "p2", sessionId: "session-1" }),
    );
    expect(db.orders.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ needsReconciliationAt: expect.any(Date) }),
      }),
    );
    expect(db.notifications.create).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ title: expect.stringContaining("needs reconciliation") }),
      }),
    );
  });

  // A session from before the reservation table has no rows to compare against:
  // it completes the way it always did.
  // The stamp is claimed on the status it was read in, so an order that moved on
  // in between carries no stamp at all. It is still named in the admin
  // notification, so the miss is logged rather than left to be discovered.
  it("logs when the stamp's claim misses", async () => {
    db.orders.findMany.mockResolvedValue([threeUnits]);
    db.stock_reservations.findMany.mockResolvedValue([]);
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    await run();

    expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining("o3"));
    expect(db.notifications.create).toHaveBeenCalledTimes(1);
  });

  it("completes a session with no reservation rows at all", async () => {
    db.orders.findMany.mockResolvedValue([threeUnits]);
    db.stock_reservations.count.mockResolvedValue(0);

    await run();

    expect(completeOrders).toHaveBeenCalledTimes(1);
  });
});

describe("a success on a session the buyer already replaced", () => {
  beforeEach(() => {
    db.orders.findMany.mockResolvedValue([abandoned]);
    // The newer session holds a live order, so the old payment really is late.
    db.orders.findFirst.mockResolvedValue({ id: "order-new" });
    cache.get.mockImplementation(async (key: string) =>
      key.startsWith("payment-session-user:") ? "session-2" : null,
    );
  });

  it("completes nothing and refunds the whole payment", async () => {
    const { res } = await run();

    expect(completeOrders).not.toHaveBeenCalled();
    expect(processRefund).toHaveBeenCalledWith(
      expect.objectContaining({ paymentIntentId: "pi_1", total: 0 }),
    );
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("closes the old orders as cancelled and tells the buyer", async () => {
    await run();

    // The order targeting stays pinned by `id` and `status`; the refund guard the close now
    // carries is asserted as its own clause, so loosening this matcher would lose the guard
    // rather than pass quietly.
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: {
        id: "o2",
        status: "abandoned",
        AND: [
          // The guard the close carries, through the shared function rather than a copy of its
          // document: no record at all, or this run's own pending obligation on a row with no figure.
          providerCloseNeedsNoRefundRecord(expect.any(String) as unknown as RefundWriterIdentity),
          // The settled marker pinned to the figure this request read. This order carries none,
          // which is the absent-column arm - the arm a fresh row takes.
          { OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] },
        ],
      },
      data: expect.objectContaining({ status: "Cancelled", refundStatus: "refunded", paymentIntentId: "pi_1" }),
    });
    expect(tellBuyerAboutTheRefund).toHaveBeenCalled();
  });

  it("keeps a failed refund visible as pending", async () => {
    processRefund.mockRejectedValue(new Error("stripe down"));

    await run();

    expect(db.orders.updateMany.mock.calls[0][0].data.refundStatus).toBe("pending");
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_1", "needs-reconciliation", "EX", 86400);
  });

  it("still reopens the abandoned orders when no newer session exists", async () => {
    cache.get.mockResolvedValue(null);
    db.orders.findMany.mockResolvedValue([abandoned]);

    await run();

    expect(processRefund).not.toHaveBeenCalled();
    expect(completeOrders).toHaveBeenCalledTimes(1);
  });
});

// The ordinary capture arm of the same belt. The trap is the array: this arm splits the session
// before it writes anything, so a capture that exceeds the completed total is what a half-stranded
// session looks like rather than a disagreement. The second case below is exactly that shape.
describe("what the provider captured against what the session's orders total", () => {
  it("queues a person when the capture and the session's orders disagree", async () => {
    // pending 100 + abandoned 50 = 150.00 EGP, against a capture of 275.00.
    db.orders.findMany.mockResolvedValue([pending, abandoned]);

    await run(27500);

    expect(cache.hset).toHaveBeenCalledTimes(1);
    const [key, field, raw] = cache.hset.mock.calls[0];
    expect(key).toBe(RECONCILIATION_QUEUE_KEY);
    expect(field).toBe("evt_1");
    const record = JSON.parse(raw);
    expect(record.kind).toContain("ordinary capture");
    expect(record.reason).toBe("captured_amount_mismatch");
    expect(record.amountMinor).toBe(27500);
    expect(record.orderIds).toEqual(["o1", "o2"]);
  });

  it("stays quiet when the capture equals the whole session, even with one order stranded", async () => {
    // The trap, made falsifiable: o3 cannot complete because its stock is gone, so the completed
    // total is nothing and the capture equals the whole session. A sum over completableOrders would
    // fire here on an honest session; the sum over `orders` must not.
    const threeUnits = { ...pending, id: "o3", items: [{ productId: "p1", quantity: 3 }] };
    db.orders.findMany.mockResolvedValue([threeUnits]);
    db.stock_reservations.findMany.mockResolvedValue([]);

    await run(10000);

    expect(completeOrders).not.toHaveBeenCalled();
    expect(cache.hset).not.toHaveBeenCalled();
  });
});
