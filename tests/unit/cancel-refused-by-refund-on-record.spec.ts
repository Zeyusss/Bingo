// A cancel on an order that has already had money back, and no refund status to say so.
//
// Two live shapes, both driven on the running stack:
//
// - A partial refund that settled. Clone of ORD-1205's row: 500.00 EGP, `refundedMinor: 15000`,
//   `refundSettledMinor: 15000`, no refundStatus, deliveryStatus Ordered. The page offered Cancel
//   Order, the route answered 200, and it asked the provider for the order's whole total while
//   the row already recorded 150.00 back - a second refund on money the provider may already have
//   sent, under a key the provider's own refund may not carry.
// - A settled refund the columns do not price. Fixture ORD-9301981: 80.00 EGP, one amountless
//   `refund_settled` event, `refundedMinor` and `refundSettledMinor` empty. The cancel wrote
//   `refundStatus: "manual"` with the whole 80.00 owed by hand.
//
// The states this file pins, and what the row carries after each: settled partial, pending
// partial, refund only in the log, no refund at all. A route test alone would have passed on the
// old code, which answered 200 politely in the first, second-to-last and last of those - so each
// case asserts what was written as well as what was said. The control half (whether the page
// offers the button in the same states) is in buyer-cancel-gate.spec.tsx, because that file
// already holds "one rule, two readers" for this control.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

const mockRedis = { get: jest.fn(), set: jest.fn(), del: jest.fn(), ttl: jest.fn() };
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: mockRedis }));

jest.mock("@packages/libs/prisma", () => {
  const client: any = {
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble({ "64b7f0f0f0f0f0f0f0f0f0f0": 1 }),
    order_events: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
      findMany: jest.fn().mockResolvedValue([]),
    },
    orders: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      updateMany: jest.fn(),
      update: jest.fn(),
      count: jest.fn(),
    },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    shops: { findMany: jest.fn(), findUnique: jest.fn() },
    products: { findMany: jest.fn(), updateMany: jest.fn() },
    order_items: { findMany: jest.fn() },
    order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn().mockResolvedValue([]) },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },
    abandoned_carts: { findUnique: jest.fn(), upsert: jest.fn() },
    notifications: { create: jest.fn(), findFirst: jest.fn() },
    coupon_redemptions: { findMany: jest.fn(), deleteMany: jest.fn() },
    coupon_user_usage: { updateMany: jest.fn() },
    discount_codes: { updateMany: jest.fn(), findUnique: jest.fn() },
  };
  // The cancel claims the order and restocks in one transaction; the mock runs the callback
  // against the same client so the calls stay inspectable.
  client.$transaction = (fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(client));
  return { __esModule: true, default: client };
});

jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn() }));
jest.mock("@packages/libs/job-runs", () => ({
  recordJobRun: jest.fn(),
  recordJobStart: jest.fn(),
  clearJobStart: jest.fn(),
  refreshJobStart: jest.fn(),
  runningHeartbeatOf: jest.requireActual("@packages/libs/job-runs").runningHeartbeatOf,
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/utils/unsubscribe-token", () => ({
  unsubscribeUrlFor: jest.fn().mockReturnValue("https://example.test/u"),
}));
jest.mock("@packages/libs/ratings/standing-reviews", () => ({
  refreshRatingsForOrder: jest.fn(),
}));

const mockJobLogger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock("@packages/libs/logs/structured-logger", () => ({ createLogger: () => mockJobLogger }));

jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: {
    webhooks: { constructEvent: jest.fn() },
    charges: { retrieve: jest.fn() },
    refunds: { list: jest.fn() },
    paymentIntents: { retrieve: jest.fn(), cancel: jest.fn() },
  },
  logger: { info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  tellBuyerAboutTheRefund: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error {},
}));

jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({
  releaseReservation: jest.fn(),
  RESERVATION_MS: 15 * 60 * 1000,
}));

const mockProcessRefund = jest.fn();
// The recovery check, held here so a case can assert it was NOT asked: a received refusal is an
// answer, and the check exists for an answer that never came back.
const mockRefundAlreadyIssued = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: (...a: any[]) => mockProcessRefund(...a),
  refundAlreadyIssued: (...a: any[]) => mockRefundAlreadyIssued(...a),
  refundStateAtProvider: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import { cancelOrder, PROVIDER_REFUSED_SEND_NOTE } from "../../apps/order-service/src/controllers/order/orders";
