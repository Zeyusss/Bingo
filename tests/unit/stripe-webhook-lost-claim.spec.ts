// The card payment webhook when an order loses its claim after the pre-split.
//
// The pre-split decides which orders can be completed; completeOrders then claims
// each of them inside one transaction and skips any whose claim matches 0 rows
// ("already handled, skipping"). Until this was fixed, the webhook answered that
// skip with a 200: the session keys were deleted, the event was marked processed
// and Stripe was told the payment was handled, while the order stayed in the
// status it was read in with no stamp, no name and no queue. No redelivery ever
// revisited it, because the event was already processed.
//
// A lost claim is not always a lost order, so the state the order is in now
// decides what happens: still waiting for payment is the race this exists for,
// Paid is a replay, Cancelled is money taken for an order that will not be
// fulfilled. These tests pin all three.
const constructEvent = jest.fn();

jest.mock("stripe", () => {
  return class StripeMock {
    webhooks = { constructEvent };
  };
}, { virtual: true });

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn(), ttl: jest.fn().mockResolvedValue(58) },
}));

jest.mock("@packages/libs/prisma", () => {
  const client: any = {
    order_events: { findMany: jest.fn(async () => [{ seq: 1, kind: "order_placed", actorType: "buyer", at: new Date(0), data: null }]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    orders: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      updateMany: jest.fn(),
      findUnique: jest.fn(async () => ({ stateVersion: 1 })),
    },
    reconciliation_work_items: { updateMany: jest.fn(), findUnique: jest.fn() },
    products: { findMany: jest.fn(), updateMany: jest.fn() },
    stock_reservations: {
      count: jest.fn().mockResolvedValue(0),
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    cart_items: { findMany: jest.fn().mockResolvedValue([]), delete: jest.fn(), update: jest.fn(), deleteMany: jest.fn() },
    discount_codes: { findUnique: jest.fn(), updateMany: jest.fn() },
    coupon_redemptions: { count: jest.fn(), create: jest.fn() },
    productAnalytics: { upsert: jest.fn() },
    userAnalytics: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
    shops: { findMany: jest.fn() },
    notifications: { create: jest.fn() },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
  };
  // Wired through the shared double: the callback is handed the double's tx client, so a
  // write the product code makes on the root client while that transaction is open is
  // recorded and refused instead of landing in the same fake and looking like a write
  // inside the transaction.
  const double = require("../helpers/transaction-double").transactionDouble(client, { mode: "record" });
  // Kept a jest mock: this file re-answers $transaction per case.
  client.$transaction = jest.fn(double.$transaction);
  (globalThis as any).__double = double;
  return { __esModule: true, default: double.root };
});

jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: jest.fn().mockResolvedValue({ refunded: true, message: "Stripe refund issued successfully." }),
  refundAlreadyIssued: jest.fn().mockResolvedValue(true),
}));

jest.mock("@packages/mail", () => ({
  sendEmail: jest.fn().mockResolvedValue(undefined),
}));

// The queue is where a job re-reads the charge at Stripe and escalates until the
// money is back. A notification is only a message, so the queue call is the part
// that has to be there.
jest.mock("../../apps/order-service/src/utils/reconciliation-queue", () => ({
  recordReconciliation: jest.fn(async () => ({})),
}));

jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({
    info: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }),
}));

import redis from "@packages/libs/redis";
import prisma from "@packages/libs/prisma";
import { unset } from "@packages/libs/mongo/unset";
import { PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON } from "@packages/utils/reconciliation-reason";
import { recordReconciliation } from "../../apps/order-service/src/utils/reconciliation-queue";
import { createOrder } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const cache = redis as any;

// One order of two units, waiting for the payment that has just landed.
const sessionOrder = {
  id: "order-1",
  shopId: "shop-1",
  sessionId: "session-1",
  status: "pending_payment",
  userId: "user-1",
  total: 200,
  discountAmount: 0,
  couponCode: null,
  shippingAddressSnapshot: null,
  paymentMethod: null,
  items: [{ productId: "product-1", quantity: 2, price: 100, selectedOptions: {} }],
};

const claimValue = () => expect.stringMatching(/^\{"at":\d+\}$/);

