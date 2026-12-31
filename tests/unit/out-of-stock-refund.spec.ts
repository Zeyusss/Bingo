import { caseRowsAggregateRaw } from "./helpers/order-case-rows-double";
// The webhook reaches the out-of-stock refund from two places: a session still
// pending payment, and one the lifecycle cron had already abandoned but Stripe
// charged anyway. Looking only for pending_payment in the abandoned case found
// nothing to close, so no refundStatus was written and the buyer never heard.
import { asTransactionHandle, transactionView } from "../helpers/interactive-transaction-fixture";

jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/prisma", () => {
  // The drain runs inside prisma.$transaction, so the double needs one. By default
  // it just runs the callback against the same mocks: most tests here are about
  // which statements the guard issues. The rollback test below swaps in an
  // implementation that keeps state and restores it on a throw.
  const client: any = {
    // One event, because the row is at version 1 - its creation. The writer's fallback
    // folds this when a row's snapshot is unreadable.
    order_events: {
      findMany: jest.fn(async () => [{ seq: 1, kind: "order_placed", actorType: "buyer", at: new Date(0), data: null }]),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    orders: {
      findMany: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      // The writer reads the row before the claim, to fold its state snapshot.
      // The row follows its own writes: the writer refuses a reply that is not the number its own
      // read computed, and this store outlives every case in the file.
      findUnique: jest.fn(async (args: any) => ({
        stateVersion: orderVersions.get(String(args?.where?.id ?? "order")) ?? 1,
        stateProjection: null,
      })),
    },
    products: { findUnique: jest.fn(), updateMany: jest.fn() },
    stock_reservations: {
      count: jest.fn().mockResolvedValue(0),
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    // The held branch records what it owes so the record outlives Stripe's
    // retries; a run that refunds never reaches it.
    refund_obligations: {
      upsert: jest.fn().mockResolvedValue({ id: "ob1" }),
      findUnique: jest.fn().mockResolvedValue(null),
      // The guard drains a held row that no decision is left to drain, so the
      // double has to answer the claim and the stamp.
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    order_cases: { aggregateRaw: caseRowsAggregateRaw([]), findMany: jest.fn().mockResolvedValue([]) },
    notifications: { create: jest.fn() },
    // The give-back on the tracked path is one raw pipeline write on the product,
    // not a Prisma update: it has to treat an absent counter as zero and clear it
    // in the same document write that puts the units back.
    $runCommandRaw: jest.fn(),
  };
  client.$transaction = jest.fn(async (fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(client)));
  return { __esModule: true, default: client };
});
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
const processRefund = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: (...a: any[]) => processRefund(...a),
}));

import prisma from "@packages/libs/prisma";
// recordOrderEvent moves the projection and appends the event in one transaction.
(prisma as any).$transaction.mockImplementation(async (fn: any) => fn(transactionView(prisma)));
import { sendEmail } from "@packages/mail";
import { handlePaidOrderCannotComplete } from "../../apps/order-service/src/controllers/order/shared";
import { providerCloseNeedsNoRefundRecord } from "../../apps/order-service/src/utils/provider-refund-owned-elsewhere";
import type { RefundWriterIdentity } from "../../apps/order-service/src/utils/order-refund-record";
const { resetRawCommandDoubles } = require("../helpers/raw-command");


// The version the order's row moves to, kept per order: the row carries 1, so the write lands on
// 2, and a second write in the same case lands on the next number. Keyed by the order the command
// names, so two orders in one case do not share a number.
const orderVersions = new Map<string, number>();
const versionMove = (command: any) => {
  const orderId = command?.query?._id?.$oid ?? command?.query?._id ?? "order";
  const next = (orderVersions.get(String(orderId)) ?? 1) + 1;
  orderVersions.set(String(orderId), next);
  return { value: { stateVersion: next }, ok: 1 };
};

const db = prisma as any;
const mail = sendEmail as any;