import { CANCEL_REFUSED_BY_REFUND_ON_RECORD } from "../../apps/order-service/src/utils/order-cancel-refund-on-record";
import { orderTotalMinor } from "../../apps/order-service/src/utils/order-refund-record";
const { resetRawCommandDoubles } = require("../helpers/raw-command");

beforeEach(() => {
  resetRawCommandDoubles();
});

const mdb = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

// A paid card order at 500.00 EGP with nothing refunded: the control.
const paidCardOrder = {
  id: ORDER_ID,
  userId: "buyer-1",
  isDeleted: false,
  status: "Paid",
  paymentMethod: "Credit Card",
  paymentIntentId: "pi_1205",
  deliveryStatus: "Ordered",
  total: 500,
  refundedMinor: null,
  refundSettledMinor: null,
  refundStatus: null,
  shopId: "shop-1",
  stateVersion: 1,
  stateProjection: null,
  items: [{ productId: "p1", quantity: 1, price: 500 }],
};

// ORD-1205's row: 150.00 of the 500.00 has settled, and no status says so.
const settledPartial = {
  ...paidCardOrder,
  refundedMinor: 15000,
  refundSettledMinor: 15000,
};

// ORD-9301981: the refund is in the log and nowhere on the row.
const amountlessSettledEvent = {
  seq: 1,
  kind: "refund_settled",
  actorType: "admin",
  at: new Date("2026-11-20T10:00:00Z"),
  data: null,
};

const runCancel = async (order: any, opts: { events?: any[]; projection?: any } = {}) => {
  mdb.orders.findUnique.mockResolvedValue({ ...order, stateProjection: opts.projection ?? order.stateProjection ?? null });
  mdb.order_events.findMany.mockResolvedValue(opts.events ?? []);
  mdb.order_items.findMany.mockResolvedValue(order.items);
  mdb.orders.updateMany.mockResolvedValue({ count: 1 });
  mdb.orders.update.mockResolvedValue({});
  mdb.products.updateMany.mockResolvedValue({ count: 1 });
  mdb.discount_codes.updateMany.mockResolvedValue({ count: 1 });
  mdb.coupon_user_usage.updateMany.mockResolvedValue({ count: 1 });
  mdb.coupon_redemptions.deleteMany.mockResolvedValue({ count: 0 });
  mdb.coupon_redemptions.findMany.mockResolvedValue([]);
  mdb.orders.count.mockResolvedValue(0);
  mdb.users.findUnique.mockResolvedValue({ id: "buyer-1", name: "Buyer", email: "b@example.test" });
  // The oldest admin, so the notices a person has to receive can be asserted: without one the
  // alert helper answers nothing and a status nobody is told about would look the same as this.
  mdb.users.findFirst.mockResolvedValue({ id: "admin-1", isDeleted: false, isBlocked: false });
  mdb.notifications.create.mockResolvedValue({});
  mockProcessRefund.mockResolvedValue({ refunded: true, pending: false, message: "Refund issued." });

  const res = makeRes();
  await cancelOrder(
    { params: { orderId: ORDER_ID }, user: { id: "buyer-1" } } as any,
    res,
    jest.fn(),
  );
  return res;
};

// The record write is where the money went wrong: `refundStatus` and the amounts, on a row that
// had already returned part of the payment.
const refundRecordWrites = () =>
  mdb.orders.updateMany.mock.calls
    .map((call: any[]) => call[0]?.data)
    .filter((data: any) => data && data.status === undefined && "refundStatus" in data);

// The notice that puts a row in front of a person, which a status nobody is told about does not do.
const adminRefundAlerts = () =>
  mdb.notifications.create.mock.calls.filter(
    (call: any[]) => call[0]?.data?.title === "Cancelled order refund needs manual settling",
  ).length;