// The same event with the amount Stripe puts on it. A payment intent that took
// money carries it, and that is what tells the handler the charge is real.
const paidEvent = {
  id: "evt_1",
  type: "payment_intent.succeeded",
  data: {
    object: {
      id: "pi_1",
      amount: 20000,
      amount_received: 20000,
      metadata: { sessionId: "session-1", userId: "user-1" },
    },
  },
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

const run = async () => {
  const res = makeRes();
  const next = jest.fn();
  await createOrder(
    { headers: { "stripe-signature": "sig" }, rawBody: "{}" } as any,
    res,
    next,
  );
  return { res, next };
};

// The session read answers with the order the pre-split will count completable;
// the state read - the one that asks by id after the claim was lost - answers
// with whatever state the order is in by then.
const ordersRead = (stateAfterTheClaim: string) => {
  db.orders.findMany.mockImplementation(async (args: any) => {
    if (args?.where?.id?.in) return [{ id: "order-1", status: stateAfterTheClaim }];
    if (args?.where?.sessionId) return [sessionOrder];
    return [];
  });
};

const noticeWithTitle = (title: string) =>
  db.notifications.create.mock.calls
    .map((call: any[]) => call[0]?.data)
    .find((data: any) => data?.title === title);

beforeEach(() => {
  jest.clearAllMocks();
  constructEvent.mockReturnValue({
    id: "evt_1",
    type: "payment_intent.succeeded",
    data: {
      object: { id: "pi_1", metadata: { sessionId: "session-1", userId: "user-1" } },
    },
  });
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue("OK");
  db.users.findUnique.mockResolvedValue({ id: "user-1", name: "Zeyad", email: "z@example.com" });
  db.orders.findFirst.mockResolvedValue(null);
  // The double's own transaction, not `work(db)`: re-answering it here would hand the callback
  // the raw client back and the escape check would be watching nothing.
  db.$transaction.mockImplementation((globalThis as any).__double.$transaction);
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.reconciliation_work_items.updateMany.mockResolvedValue({ count: 1 });
  db.discount_codes.findUnique.mockResolvedValue(null);
  db.discount_codes.updateMany.mockResolvedValue({ count: 1 });
  db.coupon_redemptions.count.mockResolvedValue(0);
  db.coupon_redemptions.create.mockResolvedValue({ id: "redemption-1" });
  db.products.updateMany.mockResolvedValue({ count: 1 });
  db.products.findMany.mockResolvedValue([{ id: "product-1", title: "Mug" }]);
  db.productAnalytics.upsert.mockResolvedValue({});
  db.userAnalytics.findUnique.mockResolvedValue(null);
  db.userAnalytics.create.mockResolvedValue({});
  db.shops.findMany.mockResolvedValue([]);
  db.users.findFirst.mockResolvedValue({ id: "admin-1" });
  db.notifications.create.mockResolvedValue({});
});

describe("a payment whose order lost its claim after the pre-split", () => {
  it("names an order that was cancelled while the payment was in flight", async () => {
    ordersRead("Cancelled");
    // The claim inside completeOrders matched nothing: the order moved between
    // the pre-split read and the transaction.
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(200);
    // The event is settled, so no redelivery revisits it - which is exactly why
    // the notice is the only thing that can still reach a person.
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_1", "processed", "EX", 86400);

    const notice = noticeWithTitle("Paid order was cancelled before it completed");
    expect(notice).toBeDefined();
    expect(notice.message).toContain("order-1");
    expect(notice.receiverId).toBe("admin-1");

    // No reconciliation stamp on the order: it is cancelled, so "waiting to be
    // completed" would describe a decision nobody has to make any more.
    for (const call of db.orders.updateMany.mock.calls) {
      expect(call[0]?.data?.needsReconciliationAt).toBeUndefined();
    }

    // But the debt goes in the queue, which is what a job re-reads at Stripe
    // until the money is back. A notification alone scrolls away.
    expect(recordReconciliation).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: "evt_1",
        intentId: "pi_1",
        sessionId: "session-1",
        orderIds: ["order-1"],
      }),
    );
  });

  it("flags an order that is still waiting for payment when its claim was lost", async () => {
    ordersRead("pending_payment");
    db.orders.updateMany
      // the claim inside completeOrders
      .mockResolvedValueOnce({ count: 0 })
      // the reconciliation stamp, which is claimed on the status just read
      .mockResolvedValue({ count: 1 });

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(200);
    const stamp = db.orders.updateMany.mock.calls.find(
      (call: any[]) => call[0]?.data?.needsReconciliationAt,
    );
    expect(stamp?.[0]?.where).toEqual({ id: "order-1", status: "pending_payment" });

    // Row 482: a lost claim is not the released-stock case, and the notice used
    // to say the stock had been released - pointing a person at a refund when
    // completing the order may be the right answer. The sentence is its own now,
    // and the reason stamped on the order is the lost-claim one.
    const notice = noticeWithTitle("Paid order needs reconciliation: it was never completed");
    expect(notice).toBeDefined();
    expect(notice.message).toContain("order-1");
    expect(notice.message).not.toContain("released the stock");
    expect(stamp?.[0]?.data?.reconciliationReason).toContain("completion did not go through");
    // Row 1226: the kind is the field readers decide on, and it is the field this re-stamp
    // overwrites, so it is pinned here rather than left to the sentence. Its sibling, the dispute
    // stamp, has had its kind pinned since it was written; this write had nothing asserting it.
    expect(stamp?.[0]?.data?.reconciliationKind).toBe("lost_claim");
  });

  it("closes the expiry queue row the payment has just answered, and says both halves", async () => {
    // Row 1224. The expiry sweep handed this order to the queue because the provider would not
    // confirm its payment. That payment has now landed late: the order is re-stamped as a lost
    // claim and the queue row is closed in the same run, so two queues cannot hold the same order
    // saying opposite things and a person cannot be shown the reason that has ended.
    //
    // Both halves are asserted together on purpose. Either one alone passes while the other
    // regresses: a closed row on an order still carrying the expiry kind is the same contradiction
    // with a cleaner count, and a lost-claim kind with the row still undecided leaves a person
    // working a fact that has ended.
    ordersRead("pending_payment");
    db.orders.updateMany
      // the claim inside completeOrders
      .mockResolvedValueOnce({ count: 0 })
      // the reconciliation stamp, which is claimed on the status just read
      .mockResolvedValue({ count: 1 });
    db.reconciliation_work_items.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(200);

    const stamp = db.orders.updateMany.mock.calls.find(
      (call: any[]) => call[0]?.data?.needsReconciliationAt,
    );
    // The order half: it is on the orders queue as a lost claim, and the expiry sentence it was
    // escalated with is not what it says any more.
    expect(stamp?.[0]?.data?.reconciliationKind).toBe("lost_claim");
    expect(stamp?.[0]?.data?.reconciliationReason).not.toBe(PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON);

    // The queue half: the row the sweep raised for this order is closed, against the undecided
    // filter the queue lists on, and no person is named as having decided it while the writer that
    // did close it is named.
    const close = db.reconciliation_work_items.updateMany.mock.calls.find(
      (call: any[]) => call[0]?.where?.subjectId === "order-1",
    );
    expect(close).toBeDefined();
    expect(close?.[0]?.where).toEqual({
      queue: "order_expiry",
      subjectId: "order-1",
      AND: [unset("decidedAt")],
    });
    expect(close?.[0]?.data?.decidedAt).toBeInstanceOf(Date);
    expect(close?.[0]?.data?.decision).toBe("payment_taken");
    expect(close?.[0]?.data?.decidedBy).toBeUndefined();
    // Absence of a person plus a named writer: the pair says a machine closed this row, where the
    // absence alone could not be told from a row written before the column existed.
    expect(close?.[0]?.data?.decidedByType).toBe("system:late-payment");
    expect(String(close?.[0]?.data?.decisionNote)).toContain("Closed automatically");

    // One queue, not two: the stamp is what puts the order on the orders queue, and the expiry row
    // is decided, so the undecided list cannot show it.
    expect(stamp?.[0]?.data?.needsReconciliationAt).toBeInstanceOf(Date);
    expect(close?.[0]?.data?.decidedAt).toBeInstanceOf(Date);
  });

  it("does not call an order that no longer exists a cancelled one", async () => {
    // Row 483: the state read answers with nothing, because the row is gone.
    // That used to land in the cancelled branch, so a person was told the order
    // "was cancelled while it was in flight" - a decision nobody made.
    db.orders.findMany.mockImplementation(async (args: any) => {
      if (args?.where?.id?.in) return [];
      if (args?.where?.sessionId) return [sessionOrder];
      return [];
    });
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(200);
    const notice = noticeWithTitle(
      "Paid order needs reconciliation: the order no longer exists",
    );
    expect(notice).toBeDefined();
    expect(notice.message).toContain("order-1");
    expect(notice.message).toContain("no longer exist");
    // Not the cancelled sentence, and nothing claiming somebody cancelled it.
    expect(noticeWithTitle("Paid order was cancelled before it completed")).toBeUndefined();
    // The debt still goes in the queue: a message scrolls away.
    expect(recordReconciliation).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: "evt_1",
        intentId: "pi_1",
        orderIds: ["order-1"],
        kind: "payment landed on an order that no longer exists",
      }),
    );
  });

  it("says nothing when the claim was lost to a replay that already completed it", async () => {
    // Another delivery, or another path, completed this order first. That is not
    // a dropped order, and flagging it would raise a reconciliation alert on
    // every redelivered event.
    ordersRead("Paid");
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_1", "processed", "EX", 86400);
    expect(db.notifications.create).not.toHaveBeenCalled();
    // The claim was the only write: no stamp was attempted.
    // No stamp was attempted: the only writes are the claim itself and the
    // notify marker completeOrders always writes.
    for (const call of db.orders.updateMany.mock.calls) {
      expect(call[0]?.data?.needsReconciliationAt).toBeUndefined();
    }
  });
});