beforeEach(() => {
  resetRawCommandDoubles();
  orderVersions.clear();
  jest.clearAllMocks();
  // Every state write claims one row and reads back the seq it landed on.
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  if (!db.orders.findUnique?.mockResolvedValue) {
    db.orders.findUnique = jest.fn(async (args: any) => ({
      stateVersion: orderVersions.get(String(args?.where?.id ?? "order")) ?? 1,
    }));
  }
  db.orders.findMany.mockResolvedValue([
    { id: "o1", total: 120, status: "pending_payment", items: [{ productId: "p1", quantity: 2 }] },
    { id: "o2", total: 80, status: "pending_payment", items: [{ productId: "p2", quantity: 1 }] },
  ]);
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.products.findUnique.mockResolvedValue({ title: "Blue kettle" });
  db.products.updateMany.mockResolvedValue({ count: 1 });
  // An update reports how many documents its filter matched; the absence check is
  // a find that returns the product only when its counter is absent.
  db.$runCommandRaw.mockImplementation(async (command: any) =>
    command.findAndModify
      // The order's version move: the row it moved, as the server answers it.
      ? versionMove(command)
      : command.update
        ? { n: 1, nModified: 1, ok: 1 }
        : { cursor: { firstBatch: [] } },
  );
  db.users.findUnique.mockResolvedValue({ name: "Zeyad", email: "z@example.com" });
  // No obligation unless a test writes one: an obligation is what makes a
  // redelivery ack instead of refunding.
  db.refund_obligations.findUnique.mockResolvedValue(null);
  // clearAllMocks keeps implementations, so the doubles a test replaced are put
  // back here: the transaction runs the callback against the root client by
  // default, and the obligation writes answer the claim and the stamp.
  db.refund_obligations.updateMany.mockReset().mockResolvedValue({ count: 1 });
  db.orders.updateMany.mockReset().mockResolvedValue({ count: 1 });
  db.$transaction.mockReset().mockImplementation(async (fn: any) => fn(transactionView(db)));
  processRefund.mockResolvedValue({ refunded: true, message: "refunded" });
});

const details = {
  productId: "p1",
  sessionId: "session-1",
  paymentReference: "pi_1",
  userId: "user-1",
};