describe("a cancel on an order that has already had money back", () => {
  beforeEach(() => jest.clearAllMocks());

  it("refuses a settled partial, and leaves the row as it was", async () => {
    const res = await runCancel(settledPartial);

    // The answer: the buyer is told the order already has a refund on it, rather than a 200 that
    // records a hand payout for the rest and asks the provider for the whole 500.00 again.
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0]?.[0]?.message).toBe(CANCEL_REFUSED_BY_REFUND_ON_RECORD);
    // The row: no refund status, no owed figure, and no provider refund attempted.
    expect(refundRecordWrites()).toHaveLength(0);
    expect(mockProcessRefund).not.toHaveBeenCalled();
  });

  it("cancels an order whose committed figure already covers it, because nothing is left to price", async () => {
    // The hand-settle row: 300.00 paid, the whole order committed to a refund, 200.00 of it
    // settled. The claim prices its remainder as the order total less the committed figure, so
    // the remainder is 0 and there is no hand payout to misprice - the cancel the buyer is
    // entitled to is not refused. This is the shape the guard was first written too wide for, and
    // the other side of the pair: the settled partial above must still refuse.
    const committedInFull = {
      ...paidCardOrder,
      total: 300,
      refundedMinor: 30000,
      refundSettledMinor: 20000,
      items: [{ productId: "p1", quantity: 1, price: 300 }],
    };

    const res = await runCancel(committedInFull);

    expect(res.status).toHaveBeenCalledWith(200);
    // The figure the provider is asked to move, pinned rather than the call: the order is 300.00,
    // 200.00 of it has settled, so 100.00 is outstanding. The total (300.00) would ask for money
    // the buyer already has back, and the claim's cap (0) would ask for nothing while 100.00 is
    // still owed.
    //
    // In the send's second argument, which is where it reads its options. This assertion used to
    // put `amountMinor` in the first argument - the order object - and that is the shape the call
    // itself had, so the case agreed with a call the send could not read and the request went out
    // for the order's total. The argument position is the fact being pinned, not only the figure.
    expect(mockProcessRefund).toHaveBeenCalledWith(
      expect.objectContaining({ total: 300 }),
      expect.objectContaining({ amountMinor: 10000 }),
    );
    // The cap the claim prices, read off the claim's own write rather than the record write that
    // follows it.
    const claimWrite = mdb.orders.updateMany.mock.calls
      .map((call: any[]) => call[0]?.data)
      .find((data: any) => data && data.status === "Cancelled");
    // 100.00, not 0: the commitment is 300.00, 200.00 of it settled, and the row carries no refund
    // status - so nothing is going to pay the other 100 and it reverts to owed. This is the same
    // figure the request above asks the provider for, which is what makes the record add up: 200
    // settled plus this 100 is the whole order.
    expect(claimWrite.refundOwedMinor).toBe(10000);
    // The record write then marks the whole order refunded, and that is only true because the
    // request above was the remainder: 200.00 already settled plus the 100.00 this send asks for
    // is the whole 300.00. The write records the order's total on purpose - the sum is what makes
    // it honest - so a request priced at the total would make this line a lie by 200.00.
    expect(refundRecordWrites()[0].refundStatus).toBe("refunded");
  });

  it("refuses a settled partial whose row still has the snapshot of the settlement", async () => {
    const res = await runCancel(
      { ...settledPartial, stateVersion: 2 },
      {
        projection: {
          version: 2,
          status: "Paid",
          deliveryStatus: "Ordered",
          moneyState: "partly_refunded",
          refundedMinor: 15000,
          paymentTerms: "prepaid",
          problemOpen: false,
          problemResolved: false,
          caseOpen: false,
          wasDelivered: false,
          // Required since the ending became its own field: a snapshot without it is refused
          // and the reader folds the log instead, which is what this case's second assertion
          // forbids. The fixture is a current snapshot, so it carries every required field.
          wasCancelled: false,
          committedMinor: null,
          // Required for the same reason `wasCancelled` is: a snapshot without it is refused, and
          // this case needs the snapshot to answer so the log is not folded instead.
          unattributedAt: null,
          unknownKinds: [],
        },
        events: [],
      },
    );

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0]?.[0]?.message).toBe(CANCEL_REFUSED_BY_REFUND_ON_RECORD);
    // The snapshot answered, so the log was not read.
    expect(mdb.order_events.findMany).not.toHaveBeenCalled();
    expect(refundRecordWrites()).toHaveLength(0);
  });

  it("refuses the amountless arm, where only the log says a refund settled", async () => {
    const res = await runCancel(
      { ...paidCardOrder, total: 80, items: [{ productId: "p1", quantity: 1, price: 80 }] },
      { events: [amountlessSettledEvent] },
    );

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0]?.[0]?.message).toBe(CANCEL_REFUSED_BY_REFUND_ON_RECORD);
    expect(refundRecordWrites()).toHaveLength(0);
    expect(mockProcessRefund).not.toHaveBeenCalled();
  });

  it("refuses a pending partial before the log is ever read", async () => {
    const res = await runCancel({ ...settledPartial, refundStatus: "pending" });

    // The existing guard, not the one this cut adds: a row that records its refund in the column
    // is refused first, which is the state the page already hides the button on.
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0]?.[0]?.message).toContain("already being refunded");
    expect(refundRecordWrites()).toHaveLength(0);
    expect(mdb.order_events.findMany).not.toHaveBeenCalled();
  });

  it("refuses a row whose money is already back in full, rather than asking for a zero refund", async () => {
    // The other end of the priced request: the settled figure covers the order, so there is
    // nothing to send. The provider is not asked for a refund of zero, and the row is not closed
    // by this door - the same refusal the settled partial gets, for the opposite reason.
    const settledInFull = {
      ...paidCardOrder,
      refundedMinor: 50000,
      refundSettledMinor: 50000,
    };

    const res = await runCancel(settledInFull);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0]?.[0]?.message).toBe(CANCEL_REFUSED_BY_REFUND_ON_RECORD);
    expect(mockProcessRefund).not.toHaveBeenCalled();
  });

  it("asks the provider for the whole order when nothing has come back", async () => {
    // The other side of the same figure: no settled money, so what is outstanding is the total.
    const res = await runCancel(paidCardOrder);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(mockProcessRefund).toHaveBeenCalledWith(
      expect.objectContaining({ total: 500 }),
      expect.objectContaining({
        amountMinor: 50000,
        // The promise, not the order: the key names what this send owes and what had settled when it
        // was made, the same pair the order log's refund_committed discriminator uses. A key naming
        // only the order made a second promise on one order a replay of the first at the provider.
        idempotencyKey: `pending-request:${ORDER_ID}:pi_1205:50000:0`,
      }),
    );
    // The two figures the send and the sweep price from have to be the same number at queue time:
    // the door sends `outstandingRefundMinor` and the sweep keys on the cap the claim wrote, so if
    // the door ever inherited or lowered a cap instead of writing this figure, the retry would key
    // on one amount and send another. Asserted here rather than assumed from the code.
    const claimWrite = mdb.orders.updateMany.mock.calls
      .map((call: any[]) => call[0]?.data)
      .find((data: any) => data && data.status === "Cancelled");
    expect(claimWrite.refundOwedMinor).toBe(50000);
  });

  // A total that does not read as money, and a provider payment on the row: the figure the send
  // would move is that total less what settled, so it prices at zero. The door refuses instead,
  // before the claim and the restock, because "nothing is outstanding" cannot tell a free order
  // from one whose total failed to read - and where a provider payment exists the difference is
  // money the shop is holding.
  it("refuses a paid order whose total did not read, before anything is claimed", async () => {
    const res = await runCancel({ ...paidCardOrder, total: null });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0]?.[0]?.message).toContain("total on this order does not price a refund");
    expect(mockProcessRefund).not.toHaveBeenCalled();
    // Before the claim: neither the row nor the stock was touched, so the order is exactly as it
    // was. (The one log read is the refund-on-record question above, which folds the log when the
    // row has no snapshot - it is not this guard's.)
    expect(mdb.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a zero total that still carries a provider payment, and says a person has to correct it", async () => {
    const res = await runCancel({ ...paidCardOrder, total: 0 });

    // Zero prices nothing, and this row has a payment intent, so the money that moved has to be
    // priced by a person rather than sent back as nothing.
    expect(res.status).toHaveBeenCalledWith(409);
    const message = res.json.mock.calls[0]?.[0]?.message;
    expect(message).toContain("total on this order does not price a refund");
    // The sentence names the shape that is actually on the row. It used to say the total "could not
    // be read" and tell the reader to "set the order's total": the total reads fine, it is zero, and
    // the reader here is the buyer, who cannot set a seller's field.
    expect(message).toContain("zero or less prices nothing");
    expect(message).toContain("A person has to correct the total");
    expect(message).not.toContain("Set the order's total");
    expect(mockProcessRefund).not.toHaveBeenCalled();
  });

  // A stored negative total: readable by the client, and it prices no refund. This is the shape the
  // arm is proved with rather than a NaN, because a row holding a NaN never loads - Prisma refuses the
  // conversion before any field reaches this code - so a fixture driving one proves what the mock
  // accepts, not what the door refuses. The other reachable shapes are a stored zero (the case above)
  // and a total that overflows in piastres, which the door now refuses before the send
  // (cancel-order.spec.ts drives 2e306 through it).
  it("refuses a total that prices no refund on a row that carries a provider payment", async () => {
    const res = await runCancel({ ...paidCardOrder, total: -250 });

    // The shape the guard is for: the figure the send would move is priced from this total, so on
    // a row with a payment intent the door refuses before the claim rather than cancelling with no
    // refund and keeping money the shop is holding.
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0]?.[0]?.message).toContain("total on this order does not price a refund");
    expect(mockProcessRefund).not.toHaveBeenCalled();
    expect(mdb.orders.updateMany).not.toHaveBeenCalled();
  });

  // A zero total is not evidence that nothing was charged. A card can be charged with no intent on
  // the record - that is the row the send's own no-paymentIntentId arm exists for - so the arm says
  // what it knows and hands the row to a person, with no cap because there is no figure to price.
  it("hands a zero-total order with no provider payment to a person, with no cap", async () => {
    const res = await runCancel({ ...paidCardOrder, total: 0, paymentIntentId: null });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(mockProcessRefund).not.toHaveBeenCalled();
    const write = refundRecordWrites()[0];
    expect(write.refundStatus).toBe("manual");
    expect(write.refundOwedMinor).toBeNull();
    expect(write.refundSettledBaseMinor).toBeNull();
    expect(write.refundedMinor).toBeUndefined();
    expect(write.refundNote).toContain("does not price a refund");
  });

  // The other side of that reading: a negative total is unreadable money, not a free order, so it
  // takes the same shape rather than being described as a total of zero.
  it("treats a negative total as money it cannot price, not as a free order", async () => {
    const res = await runCancel({ ...paidCardOrder, total: -50, paymentIntentId: null });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(mockProcessRefund).not.toHaveBeenCalled();
    const write = refundRecordWrites()[0];
    expect(write.refundStatus).toBe("manual");
    expect(write.refundOwedMinor).toBeNull();
    expect(write.refundNote).not.toContain("zero");
  });

  // The arm finding two is about. Every row here is Paid, so money was taken - in cash, or by a
  // card whose intent is not on the record. What it cannot do is price what is owed, because the
  // total does not read. The row goes to a person with no cap rather than reading as nothing owed.
  it("records a hand refund, with no cap, when the total prices no refund and no provider payment is on record", async () => {
    const res = await runCancel({ ...paidCardOrder, total: -250, paymentIntentId: null });

    expect(res.status).toHaveBeenCalledWith(200);
    // Nothing is sent: there is no intent to send against.
    expect(mockProcessRefund).not.toHaveBeenCalled();
    const write = refundRecordWrites()[0];
    expect(write.refundStatus).toBe("manual");
    // No cap, and the base cleared with it. A cap priced from a total that prices nothing is not a
    // figure the queue can show or a settle can send, and the total here is a stored negative - a
    // shape a row can actually carry, which a NaN is not: Prisma refuses to load a row whose total it
    // cannot convert, so no arm in this service ever receives one.
    expect(write.refundOwedMinor).toBeNull();
    expect(write.refundSettledBaseMinor).toBeNull();
    // Not a figure the priced arithmetic would have written into refundedMinor either: a total that
    // prices nothing is not a record of a reservation.
    expect(write.refundedMinor).toBeUndefined();
    expect(write.refundNote).toContain("priced from the payment record");
    // A person hears about it, which is the whole point of the status.
    expect(adminRefundAlerts()).toBeGreaterThan(0);
    // And the buyer reads the sentence about a person settling it, not the one that says nothing
    // was paid online.
    expect(res.json.mock.calls[0]?.[0]?.message).toContain("our team has been told and will review it");
    expect(res.json.mock.calls[0]?.[0]?.message).not.toContain("Nothing was paid online");
  });

  it("records the cash arm the same way when the total prices no refund", async () => {
    const res = await runCancel({
      ...paidCardOrder,
      paymentMethod: "Cash on Delivery",
      total: -250,
      paymentIntentId: null,
    });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(mockProcessRefund).not.toHaveBeenCalled();
    const write = refundRecordWrites()[0];
    expect(write.refundStatus).toBe("manual");
    expect(write.refundOwedMinor).toBeNull();
    // The reason a person acts on keeps the cash sentence and adds where the figure comes from.
    expect(write.refundNote).toContain("hand the cash back");
    expect(write.refundNote).toContain("priced from the payment record");
  });

  // The other side of the same arm: the total reads and no provider payment is on the record, so the
  // send answers "no provider" and the row goes to a person with a cap they can send. Nothing about
  // that path changes here - it is the arm the finding-two fix must not disturb.
  it("prices the cap from the total when it reads and no provider payment is on record", async () => {
    mockProcessRefund.mockResolvedValueOnce({
      refunded: false,
      pending: false,
      manual: true,
      manualReason: "no-provider",
      message: "No paymentIntentId on record — process refund manually in Stripe dashboard.",
    });
    const res = await runCancel({ ...paidCardOrder, paymentIntentId: null });

    expect(res.status).toHaveBeenCalledWith(200);
    // The figure it asked with is the whole order: there is no intent, so the send returns before
    // reaching a provider, and the row below records what a person has to pay.
    expect(mockProcessRefund).toHaveBeenCalledWith(
      expect.objectContaining({ total: 500 }),
      expect.objectContaining({ amountMinor: 50000 }),
    );
    const write = refundRecordWrites()[0];
    expect(write.refundStatus).toBe("manual");
    expect(write.refundOwedMinor).toBe(50000);
    expect(write.refundedMinor).toBe(50000);
    expect(adminRefundAlerts()).toBeGreaterThan(0);
  });

  // The fact the buyer's failure sentence needs, and the reason it is a column rather than a
  // reading of the note: the note is prose, and `refundFailed` on the buyer's page could only be
  // chosen from a CASE's refundStatus - so this door, which makes the provider call with no case
  // behind it, left the buyer reading only that the money was owed.
  //
  // The refused SEND: the provider was asked to send this refund and answered that it will not. The
  // attempt was made and answered, so the row is a hand refund with the stamp, and the provider is
  // not asked again - a received refusal cannot be changed by asking.
  it("records a refused send as a hand refund, and does not ask the provider again", async () => {
    mockProcessRefund.mockRejectedValueOnce(
      Object.assign(new Error("Stripe answered refund failed for order " + ORDER_ID + "; the money was not returned."), {
        providerRefusal: "failed",
      }),
    );
    const res = await runCancel(paidCardOrder);

    // Not a 502 and not an undo: the buyer's cancellation stands, and the money is owed by hand.
    expect(res.status).toHaveBeenCalledWith(200);
    const write = refundRecordWrites()[0];
    expect(write.refundStatus).toBe("manual");
    expect(write.refundProviderRefusedAt).toBeInstanceOf(Date);
    expect(write.refundOwedMinor).toBe(50000);
    // The recovery check is the instrument for a lost answer, and this is an answer.
    expect(mockRefundAlreadyIssued).not.toHaveBeenCalled();
    // No write puts the order back: the one cancellation the buyer was told about is the one that
    // stands, and the row records a hand refund against it.
    const reverted = mdb.orders.updateMany.mock.calls
      .map((call: any[]) => call[0]?.data)
      .filter((data: any) => data && data.status && data.status !== "Cancelled");
    expect(reverted).toEqual([]);
    // The person who has to send it hears the refusal's own words, not a generic "needs settling".
    const alert = mdb.notifications.create.mock.calls
      .map((call: any[]) => call[0]?.data)
      .find((data: any) => data?.title === "Cancelled order refund needs manual settling");
    expect(alert.message).toContain(PROVIDER_REFUSED_SEND_NOTE);
  });

  // The other half of the same distinction, and the case that reds on the old shared reason: a
  // refused CHECK is not a refused send. `provider-unreadable-permanent` is the pre-flight
  // `refunds.list` read
  // failing permanently - nothing was asked to be sent - so the row is a hand refund that says the
  // check was refused, and it carries no stamp. The stamp means an attempt was made and answered,
  // and it is what lets the buyer be told one was.
  it("records a refused check as a hand refund of its own, with no refusal stamp", async () => {
    const refusedCheck =
      "The payment provider refused the refund-state check (a permanent failure, not an outage), so nobody can say whether a refund already exists for this order. Check the provider's dashboard before sending anything: if a refund is already there, paying by hand pays the buyer twice.";
    mockProcessRefund.mockResolvedValueOnce({
      refunded: false,
      pending: false,
      manual: true,
      manualReason: "provider-unreadable-permanent",
      message: refusedCheck,
    });
    const res = await runCancel(paidCardOrder);

    expect(res.status).toHaveBeenCalledWith(200);
    const write = refundRecordWrites()[0];
    expect(write.refundStatus).toBe("manual");
    expect(write.refundProviderRefusedAt).toBeNull();
    const alert = mdb.notifications.create.mock.calls
      .map((call: any[]) => call[0]?.data)
      .find((data: any) => data?.title === "Cancelled order refund needs manual settling");
    expect(alert.message).toContain(refusedCheck);
    // Two manual outcomes, two sentences: the one that says an attempt failed belongs to the send.
    expect(alert.message).not.toContain(PROVIDER_REFUSED_SEND_NOTE);
  });

  // The other side, and the reason the condition is the provider's answer rather than the
  // outcome: `no-provider` is the same `manual` row with nothing to ask, so a sentence claiming
  // an automatic attempt was made and failed would be false on it - the cash constraint in the
  // same words, on the card-shaped row.
  it("records no refusal when there was no provider to ask", async () => {
    mockProcessRefund.mockResolvedValueOnce({
      refunded: false,
      pending: false,
      manual: true,
      manualReason: "no-provider",
      message: "No paymentIntentId on record - process refund manually in Stripe dashboard.",
    });
    const res = await runCancel({ ...paidCardOrder, paymentIntentId: null });

    expect(res.status).toHaveBeenCalledWith(200);
    const write = refundRecordWrites()[0];
    expect(write.refundStatus).toBe("manual");
    expect(write.refundProviderRefusedAt).toBeNull();
  });

  it("still cancels an order with no refund on it at all", async () => {
    const res = await runCancel(paidCardOrder, {
      events: [{ seq: 1, kind: "receipt_confirmed", actorType: "buyer", at: new Date(), data: null }],
    });

    // The control, and the one case that fails if the predicate is inverted or widened to "any
    // order at all": the ordinary cancel goes through, and the row records the refund it queues.
    expect(res.status).toHaveBeenCalledWith(200);
    expect(mockProcessRefund).toHaveBeenCalled();
    const write = refundRecordWrites()[0];
    expect(write.refundStatus).toBe("refunded");
    // The figure is not in the record write any more: the settled arm raises the column with the
    // money that moved instead of assigning the total, so the whole order is asserted where it is
    // written - a raise on a row that carries nothing, or an increment on a row that carries part.
    expect(write.refundedMinor).toBeUndefined();
    const figure = mdb.orders.updateMany.mock.calls
      .map((call: any[]) => call[0]?.data)
      .filter((data: any) => data && data.status === undefined && "refundedMinor" in data)
      .pop()?.refundedMinor;
    expect(typeof figure === "number" ? figure : figure?.increment).toBe(orderTotalMinor(paidCardOrder.total));
  });
});