// The session-wide read the any-order branch makes now. The pre-split read filters
// by status; this one asks for the session alone, and the difference is what tells
// the two apart in the fake.
const sessionOrdersRead = (rows: any[]) => {
  db.orders.findMany.mockImplementation(async (args: any) => {
    if (args?.where?.sessionId && !args.where.status) return rows;
    return [];
  });
  // The same rows served to a single-row read, so these cases run unchanged against
  // the code that read one arbitrary row: the difference between the two readings is
  // what the multi-shop case is about, and the before-run has to be able to reach the
  // assertions rather than dying on a missing mock.
  db.orders.findFirst.mockImplementation(async (args: any) => {
    if (args?.where?.sessionId) {
      if (args.where.refundStatus) return rows.find((row: any) => row.refundStatus) ?? null;
      return rows[0] ?? null;
    }
    return null;
  });
};

describe("a payment that lands on a cancelled order with nothing recorded", () => {
  it("records the debt and says so, instead of acknowledging it as a duplicate", async () => {
    // The session's live orders are gone (the read filters to pending_payment and
    // abandoned), so the handler falls into the any-order branch. The order it
    // finds is Cancelled and records neither this payment nor a refund, which
    // used to fall through to "already handled" - event marked processed, 200
    // returned, and a charge nothing would ever revisit.
    constructEvent.mockReturnValue(paidEvent);
    sessionOrdersRead([
      { id: "order-9", paymentIntentId: null, status: "Cancelled", refundStatus: null },
    ]);

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(200);
    // Not "processed": this delivery found money with no order.
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_1", "needs-reconciliation", "EX", 86400);
    expect(cache.set).not.toHaveBeenCalledWith("stripe-event:evt_1", "processed", "EX", 86400);

    const notice = noticeWithTitle("Paid order was cancelled before it completed");
    expect(notice).toBeDefined();
    expect(notice.message).toContain("order-9");

    expect(recordReconciliation).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: "evt_1",
        intentId: "pi_1",
        sessionId: "session-1",
        orderIds: ["order-9"],
      }),
    );
  });

  // The expiry-cancelled shape: an order cancelled by an operator answering the
  // expiry queue with "no payment taken", which writes Cancelled and clears the
  // reconciliation stamp but never clears paymentIntentId (order-expiry-decision.ts
  // clears four fields, none of them this one). The intent stamped at checkout is
  // still on the row, so the payment that lands afterwards carries the row's own
  // intent. It used to be called an ordinary duplicate on the premise that the sweep
  // or a refund job owns it; the sweep only cancels "abandoned" rows and writes a
  // refundStatus when it does, and the refund jobs key on that status, so nothing
  // owns this row. It is a debt, and this is the case that says so.
  it("calls a cancelled order carrying its own paid intent a debt, not a duplicate", async () => {
    constructEvent.mockReturnValue(paidEvent);
    sessionOrdersRead([
      { id: "order-9", paymentIntentId: "pi_1", status: "Cancelled", refundStatus: null },
    ]);

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(200);
    // The money is with the platform, the order was never completed and nothing is
    // refunding it, so this delivery may not answer "handled".
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_1", "needs-reconciliation", "EX", 86400);
    expect(cache.set).not.toHaveBeenCalledWith("stripe-event:evt_1", "processed", "EX", 86400);

    const notice = noticeWithTitle("Paid order was cancelled before it completed");
    expect(notice).toBeDefined();
    expect(notice.message).toContain("order-9");

    expect(recordReconciliation).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: "evt_1",
        intentId: "pi_1",
        sessionId: "session-1",
        orderIds: ["order-9"],
      }),
    );
  });

  // A cancelled order can carry a refund on its record without a refund status: the
  // amount is what the record kept, and the status is what a job would key on. The
  // refund job owns the money either way, so this delivery must not reopen the order
  // and must not queue a second debt for money that is already going back.
  it("answers refund-queued for a cancelled order that records a refund amount and no status", async () => {
    constructEvent.mockReturnValue(paidEvent);
    sessionOrdersRead([
      {
        id: "order-9",
        paymentIntentId: "pi_1",
        status: "Cancelled",
        refundStatus: null,
        refundedMinor: 20000,
      },
    ]);

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_1", "refund-queued", "EX", 86400);
    expect(cache.set).not.toHaveBeenCalledWith("stripe-event:evt_1", "needs-reconciliation", "EX", 86400);
    expect(recordReconciliation).not.toHaveBeenCalled();
    expect(noticeWithTitle("Paid order was cancelled before it completed")).toBeUndefined();
  });

  // A multi-shop cart can lose more than one order to the same payment: checkout
  // stamps one intent on all of them, and each can be cancelled by an expiry
  // decision. The debt is the payment, not the row, so the person has to be told
  // once with both orders named, and the queue has to carry both - two notices for
  // one payment read as two charges, and one id leaves the other order unaccounted.
  it("names every unaccounted order on the session in one notice and one queue row", async () => {
    constructEvent.mockReturnValue(paidEvent);
    sessionOrdersRead([
      { id: "order-8", paymentIntentId: "pi_1", status: "Cancelled", refundStatus: null },
      { id: "order-9", paymentIntentId: "pi_1", status: "Cancelled", refundStatus: null },
    ]);

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_1", "needs-reconciliation", "EX", 86400);

    // One notice, carrying both ids.
    const notices = db.notifications.create.mock.calls
      .map((call: any[]) => call[0]?.data)
      .filter((data: any) => data?.title === "Paid order was cancelled before it completed");
    expect(notices).toHaveLength(1);
    expect(notices[0].message).toContain("order-8");
    expect(notices[0].message).toContain("order-9");

    // One queue row, carrying both ids.
    expect(recordReconciliation).toHaveBeenCalledTimes(1);
    expect(recordReconciliation).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: "evt_1",
        intentId: "pi_1",
        sessionId: "session-1",
        orderIds: ["order-8", "order-9"],
      }),
    );
  });

  // A multi-shop cart is several orders on one session, and checkout stamps one
  // intent on all of them (payment.ts:822-826). If the payment completed one order
  // and an expiry decision cancelled another, the cancelled sibling carries the same
  // intent and no refund status - indistinguishable from the debt above unless the
  // read sees the whole session. This case fails if the session read goes back to a
  // single arbitrary row (findFirst): whichever row it happens to return decides the
  // answer.
  it("leaves a multi-shop cart alone when a sibling on the same intent was completed", async () => {
    constructEvent.mockReturnValue(paidEvent);
    sessionOrdersRead([
      { id: "order-8", paymentIntentId: "pi_1", status: "Paid", refundStatus: null },
      { id: "order-9", paymentIntentId: "pi_1", status: "Cancelled", refundStatus: null },
    ]);

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(200);
    // The money is accounted for by the order that completed: no notice, no queue.
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_1", "processed", "EX", 86400);
    expect(recordReconciliation).not.toHaveBeenCalled();
    expect(noticeWithTitle("Paid order was cancelled before it completed")).toBeUndefined();
  });

  // A cancellation that records a lost chargeback writes refundStatus: null on
  // purpose (order-cancel.ts:109-118): the bank already returned the money, so
  // nothing is owed and no refund status belongs on the row. The intent stays. Paging
  // an admin about it would ask them to refund money that is already back.
  it("leaves a cancelled order alone when its bank already returned the money", async () => {
    constructEvent.mockReturnValue(paidEvent);
    sessionOrdersRead([
      {
        id: "order-9",
        paymentIntentId: "pi_1",
        status: "Cancelled",
        refundStatus: null,
        chargebackLostAt: new Date("2026-11-02T10:00:00Z"),
        chargebackLostMinor: 20000,
      },
    ]);

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_1", "processed", "EX", 86400);
    expect(recordReconciliation).not.toHaveBeenCalled();
    expect(noticeWithTitle("Paid order was cancelled before it completed")).toBeUndefined();
  });
});

// The class this file was migrated for, made self-detecting: a file whose transactions
// never reach the double, or whose writes escape it, fails here rather than passing on a
// callback that ran somewhere else. afterAll, not afterEach: a refusal case that answers
// before any transaction is opened is legitimate, a file where none of them reaches the
// double is not.
afterAll(() => {
  const double = (globalThis as any).__double;
  double.assertTransactionRan();
  double.assertNoEscapes();
});