describe("handlePaidOrderCannotComplete", () => {
  it("closes abandoned orders, not just pending ones", async () => {
    db.orders.findMany.mockResolvedValue([
      { id: "o1", total: 120, status: "abandoned", items: [{ productId: "p1", quantity: 2 }] },
      { id: "o2", total: 80, status: "abandoned", items: [{ productId: "p2", quantity: 1 }] },
    ]);
    await handlePaidOrderCannotComplete({ ...details, statuses: ["abandoned"] });

    expect(db.orders.findMany).toHaveBeenCalledWith({
      where: { sessionId: "session-1", status: { in: ["abandoned"] } },
      select: {
        id: true,
        total: true,
        status: true,
        paymentMethod: true,
        fundsFrozenAt: true,
        openCaseId: true,
        refundStatus: true,
        refundedMinor: true,
        // The marker the settled write increments from.
        refundSettledMinor: true,
        refundOwedMinor: true,
        items: { select: { productId: true, quantity: true } },
      },
    });
    // Each order is claimed on its own status, so only the run that closes an
    // order releases its stock.
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      // The settled marker is pinned to the figure this read took, so the increment below cannot
      // land on a marker another writer moved. This row carries no marker, which is the
      // absent-column arm - the arm a fresh row takes.
      where: {
        id: "o1",
        status: "abandoned",
        AND: [
          // The guard the close carries, through the shared function rather than a copy of its
          // document: no record at all, or this run's own pending obligation on a row with no figure.
          providerCloseNeedsNoRefundRecord(expect.any(String) as unknown as RefundWriterIdentity),
          { OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] },
        ],
      },
      data: {
        status: "Cancelled",
        refundStatus: "refunded",
        refundedMinor: 120_00,
        // Settled: the reservation and its note do not outlive the refund.
        refundOwedMinor: null, refundSettledBaseMinor: 0,
        refundNote: null,
        paymentIntentId: "pi_1",
        // The provider answered for this order's money, so the marker lands at the
        // order's total with the status. Nothing had settled on the row before.
        refundSettledMinor: 120_00,
        refundSettledAt: expect.any(Date),
        stateProjection: expect.anything(),
        lastEventAt: expect.any(Date),     },
    });
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: {
        id: "o2",
        status: "abandoned",
        // The same pin. This row carries no marker either, so it takes the absent-column arm too;
        // the 8,000 is the figure the write records, not the one it read.
        AND: [
          // The guard the close carries, through the shared function rather than a copy of its
          // document: no record at all, or this run's own pending obligation on a row with no figure.
          providerCloseNeedsNoRefundRecord(expect.any(String) as unknown as RefundWriterIdentity),
          { OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] },
        ],
      },
      data: {
        status: "Cancelled",
        refundStatus: "refunded",
        refundedMinor: 80_00,
        // Settled: the reservation and its note do not outlive the refund.
        refundOwedMinor: null, refundSettledBaseMinor: 0,
        refundNote: null,
        paymentIntentId: "pi_1",
        refundSettledMinor: 80_00,
        refundSettledAt: expect.any(Date),
        stateProjection: expect.anything(),
        lastEventAt: expect.any(Date),     },
    });
  });

  it("asks for the whole intent, and names the promise key the session-shaped id used to build", async () => {
    // The shape this call depends on, pinned at runtime because the typing only makes it a compile
    // error to get it wrong. This arm refunds the entire session in one send, so it passes the order
    // with `total: 0` and NO options - processRefund reads a zero or unknown total as the whole
    // intent ("A zero/unknown total means the call is for the whole intent (the out-of-stock path
    // closes the entire session on purpose)"). A figure moved onto the order object here would be
    // read as nothing at all and the send would still be for the whole intent, which is the shape
    // that made the cancel path refund 300.00 for a 50.00 partial refund (#1956).
    db.orders.findMany.mockResolvedValue([
      { id: "o1", total: 120, status: "pending_payment", items: [{ productId: "p1", quantity: 1 }] },
    ]);
    await handlePaidOrderCannotComplete(details);

    expect(processRefund).toHaveBeenCalledTimes(1);
    const args = processRefund.mock.calls[0];
    // Two arguments, and the second carries the promise's key and nothing else: the options are
    // where an amount would go, and this arm has none to give.
    expect(args).toHaveLength(2);
    expect(args[0]).toMatchObject({ total: 0, paymentIntentId: "pi_1", id: "o1" });
    expect(Object.keys(args[0])).not.toContain("amountMinor");
    expect(Object.keys(args[1])).toEqual(["idempotencyKey"]);
    expect(args[1].idempotencyKey).toBe("pending-request:out-of-stock-session-1:pi_1:whole-intent:0");
  });

  it("refunds nothing and closes nothing while a case holds the money", async () => {
    // The refund covers the whole session in one provider call, so one held order
    // stops the run: paying here would sit outside the case's refund key and the
    // case's decision would pay the buyer a second time.
    db.orders.findMany.mockResolvedValue([
      { id: "o1", total: 120, status: "pending_payment", paymentMethod: "Credit Card", fundsFrozenAt: new Date(), openCaseId: "case-1" },
    ]);
    db.users.findFirst.mockResolvedValue({ id: "admin-1" });

    await handlePaidOrderCannotComplete(details);

    expect(processRefund).not.toHaveBeenCalled();
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    // The obligation is the only thing this branch writes, keyed on the session
    // so a redelivery rewrites the same row instead of a second one.
    expect(db.refund_obligations.upsert).toHaveBeenCalledWith({
      where: { sessionId: "session-1" },
      create: {
        sessionId: "session-1",
        orderIds: ["o1"],
        paymentReference: "pi_1",
        refundKey: expect.any(String),
        amountMinor: 12_000,
        reason: expect.any(String),
      },
      update: {},
    });
    expect(db.notifications.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        title: "An out-of-stock refund is held by a case",
        message: expect.stringContaining("o1"),
        receiverId: "admin-1",
      }),
    });
    // The buyer is told nothing here: no refund happened, and a "refunded" notice
    // would be a lie the case's decision has not made true yet.
    expect(mail).not.toHaveBeenCalled();
  });

  // Row 4341. The obligation row is reachable on any card session - a single-shop
  // session whose captured payment cannot complete while a case holds the money is
  // an ordinary checkout - but the drain's WORK is the session's other orders, so a
  // session with one order has nothing for it to close. Nobody held that answer:
  // the row was written here and the drain was never run on it, so "the drain does
  // nothing" and "the drain never ran" looked the same.
  it("answers nothing_owed on a single-order session whose only order its case decided, and leaves the order alone", async () => {
    const { drainRefundObligationBySession } = require("../../apps/order-service/src/utils/refund-obligations");
    // The writer's own shape: one order, held by a case, so the obligation is written.
    db.orders.findMany.mockResolvedValue([
      { id: "o1", total: 120, status: "pending_payment", paymentMethod: "Credit Card", fundsFrozenAt: new Date(), openCaseId: "case-1" },
    ]);
    db.users.findFirst.mockResolvedValue({ id: "admin-1" });
    await handlePaidOrderCannotComplete(details);
    expect(db.refund_obligations.upsert).toHaveBeenCalledTimes(1);

    // Now the case decides, and its decision drains the row it left behind. The
    // decided order is excluded, so the session has nothing else to close.
    db.orders.findMany.mockReset();
    db.orders.findMany
      .mockResolvedValueOnce([])   // the drain's candidates
      .mockResolvedValueOnce([]);  // and what is still held
    db.orders.updateMany.mockClear();
    db.refund_obligations.findUnique.mockResolvedValue({ id: "ob1", status: "held" });
    db.refund_obligations.updateMany.mockResolvedValue({ count: 1 });

    const drained = await drainRefundObligationBySession(db, {
      sessionId: "session-1",
      caseId: "case-1",
      excludeOrderId: "o1",
    });

    // The answer, not an absence: `nothing_owed` is what the drain says when the
    // session had nothing left for it to close.
    expect(drained.outcome).toBe("nothing_owed");
    // And the order is untouched by the drain: no close, no queued refund.
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.refund_obligations.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "drained", drainOutcome: "nothing_owed" }) }),
    );
  });

  it("acks a redelivery on a drained obligation without draining anything again", async () => {
    // The drain closed this session's orders into refundStatus "pending" and the
    // settle job pays them one by one. The redelivery finds nothing open to close
    // and would refund the whole intent on top, under a key that matches no order.
    db.orders.findMany.mockResolvedValue([
      { id: "o1", total: 120, status: "Cancelled", refundStatus: "pending" },
      { id: "o3", total: 80, status: "Cancelled", refundStatus: "refunded" },
    ]);
    db.refund_obligations.findUnique.mockResolvedValue({ id: "ob1", status: "drained" });

    const result = await handlePaidOrderCannotComplete(details);

    expect(result).toBe("refunded");
    expect(processRefund).not.toHaveBeenCalled();
    // A drained row is the settled answer: nothing is drained a second time.
    expect(db.refund_obligations.updateMany).not.toHaveBeenCalled();
  });

  it("drains a held obligation that no decision is left to drain, then acks", async () => {
    // The race: the decision committed and cleared its mark before this delivery
    // wrote the row, so the row is held and no decision will ever drain it. The
    // redelivery is the last thing that will look at the session.
    db.orders.findMany
      // The guard's own read: the decided order is closed, the other is still open.
      .mockResolvedValueOnce([
        { id: "o1", total: 120, status: "Cancelled", refundStatus: "refunded" },
        { id: "o2", total: 80, status: "pending_payment" },
      ])
      // The drain's candidates, then what it finds still held: nothing.
      .mockResolvedValueOnce([{ id: "o2" }])
      .mockResolvedValueOnce([]);
    db.refund_obligations.findUnique.mockResolvedValue({ id: "ob1", status: "held" });

    const result = await handlePaidOrderCannotComplete(details);

    expect(result).toBe("refunded");
    expect(processRefund).not.toHaveBeenCalled();
    // The session's other order is closed with its refund queued, and the row is
    // stamped drained rather than left held for a decision that will not come.
    expect(db.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "Cancelled", refundStatus: "pending" }),
      }),
    );
    expect(db.refund_obligations.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "drained", drainOutcome: "drained" }),
      }),
    );
  });

  it("does not ack while another case still holds an order of the session", async () => {
    db.orders.findMany
      .mockResolvedValueOnce([{ id: "o1", total: 120, status: "pending_payment" }])
      .mockResolvedValueOnce([])
      // Something in the session is still held by a case, so its decision is the
      // drain that will come.
      .mockResolvedValueOnce([{ openCaseId: "case-9", fundsFrozenAt: new Date() }]);
    db.refund_obligations.findUnique.mockResolvedValue({ id: "ob1", status: "held" });

    const result = await handlePaidOrderCannotComplete(details);

    expect(result).toBe("held");
    expect(processRefund).not.toHaveBeenCalled();
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("runs every drain statement on the transaction handle, so a throwing close leaves the obligation held", async () => {
    // Two things this has to catch, and the second one is the reason the fake
    // hands the callback an object of its own rather than the root client.
    //
    // The drain is a claim, a close, a still-held read and a stamp. Autocommitted
    // one at a time, a throw at the close leaves the row claimed and the orders
    // still open: the settle job selects nothing, and the next redelivery reads a
    // drained row and acks. The session is stranded by the guard that exists to
    // unstrand it.
    //
    // And a transaction wrapper that is handed the module client wraps nothing.
    // If `tx` and `prisma` are the same object, the statements autocommit exactly
    // as before and a suite built on it stays green while the fix is undone. So
    // the transaction client here is a distinct set of mocks writing the same row,
    // the root client's drain writes are spies that would strand it too, and the
    // assertions say which object the statements arrived on.
    const obligation: any = { id: "ob1", sessionId: "session-1", status: "held" };
    const claim = async ({ where, data }: any) => {
      if (where.id !== obligation.id) return { count: 0 };
      if (where.status && obligation.status !== where.status) return { count: 0 };
      Object.assign(obligation, data);
      return { count: 1 };
    };
    // The root client keeps answering, and its writes would strand the row just
    // the same - that is what makes "pass prisma instead of tx" fail below.
    db.refund_obligations.findUnique.mockImplementation(async ({ where }: any) =>
      where.sessionId === obligation.sessionId ? { ...obligation } : null,
    );
    db.refund_obligations.updateMany.mockImplementation(claim);
    db.orders.findMany
      // The guard's own read, before the drain: one order closed, one still open.
      .mockResolvedValueOnce([
        { id: "o1", total: 120, status: "Cancelled", refundStatus: "refunded" },
        { id: "o2", total: 80, status: "pending_payment" },
      ])
      // Anything a root-client drain would read, if one ran.
      .mockResolvedValue([{ id: "o2" }]);
    db.orders.updateMany.mockRejectedValue(new Error("close failed"));

    const tx = {
      refund_obligations: {
        findUnique: jest.fn(async ({ where }: any) =>
          where.sessionId === obligation.sessionId ? { ...obligation } : null,
        ),
        updateMany: jest.fn(claim),
      },
      orders: {
        findUnique: jest.fn().mockResolvedValue({ stateVersion: 1 }),
        findMany: jest.fn(async () => [{ id: "o2" }]),
        updateMany: jest.fn(async () => {
          throw new Error("close failed");
        }),
      },
      // The close appends its event on this same handle, so the double needs one:
      // the throw below is the one this test is about, not a missing mock.
      order_events: {
        // The log, for the writer's fallback: a row past version 0 whose snapshot this
        // build cannot read folds its events rather than starting from the identity. One
        // event, because the row is at version 1 - its creation.
        findMany: jest.fn(async () => [{ seq: 1, kind: "order_placed", actorType: "buyer", at: new Date(0), data: null }]),
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(async (args: any) => args?.data ?? {}),
      },
      order_cases: { aggregateRaw: caseRowsAggregateRaw([]), findMany: jest.fn(async () => []) },
    };
    db.$transaction.mockImplementation(async (fn: any) => {
      const before = JSON.stringify(obligation);
      try {
        return await fn(asTransactionHandle(tx));
      } catch (error) {
        for (const key of Object.keys(obligation)) delete obligation[key];
        Object.assign(obligation, JSON.parse(before));
        throw error;
      }
    });

    // The throw reaches the caller, which answers non-200 and lets Stripe redeliver.
    await expect(handlePaidOrderCannotComplete(details)).rejects.toThrow("close failed");

    // The drain's statements arrived on the transaction, not on the root client.
    expect(tx.refund_obligations.updateMany).toHaveBeenCalled();
    expect(tx.orders.updateMany).toHaveBeenCalledTimes(1);
    expect(db.refund_obligations.updateMany).not.toHaveBeenCalled();
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    // And the claim went back with the failed transaction: the row is still held,
    // so the next drain can claim it and close the order this one could not.
    expect(obligation.status).toBe("held");
    expect(obligation.drainedAt).toBeUndefined();
  });

  it("acks when the drain finds nothing left to close and nothing held", async () => {
    db.orders.findMany
      .mockResolvedValueOnce([{ id: "o1", total: 120, status: "pending_payment" }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    db.refund_obligations.findUnique.mockResolvedValue({ id: "ob1", status: "held" });

    const result = await handlePaidOrderCannotComplete(details);

    expect(result).toBe("refunded");
    expect(processRefund).not.toHaveBeenCalled();
    expect(db.refund_obligations.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "drained", drainOutcome: "nothing_owed" }),
      }),
    );
  });

  it("fails closed when the obligation cannot be read", async () => {
    // A read that failed cannot tell a row from no row, and "no row" is the answer
    // that refunds the whole intent. So it answers "unread", which is not the value
    // the caller acks: the event is left for Stripe to redeliver.
    db.orders.findMany.mockResolvedValue([
      { id: "o1", total: 120, status: "Cancelled", refundStatus: "pending" },
    ]);
    db.refund_obligations.findUnique.mockRejectedValue(new Error("mongo down"));

    const result = await handlePaidOrderCannotComplete(details);

    expect(result).toBe("unread");
    expect(result).not.toBe("refunded");
    expect(processRefund).not.toHaveBeenCalled();
  });

  // Row 583. The case's decision wrote the refund on the order and left it in the status this
  // path selects, with the mark released, so nothing above stops the refund of the whole
  // payment. The assertion is on the provider: it is never asked.
  it.each([
    ["a hand payout waiting", { refundStatus: "manual_pending", refundOwedMinor: 12000 }],
    ["a hand payout not started", { refundStatus: "manual", refundOwedMinor: 12000 }],
    ["a refund the provider is retrying", { refundStatus: "pending", refundedMinor: 12000 }],
    ["a bank dispute", { refundStatus: "disputed" }],
    ["an amount refunded with no status", { refundedMinor: 5000 }],
  ])("refunds nothing and closes nothing over %s, and does not ack", async (_name, record) => {
    db.orders.findMany.mockResolvedValue([
      { id: "o1", total: 120, status: "pending_payment", paymentMethod: "Credit Card", fundsFrozenAt: null, openCaseId: null, ...record },
    ]);
    db.users.findFirst.mockResolvedValue({ id: "admin-1" });

    const result = await handlePaidOrderCannotComplete(details);

    expect(processRefund).not.toHaveBeenCalled();
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(mail).not.toHaveBeenCalled();
    expect(result).toBe("held");
    expect(db.notifications.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        title: "A payment would refund money already dealt with",
        message: expect.stringContaining("o1"),
        receiverId: "admin-1",
      }),
    });
  });

  it("refunds normally when the freeze was released", async () => {
    db.orders.findMany.mockResolvedValue([
      { id: "o1", total: 120, status: "pending_payment", paymentMethod: "Credit Card", fundsFrozenAt: null, openCaseId: null },
    ]);
    await handlePaidOrderCannotComplete(details);
    expect(processRefund).toHaveBeenCalled();
    expect(db.orders.updateMany).toHaveBeenCalled();
  });

  it("refunds through the order's own payment method, never an assumed one", async () => {
    // A payment taken by another provider must never be sent to the Stripe
    // refund API, and a Paymob order must not be refunded as a card.
    db.orders.findMany.mockResolvedValue([
      { id: "o1", total: 120, status: "pending_payment", paymentMethod: "Paymob", items: [] },
    ]);
    await handlePaidOrderCannotComplete(details);
    expect(processRefund).toHaveBeenCalledWith(
      expect.objectContaining({ paymentMethod: "Paymob" }),
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
  });

  it("tells the buyer, with the amount that was owed", async () => {
    db.orders.findMany.mockResolvedValue([
      { id: "o1", total: 120, status: "abandoned", items: [] },
      { id: "o2", total: 80, status: "abandoned", items: [] },
    ]);
    await handlePaidOrderCannotComplete({ ...details, statuses: ["abandoned"] });

    expect(db.notifications.create).toHaveBeenCalled();
    expect(db.notifications.create.mock.calls[0][0].data.message).toContain("200");
    expect(mail).toHaveBeenCalled();
    expect(mail.mock.calls[0][2]).toBe("order-out-of-stock-refund");
    expect(mail.mock.calls[0][3].amount).toBe("200.00");
  });

  it("keeps a failed refund on record as pending", async () => {
    processRefund.mockRejectedValue(new Error("stripe down"));

    await handlePaidOrderCannotComplete({ ...details, statuses: ["abandoned"] });

    expect(db.orders.updateMany.mock.calls[0][0].data.refundStatus).toBe("pending");
  });

  it("emails a pending answer as unconfirmed, with the team taking it over", async () => {
    // Stripe accepted the refund and it has not settled. The money is not back, so
    // refunded stays false and the order keeps its pending record - but the email's
    // "could not confirm ... being retried" sentence is false here, so the branch has
    // to carry the pending flag instead of inferring the failure from refunded:false.
    processRefund.mockResolvedValue({
      refunded: false,
      pending: true,
      message: "Stripe accepted the refund and it is still pending; it has not settled yet.",
    });

    await handlePaidOrderCannotComplete({ ...details, statuses: ["abandoned"] });

    expect(mail.mock.calls[0][3]).toEqual(
      expect.objectContaining({ refunded: false, refundPending: true, refundLine: "Being processed" }),
    );
    // The order records it as unsettled, which is what the reconciliation sweep reads.
    expect(db.orders.updateMany.mock.calls[0][0].data.refundStatus).toBe("pending");
    // The in-app notice says the same thing the page does: not confirmed yet, and
    // a team takes it over if it stays that way. It names no provider and no day.
    expect(db.notifications.create.mock.calls[0][0].data.message).toContain(
      "The 200.00 EGP refund is not confirmed yet. We are still watching it, and if we cannot confirm it, our team takes it over.",
    );
  });

  it("emails a hand refund as one we could not send automatically", async () => {
    // The Paymob arm and the row with no paymentIntentId answer manual: nothing
    // retries them, and the retry sentence would be a promise no machine keeps.
    processRefund.mockResolvedValue({
      refunded: false,
      pending: false,
      manual: true,
      message: "No paymentIntentId on record — process refund manually in Stripe dashboard.",
    });

    await handlePaidOrderCannotComplete({ ...details, statuses: ["abandoned"] });

    expect(mail.mock.calls[0][3]).toEqual(
      expect.objectContaining({
        refunded: false,
        refundPending: false,
        refundManual: true,
        // The box reads "Refund: Still owed", not "Being processed".
        refundLine: "Still owed",
      }),
    );
    // This arm names itself, and promises no confirmation.
    expect(mail.mock.calls[0][1]).toBe("Your Bingo order was cancelled, refund to be paid by hand");
    expect(mail.mock.calls[0][1]).not.toMatch(/confirm/i);
    // The in-app notice says the money is owed and a person pays it, and promises
    // no confirmation, because nothing sends one. The amount is formatted.
    expect(db.notifications.create.mock.calls[0][0].data).toEqual(
      expect.objectContaining({
        title: "Your order was cancelled",
        message:
          "Blue kettle sold out after you paid, so we cancelled the order. The 200.00 EGP refund is still owed, and our team pays these back by hand.",
      }),
    );
  });

  it("keeps the pending notice's message, under a title that promises nothing", async () => {
    // The pending state is real: the provider has the refund and it has not settled.
    // Its sentence stays. The title no longer says a confirmation is under way,
    // which was false on every arm that is not this one.
    processRefund.mockResolvedValue({
      refunded: false,
      pending: true,
      message: "Stripe accepted the refund and it is still pending; it has not settled yet.",
    });

    await handlePaidOrderCannotComplete({ ...details, statuses: ["abandoned"] });

    expect(db.notifications.create.mock.calls[0][0].data).toEqual(
      expect.objectContaining({
        title: "Your order was cancelled",
        message:
          "Blue kettle sold out after you paid, so we cancelled the order. The 200.00 EGP refund is not confirmed yet. We are still watching it, and if we cannot confirm it, our team takes it over.",
      }),
    );
    // The notice carries the same promise-free sentence as the page: no channel,
    // no deadline, and nothing that reads as money on its way.
    const pendingNotice = db.notifications.create.mock.calls[0][0].data.message;
    expect(pendingNotice).not.toContain("payment provider");
    expect(pendingNotice).not.toContain("within a day");
    expect(pendingNotice).not.toContain("being processed");
    expect(mail.mock.calls[0][1]).toBe("Your Bingo order was cancelled, refund being confirmed");
  });

  it("keeps a thrown refund on the failure copy", async () => {
    processRefund.mockRejectedValue(new Error("stripe down"));

    await handlePaidOrderCannotComplete({ ...details, statuses: ["abandoned"] });

    expect(mail.mock.calls[0][3]).toEqual(
      expect.objectContaining({
        refunded: false,
        refundPending: false,
        refundManual: false,
        // Row 1389: the box does not say "Being processed" on an arm where nothing
        // establishes that a refund is moving.
        refundLine: "Not confirmed yet",
      }),
    );
    // A throw does not establish that nothing was sent: a Stripe call that times out
    // after creating the refund throws too. So the subject says the refund is being
    // confirmed, which is true whether or not the provider took it, and the notice
    // title says only that the order was cancelled. The negative assertion is the
    // guard: no subject on this arm may claim the refund did not happen.
    expect(mail.mock.calls[0][1]).toBe("Your Bingo order was cancelled, refund being confirmed");
    expect(mail.mock.calls[0][1]).not.toMatch(/not sent|was not|did not|has not|no refund/i);
    expect(db.notifications.create.mock.calls[0][0].data.title).toBe("Your order was cancelled");

    // The other surfaces of this arm, compared here instead of grepped: the email the
    // send produced, rendered from the template and data the call carried. A throw is
    // unknown, so no surface may say the refund did not happen.
    //
    // The box sentence is pinned as the text this arm carries today, not as a true
    // statement: it says the refund "is being retried automatically", which over-promises
    // on one of the throw's two shapes. Where nothing was sent the row stays pending, the
    // sweep re-selects it and processRefund is retried on the backoff, so that shape is
    // retried. Where the call threw after creating the refund, the next sweep's
    // refundAlreadyIssued answers "issued" and settle-pending-refund.ts:391-393 returns
    // without calling processRefund again, so nothing retries it. That gap is filed as its
    // own row; until it is fixed the toContain below is a change detector, so an edit to
    // the box shows up here rather than passing unnoticed.
    const ejs = require("ejs");
    const fs = require("fs");
    const [, subject, template, data] = mail.mock.calls[0];
    expect(subject).toBe("Your Bingo order was cancelled, refund being confirmed");
    const html = ejs.render(fs.readFileSync(`packages/mail/templates/${template}.ejs`, "utf8"), data);
    expect(html).not.toMatch(/not sent|nothing was refunded|has not gone back to you/i);
    expect(html).toContain("It is being retried automatically");
  });

  it("does not mark a settled refund as pending", async () => {
    // Two orders, because a fractional total is where a raw number shows itself:
    // 20.99 + 19.5 is 40.489999999999995 in a double, and that is the string that
    // reaches the buyer's notice unless the amount is formatted. The settled arm's
    // message had no assertion on it at all, so its toFixed was a comment.
    db.orders.findMany.mockResolvedValue([
      { id: "o1", total: 20.99, status: "abandoned", items: [{ productId: "p1", quantity: 1 }] },
      { id: "o2", total: 19.5, status: "abandoned", items: [{ productId: "p2", quantity: 1 }] },
    ]);
    await handlePaidOrderCannotComplete({ ...details, statuses: ["abandoned"] });

    expect(mail.mock.calls[0][3]).toEqual(
      expect.objectContaining({ refunded: true, refundPending: false }),
    );
    // The settled arm keeps the word the old single subject had. That assertion is
    // what refused the last head, so it is pinned here and in the path specs.
    expect(mail.mock.calls[0][1]).toBe("Your Bingo order was cancelled and refunded");
    expect(mail.mock.calls[0][1]).toContain("refund");
    // The amount reaches the notice as money, not as a double: 40.49 EGP, never
    // 40.489999999999995 EGP. Both halves are asserted, so a raw interpolation
    // fails the positive line and a new long decimal fails the negative one.
    const settledNotice = db.notifications.create.mock.calls[0][0].data.message;
    expect(settledNotice).toContain("refunded 40.49 EGP");
    expect(settledNotice).not.toMatch(/\d\.\d{3,}/);
  });

  it("still defaults to pending_payment for the normal path", async () => {
    await handlePaidOrderCannotComplete(details);

    // Each order is claimed on its own status, so the first claim is for the
    // order that was pending_payment.
    expect(db.orders.updateMany.mock.calls[0][0].where.status).toBe("pending_payment");
  });
});

