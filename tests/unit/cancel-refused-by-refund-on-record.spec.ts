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
  client.$transaction = (fn: any) => fn(client);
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
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: (...a: any[]) => mockProcessRefund(...a),
  refundAlreadyIssued: jest.fn(),
  refundStateAtProvider: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import { cancelOrder } from "../../apps/order-service/src/controllers/order/orders";
import { CANCEL_REFUSED_BY_REFUND_ON_RECORD } from "../../apps/order-service/src/utils/order-cancel-refund-on-record";
import { orderTotalMinor } from "../../apps/order-service/src/utils/order-refund-record";
import { refundLineFor, HAND_REFUND_OWED_SENTENCE } from "@packages/utils/refund-copy";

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
    // The cap the claim prices is 0: the whole order was already committed, so there is no hand
    // payout left to get wrong, and the sweep has nothing to send. This is the figure the
    // narrowing is about, read off the claim's own write rather than the record write that
    // follows it.
    const claimWrite = mdb.orders.updateMany.mock.calls
      .map((call: any[]) => call[0]?.data)
      .find((data: any) => data && data.status === "Cancelled");
    expect(claimWrite.refundOwedMinor).toBe(0);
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
      expect.objectContaining({ amountMinor: 50000 }),
    );
  });

  // A total that does not read as money, and a provider payment on the row: the figure the send
  // would move is that total less what settled, so it prices at zero. The door refuses instead,
  // before the claim and the restock, because "nothing is outstanding" cannot tell a free order
  // from one whose total failed to read - and where a provider payment exists the difference is
  // money the shop is holding.
  it("refuses a paid order whose total did not read, before anything is claimed", async () => {
    const res = await runCancel({ ...paidCardOrder, total: null });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0]?.[0]?.message).toContain("total on this order could not be read");
    expect(mockProcessRefund).not.toHaveBeenCalled();
    // Before the claim: neither the row nor the stock was touched, so the order is exactly as it
    // was. (The one log read is the refund-on-record question above, which folds the log when the
    // row has no snapshot - it is not this guard's.)
    expect(mdb.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a zero total that still carries a provider payment", async () => {
    const res = await runCancel({ ...paidCardOrder, total: 0 });

    // Zero is not a readable total either: it is what an absent one reads as, and this row has a
    // payment intent, so a person has to say what was charged.
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0]?.[0]?.message).toContain("total on this order could not be read");
    expect(mockProcessRefund).not.toHaveBeenCalled();
  });

  it("cancels a zero-total order with no provider payment and keeps recording the debt", async () => {
    const res = await runCancel({ ...paidCardOrder, total: 0, paymentIntentId: null });

    // The refusal is about the amount and only where an intent exists. A row with no provider
    // payment keeps recording exactly what it recorded before that refusal existed: the cancel
    // goes through, and a paid row still records "manual" so the hand payout stays in front of a
    // person. Treating an unreadable total as "nothing to refund" here would delete a debt record.
    expect(res.status).toHaveBeenCalledWith(200);
    expect(refundRecordWrites()[0].refundStatus).toBe("manual");
  });

  it("keeps a cash debt on a cash-on-delivery row whose total does not read", async () => {
    const res = await runCancel({
      ...paidCardOrder,
      paymentMethod: "Cash on Delivery",
      total: null,
      paymentIntentId: null,
    });

    // The regression this refusal introduced: the arm sat ahead of the cash arm in the status
    // expression, so a COD row whose cash was collected recorded null - the debt gone from the
    // queue and from every screen that reads the column - and the buyer was told nothing was
    // charged, which for cash is true of the provider and false of the money.
    expect(res.status).toHaveBeenCalledWith(200);
    const write = refundRecordWrites()[0];
    expect(write.refundStatus).toBe("manual");
    // And the sentence that state shows is the hand-refund one, not the "nothing was charged"
    // sentence this cut used to write.
    expect(refundLineFor("manual")).toBe(HAND_REFUND_OWED_SENTENCE);
    expect(HAND_REFUND_OWED_SENTENCE).toContain("still owed");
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
    // The whole order is the commitment, priced by the function that owns the conversion.
    expect(write.refundedMinor).toBe(orderTotalMinor(paidCardOrder.total));
  });
});