it("gives the reserved stock back when the payment could not be filled", async () => {
  // The hold these orders took is two rows of this session, which is the only shape
  // a release gives anything back from: the row is the record, and a session with no
  // row releases nothing. Modelling the fixture any other way tests a path that no
  // longer exists.
  db.stock_reservations.count.mockResolvedValue(2);
  db.stock_reservations.findMany.mockResolvedValue([
    { id: "row-1", productId: "p1", quantity: 2 },
    { id: "row-2", productId: "p2", quantity: 1 },
  ]);

  await handlePaidOrderCannotComplete({ ...details, statuses: ["pending_payment"] });

  // Each row is claimed by its own state, then its units go back in one document
  // write on the product, by the quantity the row held.
  expect(db.stock_reservations.updateMany).toHaveBeenCalledWith({
    where: { id: "row-1", state: "held" },
    data: { state: "released" },
  });
  expect(db.stock_reservations.updateMany).toHaveBeenCalledWith({
    where: { id: "row-2", state: "held" },
    data: { state: "released" },
  });
  const giveBacks = db.$runCommandRaw.mock.calls
    .filter((call: any[]) => call[0]?.update === "products")
    .map((call: any[]) => call[0].updates[0]);
  expect(giveBacks).toHaveLength(2);
  expect(giveBacks[0].q._id.$oid).toBe("p1");
  expect(giveBacks[0].u[0].$set.stock.$add).toEqual(["$stock", 2]);
  expect(giveBacks[0].u[0].$set.reservedStock.$cond[2]).toEqual({ $subtract: ["$reservedStock", 2] });
  expect(giveBacks[1].q._id.$oid).toBe("p2");
  expect(giveBacks[1].u[0].$set.stock.$add).toEqual(["$stock", 1]);
  expect(giveBacks[1].u[0].$set.reservedStock.$cond[2]).toEqual({ $subtract: ["$reservedStock", 1] });
});

it("does not release an abandoned order the cron already released", async () => {
  db.orders.findMany.mockResolvedValue([
    { id: "o1", total: 120, status: "abandoned", items: [{ productId: "p1", quantity: 2 }] },
  ]);
  await handlePaidOrderCannotComplete({ ...details, statuses: ["abandoned"] });

  expect(db.products.updateMany).not.toHaveBeenCalled();
});

it("does not release an order another run already claimed", async () => {
  // The lifecycle cron closed and released o1 in between; the claim finds it
  // gone, so this run must not release its stock a second time.
  db.orders.findMany.mockResolvedValue([
    { id: "o1", total: 120, status: "pending_payment", items: [{ productId: "p1", quantity: 2 }] },
  ]);
  db.orders.updateMany.mockResolvedValue({ count: 0 });

  await handlePaidOrderCannotComplete({ ...details, statuses: ["pending_payment"] });

  expect(db.products.updateMany).not.toHaveBeenCalled();
});

// The close wrote the settled figure onto the row and appended nothing, so the order's log carried
// a refund it had no event for. These two are the append: one where the marker moved, and one where
// it did not - because a row already at its total must not append a movement of zero, which is what
// every plain close in the tree would do if the append were unconditional.
describe("what the refused-completion close tells the order's log", () => {
  const settledAppends = () =>
    db.order_events.create.mock.calls
      .map((call: any) => call[0]?.data)
      .filter((data: any) => data?.kind === "refund_settled");

  it("appends the movement each close settled, in the order's own money", async () => {
    await handlePaidOrderCannotComplete(details);

    expect(settledAppends().map((event: any) => event.data.amountMinor).sort((a: number, b: number) => a - b)).toEqual([
      80_00, 120_00,
    ]);
    expect(settledAppends().every((event: any) => event.data.full === true)).toBe(true);
  });

  it("appends nothing when the row already carried the figure, because nothing moved", async () => {
    // A retried close on a row whose marker is already at its total: the status write still lands,
    // and there is no movement for the log to hear about.
    db.orders.findMany.mockResolvedValue([
      { id: "o1", total: 120, status: "pending_payment", refundSettledMinor: 120_00, items: [] },
    ]);

    await handlePaidOrderCannotComplete(details);

    expect(settledAppends()).toEqual([]);
  });
});
