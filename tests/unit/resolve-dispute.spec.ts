// The seller is a party to a delivery dispute, so only an admin can decide it.
const { resetRawCommandDoubles } = require("../helpers/raw-command");

jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => {
  const client: any = {
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
    order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    orders: { findUnique: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
    order_items: { findMany: jest.fn() },
    products: { updateMany: jest.fn() },
    coupon_redemptions: { findMany: jest.fn(), deleteMany: jest.fn() },
    coupon_user_usage: { updateMany: jest.fn() },
    discount_codes: { updateMany: jest.fn() },
    notifications: { create: jest.fn() },
    users: { findFirst: jest.fn() },
    // The cancel-refund resolution asks whether a decided case still stands against the money
    // moving, on the transaction client it writes with (order-cancel-decision.ts). Nothing
    // decided here, which is what every case in this file is about.
    order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn().mockResolvedValue([]) },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  // The cancel path claims the order and restocks in one transaction; the mock
  // runs the callback against the same client so the calls stay inspectable.
  client.$transaction = (fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(client));
  return { __esModule: true, default: client };
});
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  tellBuyerAboutTheRefund: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error { couponCode = ""; orderId = ""; reason = "cap"; },
}));

// The ledger writer, stubbed the way the other sync sites are: the case here is
// that the route reaches it with the event id that makes a retry settle instead
// of writing a second reversal.
const mockSyncLedger = jest.fn(async (..._args: unknown[]) => ({ dropped: null }));
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerQuietly: jest.fn(),
  syncSellerLedgerInTransaction: (...a: any[]) => mockSyncLedger(...a),
}));

const mockProcessRefund = jest.fn();
const mockRefundAlreadyIssued = jest.fn();
const mockRefundState = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: (...a: any[]) => mockProcessRefund(...a),
  refundAlreadyIssued: (...a: any[]) => mockRefundAlreadyIssued(...a),
  refundStateAtProvider: (...a: any[]) => mockRefundState(...a),
}));

import prisma from "@packages/libs/prisma";
import {
  resolveDeliveryDispute,
  PROVIDER_REFUSED_SEND_NOTE,
  REFUND_QUEUE_LISTED_STATUSES,
} from "../../apps/order-service/src/controllers/order/orders";
import { MANUAL_REFUND_PROMISE_BUYER, REFUND_WAITING_TIME } from "../../apps/order-service/src/utils/buyer-refund-copy";
import { HAND_REFUND_OWED_SENTENCE } from "../../packages/utils/refund-copy";
import { refundLine } from "../../apps/user-ui/src/shared/refund-status";
import { UNVERIFIED_REFUND_NOTE, raiseRefundedMinorToTotal } from "../../apps/order-service/src/utils/order-refund-record";

const db = prisma as any;

// The refund record is written pinned to the figures it was priced from (row 1597).
// The cancellation claim writes the order's status in the same table, so the record
// write is the one whose data carries a refund status and no order status.
const refundRecordWrites = () =>
  db.orders.updateMany.mock.calls.filter(
    (call: any[]) => call[0]?.data && "refundStatus" in call[0].data && call[0].data.status === undefined,
  );
// The refund columns this door writes, and nothing else.
//
// The write now goes through the order-event writer, so its `data` also carries the fold's own
// bookkeeping (`stateProjection`, `lastEventAt`) that the log append is what earns. Those are the
// writer's, not this door's record: a case here is about the refund fields, and a whole-object
// comparison would red on the writer's fields rather than on the fact it names. Absence still
// shows, which is what the arm that omits `refundedMinor` asserts.
const REFUND_RECORD_KEYS = [
  "refundStatus",
  "refundedMinor",
  "refundNote",
  "refundOwedMinor",
  "refundOwedSource",
  "refundSettledBaseMinor",
  "refundProviderState",
  "refundProviderReadAt",
  "refundProviderRefusedAt",
  "refundRefusalKind",
] as const;
const refundRecordData = () => {
  const writes = refundRecordWrites();
  const data = writes[writes.length - 1]?.[0]?.data;
  if (!data) return data;
  return Object.fromEntries(
    REFUND_RECORD_KEYS.filter((key) => key in data).map((key) => [key, data[key]]),
  );
};

// The raise's write, which is where the figure and the marker land on the settled arm. The record
// above is the door's own statement; since the settled arm hands the column to
// `raiseRefundedMinorToTotal`, the two are separate statements in one transaction, so a case about
// the figure has to read the statement that carries it.
const raiseWriteData = () =>
  db.orders.updateMany.mock.calls
    .map((call: any[]) => call[0]?.data)
    .filter((data: any) => data && "refundSettledMovements" in data)
    .pop();

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const disputed = {
  id: "o1",
  userId: "buyer-1",
  status: "Pending",
  paymentMethod: "Cash on Delivery",
  deliveryStatus: "Delivered",
  deliveryDisputedAt: new Date(),
  shop: { sellerId: "seller-1" },
};

const run = async (resolution: any, order: any = disputed) => {
  db.orders.findUnique.mockResolvedValue(order);
  const res = makeRes();
  const next = jest.fn();
  await resolveDeliveryDispute(
    { params: { orderId: "o1" }, body: { resolution }, user: { id: "admin-1" } } as any,
    res,
    next,
  );
  return { res, next };
};

beforeEach(() => {
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
  // A fresh version double each case, and it is the VERSIONLESS one: this suite's `orders.findUnique`
  // returns a fixture with no `stateVersion`, so every append computes version 1 and a double that
  // climbs would answer 2 on the second write and be refused as a duplicate seq. This door appends
  // twice on a resolved refund - `dispute_resolved` and the movement - which is exactly the shape
  // that double is documented for.
  db.$runCommandRaw = require("../helpers/raw-command").versionlessRawCommandDouble();
  jest.clearAllMocks();
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.order_items.findMany.mockResolvedValue([{ productId: "p1", quantity: 2 }]);
  db.products.updateMany.mockResolvedValue({ count: 1 });
  db.coupon_redemptions.findMany.mockResolvedValue([{ id: "redemption-1", couponId: "coupon-1" }]);
  db.coupon_redemptions.deleteMany.mockResolvedValue({ count: 1 });
  db.coupon_user_usage.updateMany.mockResolvedValue({ count: 1 });
  db.discount_codes.updateMany.mockResolvedValue({ count: 1 });
  db.orders.update.mockResolvedValue({});
  mockProcessRefund.mockResolvedValue({ refunded: true, message: "ok" });
  mockRefundAlreadyIssued.mockResolvedValue(false);
  // What the provider holds for the order, when the refund call itself threw.
  mockRefundState.mockResolvedValue("none");
});

describe("resolveDeliveryDispute", () => {
  it("prices a row stored as COD as a manual refund, not a provider one", async () => {
    // Row 2561, the second half. The gate above now accepts a row spelled "COD", and this is the
    // write that row reaches: the cash is with the seller, so the refund is sent by hand. Priced
    // by string equality it fell to the provider arm instead - a refund the provider will never
    // send, queued as if it were waiting on one.
    await run("cancel-refund", { ...disputed, status: "Paid", total: 250, paymentMethod: "COD" });

    // The claim's own write carries the price, the way the sibling case above reads it.
    const data = db.orders.updateMany.mock.calls[0][0].data;
    expect(data).toMatchObject({ status: "Cancelled", refundStatus: "manual" });
    expect(String(data.refundNote)).toMatch(/cash on delivery/i);
  });

  it("sends a card order's refund through the provider, and never through the manual arm as well", async () => {
    // The resolution routes by method, and the two arms are one `if` apart rather than two calls:
    // a card order takes `processRefund` and the manual arm is not reached at all. That exclusivity
    // is the no-double-refund guarantee. A rewrite that split the `if` into two statements would
    // refund a card order once by the provider and once by hand, and the second write is what this
    // case reads for.
    mockProcessRefund.mockResolvedValue({ refunded: true, pending: false, message: "issued" });
    await run("cancel-refund", {
      ...disputed,
      status: "Paid",
      total: 250,
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
    });

    expect(mockProcessRefund).toHaveBeenCalledTimes(1);
    const writes = refundRecordWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0][0].data.refundStatus).toBe("refunded");
    // Nothing on this row says a person is settling it, because no hand refund was ever asked for.
    expect(writes.some((call: any[]) => call[0]?.data?.refundStatus === "manual")).toBe(false);
    expect(
      db.notifications.create.mock.calls.some((call: any[]) =>
        /manual settling/i.test(String(call[0]?.data?.title)),
      ),
    ).toBe(false);
  });

  it("puts a row with no payment method recorded on the manual arm, with a person told", async () => {
    // The report gate accepts any pending delivered order, so a row whose method the checkout never
    // wrote can open a dispute. Its method is not cash, so the provider arm is the one that runs -
    // and a refund with no method to send is what the manual arm is for: the provider answers that
    // it cannot send it, the row records `manual`, and an admin is told to settle it by hand.
    mockProcessRefund.mockResolvedValue({
      refunded: false,
      pending: false,
      manualReason: "no-provider",
      message: "No payment to refund.",
    });
    db.users.findFirst.mockResolvedValue({ id: "admin-1" });
    await run("cancel-refund", { ...disputed, status: "Paid", total: 250, paymentMethod: undefined });

    expect(mockProcessRefund).toHaveBeenCalledTimes(1);
    expect(refundRecordData().refundStatus).toBe("manual");
    expect(
      db.notifications.create.mock.calls.some((call: any[]) =>
        /manual settling/i.test(String(call[0]?.data?.title)),
      ),
    ).toBe(true);
  });

  it("does not tell the person sending the refund that the cash is with the seller", async () => {
    // The note used to read "Cash on delivery: the cash is with the seller, so the refund has to be
    // sent by hand." The three facts behind it are the method, the shop's own mark that the parcel
    // was delivered, and the buyer's report of a problem - cash on delivery has no provider, and no
    // column records a collection. So the sentence named money that nothing here establishes, on the
    // one screen a person reads while deciding whether to pay it back.
    await run("cancel-refund", { ...disputed, status: "Paid", total: 250, paymentMethod: "COD" });

    const note = String(db.orders.updateMany.mock.calls[0][0].data.refundNote);
    expect(note).not.toMatch(/cash is with the seller/i);
    // What it says instead: whose mark it was, and what to do about it.
    expect(note).toMatch(/the shop marked the parcel delivered/i);
    expect(note).toMatch(/check with the shop/i);
  });

  it("dates the remittance when the row records the courier's cash", async () => {
    // `cashRemittedAt` is a column on the order, written by `recordCashRemittance` when the courier's
    // cash reached the platform, and this route fetches the order whole. So "the cash is not recorded
    // as collected" is false on a row that records it: the note and the notice both read the column.
    await run("cancel-refund", {
      ...disputed,
      status: "Paid",
      total: 250,
      paymentMethod: "COD",
      cashRemittedAt: new Date("2026-12-28T21:00:00Z"),
    });

    const note = String(db.orders.updateMany.mock.calls[0][0].data.refundNote);
    expect(note).toMatch(/recorded on/i);
    expect(note).not.toMatch(/not recorded as collected/i);
    // The attribution and the instruction stay in this arm too: they are what the person acts on.
    expect(note).toMatch(/the shop marked the parcel delivered/i);
    expect(note).toMatch(/check with the shop/i);

    // The two readers get different sentences, which is the ruling: the seller's ledger is gated on
    // this same column, so the date tells them nothing they cannot see and they are who checks with
    // the courier; the buyer's copy carries no date, because the column is staff-only and a date in a
    // refund notice reads as progress on a refund that has not been sent.
    // Typed, because the mock is `any` and an untyped array leaves the two `find` callbacks below
    // without a parameter type under tests/tsconfig.specs.json's noImplicitAny - which jest never
    // compiles, so the suites stay green while the spec type-check is red.
    type Notice = { receiver: string; message: string };
    const sent: Notice[] = db.notifications.create.mock.calls.map((call: any) => ({
      receiver: String(call[0]?.data?.receiverId),
      message: String(call[0]?.data?.message),
    }));
    const seller = sent.find((entry: Notice) => entry.receiver === "seller-1");
    const buyer = sent.find((entry: Notice) => entry.receiver === "buyer-1");
    expect(buyer && seller).toBeTruthy();
    expect(seller!.message).toMatch(/recorded on/i);
    expect(seller!.message).toMatch(/the refund has to be sent by hand/i);
    expect(buyer!.message).not.toMatch(/recorded on/i);
    expect(buyer!.message).not.toMatch(/not recorded as collected/i);
    expect(buyer!.message).toMatch(/the refund has to be sent by hand/i);
  });

  it("says the cash is not recorded when the row records no remittance", async () => {
    await run("cancel-refund", { ...disputed, status: "Paid", total: 250, paymentMethod: "COD", cashRemittedAt: null });

    const note = String(db.orders.updateMany.mock.calls[0][0].data.refundNote);
    expect(note).toMatch(/not recorded as collected/i);
    expect(note).not.toMatch(/recorded on/i);
  });

  it("prices a card row as a provider refund, with the note that says so", async () => {
    // The other side of the same write, so the arm cannot pass by answering "manual" to
    // everything: a card refund does go back through the provider.
    await run("cancel-refund", { ...disputed, status: "Paid", total: 250, paymentMethod: "Credit Card" });

    const data = db.orders.updateMany.mock.calls[0][0].data;
    expect(data).toMatchObject({ status: "Cancelled", refundStatus: "pending" });
    expect(String(data.refundNote)).toMatch(/payment provider/i);
  });

  it("writes no figure on a row committed past its total, and still records the refund", async () => {
    // A case recorded what the provider actually paid, so the column sits above the order's total:
    // 350.00 committed on a 300.00 order. There is nothing left to commit, and writing the total
    // here would cut the column down to it - the seller's net revenue then reading higher than the
    // money that went back. The rest of the record still lands, so the refund is recorded; this
    // row's status becomes "refunded", which is not one of the queue's listed statuses, so the
    // status arm does not list it.
    const { res } = await run("cancel-refund", {
      ...disputed,
      status: "Paid",
      total: 300,
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_over_committed",
      refundedMinor: 35_000,
      refundSettledMinor: 25_000,
    });

    expect(res.status).toHaveBeenCalledWith(200);
    const data = refundRecordData();
    expect(data).toBeDefined();
    expect(data).not.toHaveProperty("refundedMinor");
    expect(data.refundStatus).toBe("refunded");
  });

  it("still writes the total on a row that has not been committed past it", async () => {
    // The control, and the reason the omission above is a condition rather than a deletion: on a
    // row with 100.00 of a 300.00 order committed, this record is what commits the rest.
    const { res } = await run("cancel-refund", {
      ...disputed,
      status: "Paid",
      total: 300,
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_part_committed",
      refundedMinor: 10_000,
      refundSettledMinor: 0,
    });

    expect(res.status).toHaveBeenCalledWith(200);
    const data = refundRecordData();
    expect(data).toBeDefined();
    // The figure is the raise's statement now, not the record's: the settled arm hands the column to
    // `raiseRefundedMinorToTotal` so that the column, the marker and the log are one write. On a row
    // holding 100.00 of 300.00 the raise adds the 200.00 this record used to assign.
    expect(data).not.toHaveProperty("refundedMinor");
    expect(data.refundStatus).toBe("refunded");
    expect(raiseWriteData().refundedMinor).toEqual({ increment: 20_000 });
  });

  it("pays the seller when the admin rules the delivery stood", async () => {
    const { res } = await run("delivered");

    expect(db.orders.updateMany.mock.calls[0][0].data).toMatchObject({
      status: "Paid",
      deliveryDisputedAt: null,
    });
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("tells nobody the refund happened when the write that records it failed", async () => {
    // The refund-status write rejects. The record still says what it said before,
    // so neither party may be told the money came back - and neither may be told
    // nothing was paid, which is the opposite lie when the provider did issue the
    // refund. "A person has to record this" is the only sentence true in both
    // directions, which is what the admin alert is for.
    db.users.findFirst.mockResolvedValue({ id: "admin-1" });
    // The record write is the only orders.updateMany here that carries no order
    // status: the claim writes one.
    db.orders.updateMany.mockImplementation(async ({ data }: any) =>
      data?.status === undefined ? Promise.reject(new Error("mongo went away")) : { count: 1 },
    );

    const { res } = await run("cancel-refund", {
      ...disputed,
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
    });

    expect(res.status).toHaveBeenCalledWith(200);
    const notices = db.notifications.create.mock.calls.map((call: any[]) => call[0].data);
    const buyer = notices.find((data: any) => data.receiverId === "buyer-1");
    const seller = notices.find((data: any) => data.receiverId === "seller-1");
    expect(buyer).toBeDefined();
    expect(seller).toBeDefined();
    for (const notice of [buyer, seller]) {
      // Not "the money came back"...
      expect(notice.message).not.toMatch(/payment was refunded|has been issued/);
      // ...and not the opposite lie either.
      expect(notice.message).not.toMatch(/nothing was paid|no payment was taken/i);
      // Positive, not only two negatives: the sentence that is true in both
      // directions has to be the one that is there. A reworded claim ("the refund
      // was processed by the payment provider") passes both negatives above.
      expect(notice.message).toMatch(/a person has to check it and record it/);
    }
    const admin = notices.find((data: any) => data.receiverId === "admin-1");
    // Pinned, not /refund/: an admin notice that the refund went through would
    // pass a loose match.
    expect(admin?.title ?? "").toMatch(/could not be recorded/);
    // The answer is read by the API, not only by the two people: it must not
    // report a refund status the record does not carry.
    const body = res.json.mock.calls[0][0];
    expect(body.refundStatus).toBeUndefined();
  });

  it("cancels with a manual refund when the admin rules for the buyer", async () => {
    // A paid order: the cash was collected, so a person does owe it back.
    await run("cancel-refund", { ...disputed, status: "Paid", total: 250 });

    expect(db.orders.updateMany.mock.calls[0][0].data).toMatchObject({
      status: "Cancelled",
      refundStatus: "manual",
      deliveryDisputedAt: null,
    });
  });

  it("writes the hand-back obligation on a delivered cash order whose buyer never confirmed", async () => {
    // ORD-1003, measured at 0cf2f001: a cash on delivery order the seller delivered, the buyer
    // reported a problem with, and an admin resolved as cancel-refund. The buyer was told "the cash
    // refund has to be sent by hand" and every refund column was written null - a null status is on
    // no queue, so the obligation the sentence promised existed only in a notification nobody reads
    // again.
    //
    // The sentence this case replaces read the Pending status as proof the cash was never collected.
    // It is true of the buyer's own cancel and false here: `disputeDelivery` refuses unless the parcel
    // is Delivered, the order is cash on delivery, and the status is Pending, so a disputed cash row
    // at Pending is one the shop marked delivered and the buyer never confirmed. That is the mark, not
    // a collection - the note below says which of the two it is.
    await run("cancel-refund", { ...disputed, total: 250 });

    const data = db.orders.updateMany.mock.calls[0][0].data;
    expect(data.status).toBe("Cancelled");
    expect(data.deliveryDisputedAt).toBe(null);
    expect(data).toMatchObject({
      refundStatus: "manual",
      refundOwedMinor: 250_00,
      refundOwedSource: "cap",
      refundSettledBaseMinor: 0,
    });
    // The note names the method and the shop's mark, and does not claim a collection; the case above
    // pins the sentence itself.
    expect(String(data.refundNote)).toMatch(/cash on delivery/i);
    // The queue's own list, imported rather than retyped: the obligation is on a queue, which is the
    // half the buyer's sentence never had.
    expect(REFUND_QUEUE_LISTED_STATUSES).toContain(data.refundStatus);
  });

  it("writes no refund on a cash order whose delivery column does not say it arrived", async () => {
    // The fail-closed half, kept: the route can only reach a row with a dispute stamp, and the stamp
    // implies the parcel was delivered - but this pass does not infer the delivery from the stamp.
    // A row whose delivery column says anything else is not a row it can say was paid for, so nothing
    // is priced and nothing is queued.
    await run("cancel-refund", { ...disputed, deliveryStatus: "Out for Delivery" });

    const data = db.orders.updateMany.mock.calls[0][0].data;
    expect(data.status).toBe("Cancelled");
    expect("refundStatus" in data).toBe(false);
    expect("refundOwedMinor" in data).toBe(false);
    expect("refundNote" in data).toBe(false);
  });

  it("still writes the refund on a paid order, so the guard does not stop every cancel", async () => {
    await run("cancel-refund", { ...disputed, status: "Paid", total: 250 });

    const data = db.orders.updateMany.mock.calls[0][0].data;
    expect(data.refundStatus).toBe("manual");
    expect(data.refundOwedMinor).toBe(250_00);
    expect(data.refundNote).toMatch(/cash on delivery/i);
  });

  it("marks the row unverified, with its event, when the refund call is lost and the probe cannot read the provider", async () => {
    // The send threw with no marker - a timeout is not a refusal - and the probe that follows threw
    // too, so `paidOut` stays "unknown". The row used to be left `pending` with nothing appended: a
    // refund the provider may be holding, reading the sweep's retry word, and no event to date the
    // doubt. The state is `unverified` and its event commits with it.
    mockProcessRefund.mockRejectedValue(new Error("provider timeout"));
    mockRefundState.mockRejectedValue(new Error("provider timeout"));
    // Two appends on one request now - the cancel's own event and this one - and the row these
    // fixtures hand the writer carries no version, so the double that answers a number from a store
    // refuses the second. This is the double for a row with no version, answering 1 every time.
    db.$runCommandRaw = require("../helpers/raw-command").versionlessRawCommandDouble();

    const { res } = await run("cancel-refund", {
      ...disputed,
      status: "Paid",
      total: 250,
      paymentMethod: "Credit Card",
    });
    expect(res.status).toHaveBeenCalledWith(200);

    const unverifiedWrites = db.orders.updateMany.mock.calls.filter(
      (call: any) => call[0]?.data?.refundStatus === "unverified",
    );
    expect(unverifiedWrites).toHaveLength(1);
    expect(unverifiedWrites[0][0].data.refundNote).toBe(UNVERIFIED_REFUND_NOTE);

    const appended = db.order_events.create.mock.calls.map((c: any) => c[0]?.data ?? c[0]);
    const marked = appended.filter((e: any) => e?.kind === "refund_unverified");
    expect(marked).toHaveLength(1);
    expect(marked[0].data.amountMinor).toBe(250_00);
    // The key carries the discriminator, with the position this fact was recorded at.
    expect(marked[0].idempotencyKey).toContain("refund_unverified:o1:dispute-refund-unverified");
  });

  it("leaves the row pending when the probe answered that the provider has no refund for it", async () => {
    // The other half of the arm: a probe that answered is an answer. `none` means the provider
    // definitely holds no refund, so there is no doubt to date and the row keeps the sweep's retry
    // word. Without this case the transition above could be firing on every throw.
    mockProcessRefund.mockRejectedValue(new Error("provider timeout"));
    mockRefundState.mockResolvedValue("none");

    await run("cancel-refund", {
      ...disputed,
      status: "Paid",
      total: 250,
      paymentMethod: "Credit Card",
    });

    expect(
      db.orders.updateMany.mock.calls.filter((call: any) => call[0]?.data?.refundStatus === "unverified"),
    ).toHaveLength(0);
    const appended = db.order_events.create.mock.calls.map((c: any) => c[0]?.data ?? c[0]);
    expect(appended.filter((e: any) => e?.kind === "refund_unverified")).toHaveLength(0);
  });

  it("writes no cap it could not price, and says a person has to price it", async () => {
    // `Math.max(0, NaN)` is NaN, and NaN in this column reads as "nothing owed" to every
    // consumer (`Number(refundOwedMinor ?? 0) > 0` is false). So an order whose total could
    // not be read silently claimed the buyer was owed nothing back. The figure is left empty
    // rather than filled with a number nobody computed, and the note says a person prices it.
    // No source is stamped without a figure to prove - the invariant
    // refund-owed-source-writes.spec.ts counts - so the source is absent rather than "person".
    await run("cancel-refund", { ...disputed, status: "Paid", total: null });

    const data = db.orders.updateMany.mock.calls[0][0].data;
    expect(data.refundStatus).toBe("manual");
    expect("refundOwedMinor" in data).toBe(false);
    expect("refundOwedSource" in data).toBe(false);
    expect(String(data.refundNote)).toMatch(/could not be read/i);
    // And the sentence that status selects for the buyer. This path attempts no automatic refund -
    // there is no card payment to reverse, which is what the note says in words - so the line may
    // not open by claiming one did not go through.
    const line = refundLine(data.refundStatus);
    expect(line).toBe(HAND_REFUND_OWED_SENTENCE);
    expect(line).not.toMatch(/did not go through/i);
  });

  it("tells both the buyer and the seller", async () => {
    await run("delivered");

    const receivers = db.notifications.create.mock.calls.map((c: any) => c[0].data.receiverId);
    expect(receivers).toEqual(["buyer-1", "seller-1"]);
  });

  it("refuses to cancel-refund an order whose money a case is holding", async () => {
    // A delivery dispute and a case can be open on one order at once. Refunding
    // the dispute here would pay the buyer outside the case's key, and the case
    // could then never be decided: its cap would see the full total refunded and
    // the order would stay frozen behind it.
    const { res } = await run("cancel-refund", {
      ...disputed,
      fundsFrozenAt: new Date(),
      openCaseId: "case-1",
    });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("case is open") }),
    );
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(mockProcessRefund).not.toHaveBeenCalled();
  });

  it("refuses a dispute refund when a refund already exists and leaves that record untouched", async () => {
    const order = {
      ...disputed,
      status: "Paid",
      refundStatus: "pending",
      refundOwedMinor: 12_500,
      refundNote: "provider refund is still settling",
    };
    db.orders.findUnique.mockResolvedValue(order);
    // Model the database's unset-field predicate at the claim boundary. If the
    // route stops requiring an empty refund record, this update succeeds and
    // the request will cancel the order and overwrite the existing refund.
    db.orders.updateMany.mockImplementation(async ({ where, data }: any) => {
      const requiresNoRefund = where.AND?.some((arm: any) =>
        arm.OR?.some((branch: any) => branch.refundStatus?.isSet === false),
      );
      if (order.refundStatus != null && requiresNoRefund) return { count: 0 };
      Object.assign(order, data);
      return { count: 1 };
    });

    const { res } = await run("cancel-refund", order);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: "The order changed. Reload and try again." }),
    );
    expect(order).toMatchObject({
      status: "Paid",
      refundStatus: "pending",
      refundOwedMinor: 12_500,
      refundNote: "provider refund is still settling",
    });
    expect(mockProcessRefund).not.toHaveBeenCalled();
  });

  it("claims the cancellation only on an order whose money was not dealt with yet", async () => {
    await run("cancel-refund");
    // By meaning rather than by the whole document: the arms this claim carries are what the
    // buyer's cancel carries on the same write one door over, and a literal expectation here
    // would have to be rewritten every time one of them grows a clause.
    const claim = db.orders.updateMany.mock.calls.map((c: any[]) => c[0]).find((args: any) => args?.where?.deliveryDisputedAt);
    expect(claim).toBeTruthy();
    const arms = JSON.stringify(claim.where.AND);
    // The refund state, and the case hold beside it (row 1470): the route reads the hold before
    // it claims, and a case opening in between is exactly what this arm is for.
    expect(arms).toContain('"refundStatus":null');
    expect(arms).toContain("openCaseId");
    expect(arms).toContain("fundsFrozenAt");
    // The recorded-loss shape: a Paid row whose bank loss is recorded still carries a null
    // refundStatus, so the absence of a refund above is not proof that nothing moved, and this
    // door paid a second time on money the bank had already returned.
    expect(arms).toContain("chargebackLostAt");
    expect(arms).toContain("chargebackLostMinor");
    expect(claim.data).toEqual(expect.anything());
  });

  it("refuses to refund an order whose bank loss is already recorded", async () => {
    // The defect one door over from the buyer's cancel: the bank returned the money, the row is
    // still Paid with a null refundStatus, and this door refunded the total again.
    const { res } = await run("cancel-refund", {
      ...disputed,
      status: "Paid",
      total: 250,
      chargebackLostAt: new Date("2026-12-01T00:00:00Z"),
      chargebackLostMinor: 25000,
      refundStatus: null,
    });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses an unknown resolution", async () => {
    const { res } = await run("whatever");
    expect(res.status).toHaveBeenCalledWith(400);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses an order with no open dispute", async () => {
    const { next } = await run("delivered", { ...disputed, deliveryDisputedAt: null });
    expect(next).toHaveBeenCalled();
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });
});

it("puts the goods back on sale and returns the coupon when the buyer wins", async () => {
  await run("cancel-refund", { ...disputed, couponCode: "SAVE10" });

  expect(db.products.updateMany).toHaveBeenCalledWith({
    where: { id: "p1", totalSales: { gte: 2 } },
    data: { stock: { increment: 2 }, totalSales: { decrement: 2 } },
  });
  // Deleted by the id it read, so the rows given back below are the rows this
  // call removed rather than the rows it read.
  expect(db.coupon_redemptions.deleteMany).toHaveBeenCalledWith({
    where: { id: "redemption-1" },
  });
  expect(db.discount_codes.updateMany).toHaveBeenCalledWith({
    // One row, one use, off the coupon row the released row names: the code text is not
    // an identity, and the dispute path shares the cancel path's give-back.
    where: { id: "coupon-1", usedCount: { gte: 1 } },
    data: { usedCount: { decrement: 1 } },
  });
  // The buyer's allowance gives the use back with the row: the row alone would
  // leave their next checkout refused on a use that no longer exists.
  expect(db.coupon_user_usage.updateMany).toHaveBeenCalledWith({
    where: { couponId: "coupon-1", userId: "buyer-1", count: { gt: 0 } },
    data: { count: { decrement: 1 } },
  });
});

it("does not touch stock when the delivery stood", async () => {
  await run("delivered");
  expect(db.products.updateMany).not.toHaveBeenCalled();
});

it("restocks without driving totalSales negative on an old order", async () => {
  // No counter to decrement: the guard finds nothing, so only stock moves.
  db.products.updateMany
    .mockResolvedValueOnce({ count: 0 })
    .mockResolvedValueOnce({ count: 1 });

  await run("cancel-refund");

  expect(db.products.updateMany).toHaveBeenLastCalledWith({
    where: { id: "p1" },
    data: { stock: { increment: 2 } },
  });
});

describe("the movement a resolved dispute makes, in the order's log", () => {
  // Row todo-01MB13CKYZ2D11DF194WNDACCY: this door raised `refundedMinor` and appended only
  // `dispute_resolved`, so the column carried money the log had never heard of and the fold's
  // `committedMinor` - what the screens read beside the column and what a later decision caps
  // against - stayed behind it by the whole refund.
  const movements = () =>
    db.order_events.create.mock.calls
      .map((call: any[]) => call[0].data)
      .filter((data: any) => data?.kind === "refund_settled" || data?.kind === "refund_committed");

  it("appends the settled movement when the provider paid the refund out", async () => {
    const card = { ...disputed, paymentMethod: "Credit Card", paymentIntentId: "pi_1", total: 250 };
    mockProcessRefund.mockResolvedValue({ refunded: true, pending: false, message: "refunded" });

    await run("cancel-refund", card);

    expect(movements()).toHaveLength(1);
    expect(movements()[0]).toMatchObject({
      kind: "refund_settled",
      // The movement is the money the raise counted, which on a row carrying nothing is the total.
      // `full` is priced from the raise's post-write re-read, and this suite's `orders.findUnique`
      // answers the fixture row however often it is asked, so the flag is asserted where the write is
      // real (the webhook case) rather than against a mock that never changes.
      data: { amountMinor: 25_000 },
      // The raise's own identity, not the door's resolution: the event is the money, and the raise
      // names it by the figures it moved because this charge names no refund ids. A second raise on
      // this row returns above rather than writing, so the key cannot repeat.
      idempotencyKey: expect.stringContaining("provider-refund:raise:25000:"),
    });
  });

  it("appends the commitment when the refund is a person's to send", async () => {
    const card = { ...disputed, paymentMethod: "Credit Card", paymentIntentId: "pi_1", total: 250 };
    mockProcessRefund.mockResolvedValue({
      refunded: false,
      pending: false,
      manual: true,
      manualReason: "provider-unreadable",
      message: "The payment provider could not be read, so no refund was sent.",
    });

    await run("cancel-refund", card);

    expect(movements()).toHaveLength(1);
    // The window is the fold's word for which route owes the money, the same one the cancel
    // claim writes: a commitment in the `manual` window reads as money a person owes, not as
    // money on its way back.
    expect(movements()[0]).toMatchObject({
      kind: "refund_committed",
      data: { amountMinor: 25_000, window: "manual" },
    });
  });

  it("prices the movement from the raise's own re-read, not from the door's read", async () => {
    // The claim this pins is the one the writer's comment makes and the three cases above cannot:
    // those fixtures have the room equal to the total or equal to zero, where the first read and the
    // re-read agree by construction. Here the provider's webhook counts 50.00 of settled money between
    // the door's read and the raise's re-read, so the money this raise moves is 200.00 and not the
    // 250.00 the door's own read would have priced. A movement computed from the route's read passes
    // every other case in this file and fails this one.
    const card = {
      ...disputed,
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
      total: 250,
      refundedMinor: 0,
      refundSettledMinor: 0,
    };
    mockProcessRefund.mockResolvedValue({ refunded: true, pending: false, message: "refunded" });
    db.orders.findUnique
      .mockResolvedValueOnce(card)
      .mockResolvedValue({ ...card, refundSettledMinor: 5_000 });

    const res = makeRes();
    await resolveDeliveryDispute(
      { params: { orderId: "o1" }, body: { resolution: "cancel-refund" }, user: { id: "admin-1" } } as any,
      res,
      jest.fn(),
    );

    expect(movements()).toHaveLength(1);
    expect(movements()[0]).toMatchObject({
      kind: "refund_settled",
      data: { amountMinor: 20_000 },
    });
  });

  it("holds the money once when the provider's webhook raises the marker the dispute already raised", async () => {
    // The whole point of the marker fix. The dispute's own raise counts the money and appends it;
    // the provider's `charge.refunded` then arrives and prices its own raise from the marker the
    // dispute left. Before the settled arm went through the raise, that marker was zero - nothing
    // had written it - so the webhook counted the same money a second time and the fold held it
    // twice. Here the second call runs against the row as the dispute left it, and the log still
    // holds one movement for it.
    const card = {
      ...disputed,
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
      total: 250,
      refundedMinor: 0,
      refundSettledMinor: 0,
    };
    mockProcessRefund.mockResolvedValue({ refunded: true, pending: false, message: "refunded" });
    const res = makeRes();
    await resolveDeliveryDispute(
      { params: { orderId: "o1" }, body: { resolution: "cancel-refund" }, user: { id: "admin-1" } } as any,
      res,
      jest.fn(),
    );
    expect(movements()).toHaveLength(1);

    // The row as the dispute left it: the column at the total and the marker naming it.
    db.orders.findUnique.mockResolvedValue({ ...card, refundedMinor: 25_000, refundSettledMinor: 25_000 });
    const webhook = await raiseRefundedMinorToTotal({
      tx: db as any,
      orderId: "o1",
      totalMinor: 25_000,
      paymentIntentId: "pi_1",
    });

    expect(webhook.ok).toBe(true);
    // One movement for this money, and the second raise wrote no column either: it had nothing to
    // move and the row already said so.
    expect(movements()).toHaveLength(1);
    expect(db.orders.updateMany.mock.calls.filter((call: any[]) => "refundSettledMovements" in (call[0]?.data ?? {}))).toHaveLength(1);
  });

  it("counts the money once when the column already holds the whole total", async () => {
    // The row carries the column and no marker, which is the shape a case decision's reservation
    // leaves. The column has nothing to add, so the raise writes it by zero; the marker has
    // everything to count, and the log gets the movement once. This case used to assert that nothing
    // was appended, which was the defect the money lane found: a column at the total with a log that
    // named no settlement, and then a second append when the provider's own webhook raised the marker
    // from zero.
    const card = {
      ...disputed,
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
      total: 250,
      refundedMinor: 25_000,
    };
    mockProcessRefund.mockResolvedValue({ refunded: true, pending: false, message: "refunded" });

    await run("cancel-refund", card);

    expect(movements()).toHaveLength(1);
    expect(movements()[0]).toMatchObject({
      kind: "refund_settled",
      // The amount is the fact; `full` reads the post-write re-read, which this suite's mock row does
      // not simulate - the webhook case asserts it.
      data: { amountMinor: 25_000 },
    });
    expect(raiseWriteData().refundedMinor).toEqual({ increment: 0 });
    expect(refundRecordData().refundStatus).toBe("refunded");
  });
});

describe("a card order cancelled for the buyer", () => {
  const card = { ...disputed, paymentMethod: "Credit Card", paymentIntentId: "pi_1", total: 250 };
  const messageOf = () => db.notifications.create.mock.calls[0][0].data.message as string;

  it("is really refunded before the buyer is told so", async () => {
    const { res } = await run("cancel-refund", card);

    expect(mockProcessRefund).toHaveBeenCalledWith({
      id: "o1",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
      total: 250,
    });
    // The refusal stamp is written with the status and cleared here: the provider refunded, so
    // nothing was refused.
    expect(refundRecordData()).toEqual({ refundStatus: "refunded", refundNote: null, refundOwedMinor: null, refundSettledBaseMinor: null, refundProviderRefusedAt: null, refundRefusalKind: null,
      // The provider's last reading, written with the status: this arm's send answered that it paid the refund out.
      refundProviderState: "succeeded", refundProviderReadAt: expect.any(Date) });
    // The figure is the raise's statement, and on a row that carries none it sets the total.
    expect(raiseWriteData().refundedMinor).toBe(250_00);
    expect(messageOf()).toContain("the payment was refunded");
    expect(res.json.mock.calls[0][0]).toMatchObject({ resolution: "cancel-refund", refundStatus: "refunded" });
  });

  it("writes the provider's reading as unknown when the pre-flight could not read it", async () => {
    // The returned arm of this door. `processRefund` catches its own pre-flight `refunds.list`
    // failure and returns `manual` / `provider-unreadable` rather than throwing, so the probe in the
    // catch never runs and the row is written from the result. The reading is `unknown` - the
    // provider was asked and gave no state - which is what the sweep writes for the same answer and
    // what the cancel door writes for it. Before this it was null, and null says nobody asked.
    mockProcessRefund.mockResolvedValue({
      refunded: false,
      pending: false,
      manual: true,
      manualReason: "provider-unreadable",
      message: "The payment provider could not be read, so no refund was sent; a person has to check the provider and settle it.",
    });

    await run("cancel-refund", card);

    expect(refundRecordData()).toMatchObject({
      refundStatus: "manual",
      refundProviderState: "unknown",
      refundProviderReadAt: expect.any(Date),
      refundRefusalKind: null,
    });
  });

  it("writes the provider's reading as unknown when a live refund's share could not be attributed", async () => {
    // `provider-partial` on this door: the same list the cancel door reads, so the same reading.
    mockProcessRefund.mockResolvedValue({
      refunded: false,
      pending: false,
      manual: true,
      manualReason: "provider-partial",
      message: "A refund at the provider could not be attributed to this order, so a person has to settle it.",
    });

    await run("cancel-refund", card);

    expect(refundRecordData()).toMatchObject({
      refundStatus: "manual",
      refundProviderState: "unknown",
      refundProviderReadAt: expect.any(Date),
      refundRefusalKind: null,
    });
  });

  it("writes the provider's reading as unknown when its answer could not be attributed to any order", async () => {
    // `provider-unattributable`, the fourth reason in the list, on the second door.
    mockProcessRefund.mockResolvedValue({
      refunded: false,
      pending: false,
      manual: true,
      manualReason: "provider-unattributable",
      message: "The provider's refunds could not be attributed to any order, so a person has to settle it.",
    });

    await run("cancel-refund", card);

    expect(refundRecordData()).toMatchObject({
      refundStatus: "manual",
      refundProviderState: "unknown",
      refundProviderReadAt: expect.any(Date),
      refundRefusalKind: null,
    });
  });

  it("hands the settled refund to the wallet's writer, so the seller's earning comes back out", async () => {
    await run("cancel-refund", card);

    expect(mockSyncLedger).toHaveBeenCalledWith("o1", db, {
      refundEventId: "delivery-dispute",
    });
  });

  it("does not hand a refund that has not settled to the writer", async () => {
    mockProcessRefund.mockRejectedValue(new Error("stripe down"));
    await run("cancel-refund", card);

    expect(mockSyncLedger).not.toHaveBeenCalled();
  });

  it("never reverses a manual refund the provider did not send", async () => {
    // "manual" is written when the provider answered that it has no refund for
    // this order. No money went back, so no money may come out of the wallet.
    // This holds today only because the writer's gate asks for the status to be
    // exactly "refunded"; the day that widens to read refundedMinor instead, the
    // manual arm starts reversing money nobody sent, and this case is what says so.
    mockProcessRefund.mockResolvedValue({ refunded: false, message: "no payment intent" });
    const { res } = await run("cancel-refund", { ...card, paymentIntentId: null });

    expect(res.json.mock.calls[0][0]).toMatchObject({ refundStatus: "manual" });
    expect(refundRecordData()).toEqual(expect.objectContaining({ refundStatus: "manual" }));
    expect(mockSyncLedger).not.toHaveBeenCalled();
  });

  it("does not hand it over when the order could not say the refund happened", async () => {
    // The writer reads the reversal out of the order's own status, so with the
    // record write failed there is nothing for it to read. The admin alert that
    // already fires for this is the record until a person writes it down.
    db.orders.updateMany.mockImplementation(async ({ data }: any) =>
      data?.status === undefined ? Promise.reject(new Error("mongo down")) : { count: 1 },
    );
    await run("cancel-refund", card);

    expect(mockSyncLedger).not.toHaveBeenCalled();
  });

  it("does not claim a refund when the provider call fails, and leaves it pending for the reconciliation job", async () => {
    mockProcessRefund.mockRejectedValue(new Error("stripe down"));
    const { res } = await run("cancel-refund", card);

    expect(refundRecordWrites()).toHaveLength(0);
    expect(messageOf()).not.toContain("was refunded");
    expect(messageOf()).toContain("did not go through");
    expect(res.json.mock.calls[0][0]).toMatchObject({ refundStatus: "pending" });
  });

  it("tells both parties a pending refund is settling, not that it failed", async () => {
    // Stripe accepted the refund and has not settled it. The old wording ("the
    // automatic refund did not go through, so it is being settled by hand")
    // described a failure the buyer and the seller would act on: the seller
    // expects to settle money that is already on its way.
    mockProcessRefund.mockResolvedValue({
      refunded: false,
      pending: true,
      message: "Stripe accepted the refund and it is still pending; it has not settled yet.",
    });
    const { res } = await run("cancel-refund", card);

    expect(refundRecordWrites()).toHaveLength(0);
    expect(messageOf()).toContain("still settling");
    expect(messageOf()).not.toContain("did not go through");
    expect(res.json.mock.calls[0][0]).toMatchObject({ refundStatus: "pending" });
  });

  it("says the refund could not be confirmed when nobody can say, not that it failed", async () => {
    // The seller reads this too, and a live refund that cannot be attributed to
    // this order may already hold the money: "it did not go through" invites them
    // to pay the buyer again out of pocket.
    mockProcessRefund.mockRejectedValue(new Error("timeout"));
    mockRefundState.mockResolvedValue("unknown");
    // This arm appends the refund_unverified event as well as the cancel's own, and the row here
    // carries no version, so the store-backed double refuses the second append.
    db.$runCommandRaw = require("../helpers/raw-command").versionlessRawCommandDouble();
    const { res } = await run("cancel-refund", card);

    // The same sentence the buyer's page prints, and it names no provider: nobody
    // can say whether one has this refund.
    expect(messageOf()).toContain(
      "We have not been able to confirm this refund yet. We are still watching it, and if we cannot confirm it, our team takes it over.",
    );
    expect(messageOf()).not.toContain("payment provider");
    expect(messageOf()).not.toContain("within a day");
    expect(messageOf()).not.toContain("did not go through");
    // The admin's toast says the same thing as the cancel path's pending toast.
    expect(res.json.mock.calls[0][0].message).toContain(
      "We have not been able to confirm this refund yet. We are still watching it, and if we cannot confirm it, our team takes it over.",
    );
    expect(res.json.mock.calls[0][0]).toMatchObject({ refundStatus: "pending" });
  });

  it("still says the refund did not go through when the provider definitely has none", async () => {
    mockProcessRefund.mockRejectedValue(new Error("timeout"));
    mockRefundState.mockResolvedValue("none");
    await run("cancel-refund", card);

    expect(messageOf()).toContain("did not go through");
    expect(messageOf()).not.toContain("could not confirm");
  });

  it("records the refund when the call threw but the provider has paid it out", async () => {
    mockProcessRefund.mockRejectedValue(new Error("timeout"));
    mockRefundState.mockResolvedValue("succeeded");
    await run("cancel-refund", card);

    // The refusal stamp is written with the status and cleared here: the provider refunded, so
    // nothing was refused.
    expect(refundRecordData()).toEqual({ refundStatus: "refunded", refundNote: null, refundOwedMinor: null, refundSettledBaseMinor: null, refundProviderRefusedAt: null, refundRefusalKind: null,
      // The provider's last reading, written with the status: this arm's send answered that it paid the refund out.
      refundProviderState: "succeeded", refundProviderReadAt: expect.any(Date) });
    // The figure is the raise's statement, and on a row that carries none it sets the total.
    expect(raiseWriteData().refundedMinor).toBe(250_00);
  });

  // The refused SEND: the provider was asked to send this refund and answered that it will not.
  // The recovery probe is the instrument for an answer that never came back, and this is an
  // answer, so it is not run - and the row is a hand refund, not `pending`, which is the status
  // the sweep keeps asking the provider about. A request no retry can change must not be queued
  // for retrying.
  it("records a refused send as a hand refund, and does not ask the provider again", async () => {
    mockProcessRefund.mockRejectedValue(
      Object.assign(new Error("Stripe answered refund failed for order o1; the money was not returned."), {
        providerRefusal: "failed",
      }),
    );
    await run("cancel-refund", card);

    expect(mockRefundState).not.toHaveBeenCalled();
    expect(refundRecordData()).toEqual({
      refundStatus: "manual",
      refundedMinor: 250_00,
      refundNote: PROVIDER_REFUSED_SEND_NOTE,
      refundOwedMinor: 250_00,
      refundOwedSource: "cap",
      refundSettledBaseMinor: 0,
      refundProviderRefusedAt: expect.any(Date),
      // The kind this route can name: the refusal arrived as a throw from the send, so the row says
      // which refusal it carries instead of leaving a reader to infer it from the stamp.
      refundRefusalKind: "refused_send",
      // The provider's last reading: a refused SEND is an answer about the send, not a state it
      // reported for this refund, and nothing read the refund itself. Null is the reading that says
      // no state was read - and on this arm that is true, which it was not on the refused-check arm
      // below.
      refundProviderState: null,
      refundProviderReadAt: null,
    });
    // And the row it leaves is one the queue can list, which is a property of the status this writer
    // wrote rather than of the filter: `manual` is a listed status and the stamp beside it is the fact
    // the queue's sentence reads. This is the control - the arm the send reading is right about, so a
    // fix that flattened both refusals into one sentence must not take this row out of the queue.
    expect(REFUND_QUEUE_LISTED_STATUSES).toContain(refundRecordData().refundStatus);
  });

  // The arm a person actually acts on. The refunded arm's row is dropped by the status listing -
  // `refunded` is not one of REFUND_QUEUE_LISTED_STATUSES - so nothing there needs a case about
  // being listed. This one does: the manual row is the hand refund a person sends, and two things
  // have to hold for it to reach them, the status the listing selects on and the cap they pay.
  // Asserted as the predicate and the figure, not as the sentence beside them.
  it("leaves the hand refund listed by the status arm, carrying the cap a person pays", async () => {
    mockProcessRefund.mockRejectedValue(
      Object.assign(new Error("Stripe answered refund failed for order o1; the money was not returned."), {
        providerRefusal: "failed",
      }),
    );
    await run("cancel-refund", card);

    const written = refundRecordData();
    // The queue's status arm selects `in: [...REFUND_QUEUE_LISTED_STATUSES]`, so this asks that
    // predicate rather than quoting the list: dropping `manual` from it would take the row off the
    // queue while every other case in this file stayed green.
    expect(REFUND_QUEUE_LISTED_STATUSES).toContain(written.refundStatus);
    // And the cap is the figure a person pays, priced from this row's own numbers - the order's
    // total less what already went back. This order has nothing back, so the whole total is owed.
    expect(written.refundOwedMinor).toBe(Math.max(0, card.total * 100 - 0));
    expect(written.refundOwedSource).toBe("cap");
  });

  // The other half of the same distinction: a refused CHECK is the pre-flight `refunds.list` read
  // failing permanently, where nothing was asked to be sent. Same manual row, its own sentence,
  // and no stamp - the stamp is what tells the buyer an attempt was made and answered.
  it("records a refused check as a hand refund of its own, with no refusal stamp", async () => {
    const refusedCheck =
      "The payment provider refused the refund-state check (a permanent failure, not an outage), so nobody can say whether a refund already exists for this order. Check the provider's dashboard before sending anything: if a refund is already there, paying by hand pays the buyer twice.";
    mockProcessRefund.mockResolvedValue({
      refunded: false,
      pending: false,
      manual: true,
      manualReason: "provider-unreadable-permanent",
      message: refusedCheck,
    });
    await run("cancel-refund", card);

    expect(refundRecordData()).toEqual({
      refundStatus: "manual",
      refundedMinor: 250_00,
      refundNote: refusedCheck,
      refundOwedMinor: 250_00,
      refundOwedSource: "cap",
      refundSettledBaseMinor: 0,
      refundProviderRefusedAt: null,
      // The kind this route can name, and the reason the row needs it: nothing was sent, so there is
      // no stamp for a reader to fall back on, and without the kind the queue's note and the
      // operator's caveat are both silent on a row where a person has to read the provider before
      // paying. The sweep and the cancel door write the same value for the same answer.
      refundRefusalKind: "refused_check",
      // The provider's last reading, written with the status even on this arm. This arm exists
      // because `refunds.list` answered, so the provider WAS asked and gave no state: `unknown`, and
      // dated. It used to be null here, with the comment above calling that "nobody asked" - which
      // was false on the one arm whose whole existence is that somebody asked and was refused.
      refundProviderState: "unknown",
      refundProviderReadAt: expect.any(Date),
    });
  });

  it("does not record a refund the provider has accepted but not paid out, and says it is settling", async () => {
    // The same conflation the sweep and the queue settle route had: a live
    // refund that has not been paid out answered "yes, refunded" and the order
    // was closed on it, while it can still fail at the provider. The buyer and
    // the seller are told it is settling, not that it failed - the seller reads
    // that and pays the buyer again out of pocket.
    mockProcessRefund.mockRejectedValue(new Error("timeout"));
    mockRefundState.mockResolvedValue("inflight");
    // Both answers are set: the older question is the one that closed this row.
    mockRefundAlreadyIssued.mockResolvedValue(true);

    const { res } = await run("cancel-refund", card);

    expect(refundRecordWrites()).toHaveLength(0);
    expect(messageOf()).toContain("still settling");
    expect(messageOf()).not.toContain("did not go through");
    expect(messageOf()).not.toContain("was refunded");
    expect(res.json.mock.calls[0][0]).toMatchObject({ refundStatus: "pending" });
  });

  it("marks the refund manual, and says so, when nothing could be refunded automatically", async () => {
    mockProcessRefund.mockResolvedValue({ refunded: false, message: "no payment intent" });
    await run("cancel-refund", { ...card, paymentIntentId: null });

    expect(refundRecordData()).toEqual({
      refundStatus: "manual",
      refundedMinor: 250_00,
      // The queue shows the provider's own words and what is still to be sent.
      refundNote: "no payment intent",
      refundOwedMinor: 250_00,
      // Where the figure came from: this route priced it from the row, so the row records
      // that rather than leaving null to mean both "a person chose this" and "pre-column".
      refundOwedSource: "cap",
      // The marker this cap is measured from, from the row the cap came from: this
      // order has nothing back, so the whole cap is owed (row 1300).
      refundSettledBaseMinor: 0,
      // The refusal stamp records the attempt this door made: a stamp means it was refused, a null
      // means it was not. `no-provider` asked nothing, so nothing was refused.
      refundProviderRefusedAt: null,
      // No refusal of either kind: this order has no provider that could have answered one, so the
      // kind stays null rather than being inferred from the stamp's absence.
      refundRefusalKind: null,
      // The provider's last reading, written with the status even on this arm: it holds a reason
      // rather than a state, so the reading is null - and null is a reading too, it says nobody asked.
      refundProviderState: null,
      refundProviderReadAt: null,
    });
    expect(messageOf()).not.toContain("was refunded");
  });

  it("never calls the provider for cash on delivery or when the delivery stood", async () => {
    await run("cancel-refund", disputed);
    await run("delivered", card);

    expect(mockProcessRefund).not.toHaveBeenCalled();
  });

  it("tells an admin when the refund lands in manual", async () => {
    // "manual" is never rescanned by the reconcile job, so the admin alert is the
    // only thing that puts this order in front of a person.
    db.users.findFirst.mockResolvedValue({ id: "admin-1" });
    mockProcessRefund.mockResolvedValue({ refunded: false, message: "no payment intent" });
    await run("cancel-refund", { ...card, paymentIntentId: null });

    const admin = db.notifications.create.mock.calls
      .map((c: any) => c[0].data)
      .find((d: any) => d.receiverId === "admin-1");
    expect(admin.title).toBe("Cancelled order refund needs manual settling");
    expect(admin.message).toContain("no payment intent");
  });

  it("does not alert an admin when the refund went through", async () => {
    db.users.findFirst.mockResolvedValue({ id: "admin-1" });
    await run("cancel-refund", card);

    const admin = db.notifications.create.mock.calls
      .map((c: any) => c[0].data)
      .find((d: any) => d.receiverId === "admin-1");
    expect(admin).toBeUndefined();
  });
});

describe("a cash order written in another form", () => {
  it("is treated as cash, not as a card, so no refund is attempted", async () => {
    await run("cancel-refund", { ...disputed, paymentMethod: "COD" });

    expect(mockProcessRefund).not.toHaveBeenCalled();
    expect(refundRecordWrites()).toHaveLength(0);
    const message = db.notifications.create.mock.calls[0][0].data.message as string;
    expect(message).toContain("the refund has to be sent by hand");
  });
});

// Row 668. buyer-refund-copy.ts says its waiting time is in every refund message,
// so a buyer is never left with "the payment was refunded" and no idea when it
// shows up. The dispute decision composed its own refund sentence outside that
// module, and the sentence it composed names no waiting time in any card state.
// Same order, same refund, three outcomes: each one has to carry the module's
// waiting time, the way the cancellation's notice for that outcome does.
describe("row 668: the dispute's refund sentence agrees with the copy module", () => {
  const card = { ...disputed, paymentMethod: "Credit Card", paymentIntentId: "pi_1", total: 250 };
  const noticeFor = (receiver: string) =>
    db.notifications.create.mock.calls.map((c: any[]) => c[0].data).find((d: any) => d.receiverId === receiver)
      .message as string;

  it.each([
    ["refunded", () => mockProcessRefund.mockResolvedValue({ refunded: true, message: "ok" }), true],
    [
      "accepted and settling",
      () => mockProcessRefund.mockResolvedValue({ refunded: false, pending: true, message: "pending" }),
      true,
    ],
    ["not refunded, owed", () => mockProcessRefund.mockResolvedValue({ refunded: false, message: "no payment intent" }), false],
  ])("agrees with the copy module when the card refund is %s", async (_name, arrange, providerHasIt) => {
    arrange();
    await run("cancel-refund", card);

    if (providerHasIt) {
      // A provider state: the refund is with the provider, so its own schedule is the true one.
      expect(noticeFor("buyer-1")).toContain(REFUND_WAITING_TIME);
      // The seller reads the same sentence, so the same time is on theirs.
      expect(noticeFor("seller-1")).toContain(REFUND_WAITING_TIME);
      return;
    }
    // The automatic refund did not go through, so a person pays it. There is no provider schedule
    // over that payout and the record holds no rail to name in its place, so the waiting time is
    // the promise this cut removed - from both voices, which is why both are asserted here.
    expect(noticeFor("buyer-1")).not.toContain(REFUND_WAITING_TIME);
    expect(noticeFor("seller-1")).not.toContain(REFUND_WAITING_TIME);
    expect(noticeFor("buyer-1")).toContain("Our team pays these back by hand rather than through your payment method.");
    expect(noticeFor("seller-1")).toContain("Our team pays it back to the buyer by hand rather than through their payment method.");
  });

  // The provider could not be read, so nothing was sent and no machine will send it: the
  // pre-send check answers manual. Both parties must read that the refund is owed, not that
  // it is on its way - "accepted and is still settling" describes a refund the provider
  // holds, and on an answer nobody got it is false in the direction that costs the buyer.
  it("says the refund is owed, not on its way, when the provider could not be read", async () => {
    mockProcessRefund.mockResolvedValue({
      refunded: false,
      pending: false,
      manual: true,
      message:
        "The payment provider could not be read, so no refund was sent; a person has to check the provider and settle it.",
    });
    await run("cancel-refund", card);

    for (const receiver of ["buyer-1", "seller-1"]) {
      expect(noticeFor(receiver)).toContain("the automatic refund did not go through");
      expect(noticeFor(receiver)).not.toContain("accepted and is still settling");
    }
  });

  // The notice goes to both parties, so one state needs two voices: the buyer
  // reads about their own money, the seller about the buyer's. The module already
  // keeps a buyer and a seller variant of the manual-refund promise for exactly
  // this reason.
  it("writes the buyer's notice to the buyer, and the seller's about the buyer", async () => {
    mockProcessRefund.mockResolvedValue({ refunded: true, message: "ok" });
    await run("cancel-refund", card);

    const buyer = noticeFor("buyer-1");
    const seller = noticeFor("seller-1");
    expect(buyer).toContain("to appear on your statement");
    expect(buyer).not.toContain("the buyer's statement");
    expect(seller).toContain("to appear on the buyer's statement");
    expect(seller).not.toContain("your statement");
  });

  // One order, one clock. The module's issued message counts the waiting time
  // from now, so the accepted sentence must not count it from settlement.
  it("states the accepted refund's waiting time from now, not from settlement", async () => {
    mockProcessRefund.mockResolvedValue({ refunded: false, pending: true, message: "pending" });
    await run("cancel-refund", card);

    const buyer = noticeFor("buyer-1");
    expect(buyer).toContain("still settling");
    expect(buyer).toContain(`can take ${REFUND_WAITING_TIME} to appear on your statement`);
    expect(buyer).not.toContain("once settled");
  });

  it("uses the buyer's manual-refund promise in the buyer's notice", async () => {
    mockProcessRefund.mockResolvedValue({ refunded: false, message: "no payment intent" });
    await run("cancel-refund", card);

    // A sentence of its own, not spliced after a "so": it starts with a capital.
    expect(noticeFor("buyer-1")).toContain(`did not go through. ${MANUAL_REFUND_PROMISE_BUYER}`);
    expect(noticeFor("buyer-1")).not.toContain("its refund is still owed");
    expect(noticeFor("seller-1")).toContain("its refund is still owed");
  });
});

// The provider's own webhook lands while the refund call is in flight: the row moves
// between the read at the top of the route and the write that records the outcome.
// A record priced from the first read counts money that has already gone back.
describe("the refund record is priced from the row at the write", () => {

/**
 * Whether a row answers a where document, the way the database would.
 *
 * Written out rather than approximated: the write below is an updateMany whose only
 * defence is its where, so the fake has to be able to say "no" for the same reason the
 * database would. A condition this does not know throws instead of being ignored - an
 * ignored arm is a guard that silently stops guarding while the test stays green.
 */
const matches = (where: any, row: Record<string, any>): boolean => {
  if (where === undefined || where === null) return true;
  if (typeof where !== "object") throw new Error(`not a where document: ${JSON.stringify(where)}`);
  const present = (field: string) =>
    Object.prototype.hasOwnProperty.call(row, field) && row[field] !== null && row[field] !== undefined;
  const fieldMatches = (field: string, condition: any): boolean => {
    if (condition === null) return !present(field);
    if (typeof condition !== "object") return row[field] === condition;
    for (const [op, value] of Object.entries(condition)) {
      const actual = row[field];
      switch (op) {
        case "isSet":
          if ((value === true) !== present(field)) return false;
          break;
        case "not":
          // `not: null` means "has a value"; `not: x` means "is not x".
          if (value === null) {
            if (!present(field)) return false;
          } else if (actual === value) return false;
          break;
        case "in":
          if (!(value as any[]).includes(actual)) return false;
          break;
        case "lt":
          if (!(actual < (value as number))) return false;
          break;
        case "lte":
          if (!(actual <= (value as number))) return false;
          break;
        case "gt":
          if (!(actual > (value as number))) return false;
          break;
        case "gte":
          if (!(actual >= (value as number))) return false;
          break;
        case "equals":
          if (actual !== value) return false;
          break;
        default:
          throw new Error(`the fake does not know the condition ${op} on ${field}`);
      }
    }
    return true;
  };
  return Object.entries(where).every(([key, condition]) => {
    if (key === "AND") return (condition as any[]).every((part) => matches(part, row));
    if (key === "OR") return (condition as any[]).some((part) => matches(part, row));
    if (key === "NOT") return !matches(condition, row);
    return fieldMatches(key, condition);
  });
};

  // findUnique answers with a snapshot, because the route holds the object it read:
  // a double that handed back the live row would make a stale figure look fresh.
  const holdRow = (initial: Record<string, any>) => {
    const row: Record<string, any> = { ...initial };
    db.orders.findUnique.mockImplementation(async () => ({ ...row }));
    db.orders.updateMany.mockImplementation(async ({ where, data }: any) => {
      if (!matches(where, row)) return { count: 0 };
      Object.assign(row, data);
      // The version the row holds after an event write. The writer puts the log's number in the
      // projection it writes, and the column the next append reads is that same number; a double
      // that kept the projection and not the column modelled a row whose log had moved and whose
      // version had not, so a second append on the row read it as versionless and refused the
      // number it computed.
      if (typeof data?.stateProjection?.version === "number") row.stateVersion = data.stateProjection.version;
      return { count: 1 };
    });
    db.orders.update.mockImplementation(async ({ data }: any) => {
      Object.assign(row, data);
      return { ...row };
    });
    return row;
  };

  const decide = async () => {
    const res = makeRes();
    const next = jest.fn();
    await resolveDeliveryDispute(
      { params: { orderId: "o1" }, body: { resolution: "cancel-refund" }, user: { id: "admin-1" } } as any,
      res,
      next,
    );
    return { res, next };
  };

  const paidCard = {
    ...disputed,
    status: "Paid",
    paymentMethod: "Credit Card",
    paymentIntentId: "pi_1",
    total: 250,
    refundedMinor: 0,
    refundSettledMinor: 0,
  };

  it("does not price the cap from a figure the webhook has already raised", async () => {
    db.users.findFirst.mockResolvedValue({ id: "admin-1" });
    const row = holdRow(paidCard);
    // The provider answers "no refund" after its own webhook has recorded 40.00 of
    // this refund as settled: the money is back, and the order the route read before
    // the call says none of it is.
    mockProcessRefund.mockImplementation(async () => {
      row.refundedMinor = 4_000;
      row.refundSettledMinor = 4_000;
      return { refunded: false, message: "no payment intent" };
    });

    await decide();

    expect(row.refundStatus).toBe("manual");
    // 250.00 committed, 40.00 already back: 210.00 is what a person still sends.
    expect(row.refundOwedMinor).toBe(21_000);
    // And the marker the next cap is measured from is the one the row holds.
    expect(row.refundSettledBaseMinor).toBe(4_000);
  });

  // The three states that mean this money is already somebody else's answer: money
  // back, the bank's decision about it, and a case that has recorded what it will pay.
  it.each(["refunded", "disputed", "manual_pending"])(
    "does not write over a refund the row already records as %s",
    async (status) => {
      db.users.findFirst.mockResolvedValue({ id: "admin-1" });
      const row = holdRow(paidCard);
      mockProcessRefund.mockImplementation(async () => {
        row.refundStatus = status;
        row.refundedMinor = 25_000;
        row.refundSettledMinor = 25_000;
        return { refunded: false, message: "no payment intent" };
      });

      const { res } = await decide();

      // The provider's "no refund" answer is not a reason to write over a record
      // somebody else made: a person reads the two answers and decides which is true.
      expect(row.refundStatus).toBe(status);
      expect(row.refundedMinor).toBe(25_000);
      // The note the provider's "no refund" answer would have written is not on the row.
      expect(row.refundNote).not.toBe("no payment intent");
      expect(res.status).toHaveBeenCalledWith(200);
    },
  );

  // The refusal used to live only in the logger and in the admin alert. A reconciliation after the
  // fact had nothing to find on the order itself, and this is the shape that leaves the money real
  // at the provider and absent from the row: the figure and the reason belong on the order's log.
  it("writes the refused record to the order's own log", async () => {
    db.users.findFirst.mockResolvedValue({ id: "admin-1" });
    // This case appends twice on a row `holdRow` keeps versioned - `dispute_resolved` and the
    // refused record - so the double has to climb with the row it models rather than answer 1 twice.
    db.$runCommandRaw = require("../helpers/raw-command").rawCommandDouble();
    const row = holdRow(paidCard);
    // The provider settles the refund while the route is between its read and its write, and the
    // row it lands on already records a settled refund: nothing is written over it.
    mockProcessRefund.mockImplementation(async () => {
      row.refundStatus = "refunded";
      row.refundedMinor = 25_000;
      row.refundSettledMinor = 25_000;
      return { refunded: true, message: "ok" };
    });

    await decide();

    const events = db.order_events.create.mock.calls.map((call: any[]) => call[0].data);
    const refused = events.find((data: any) => data?.kind === "refund_record_refused");
    expect(refused).toBeTruthy();
    // The order it was for, the figure that was refused, and the reason it was refused: the three
    // facts a person reconciling this order needs, and the ones the row cannot carry.
    expect(refused.orderId).toBe("o1");
    expect(refused.actorType).toBe("system");
    expect(refused.data).toMatchObject({
      amountMinor: 25_000,
      refundOutcome: "refunded",
      reason: "settled_elsewhere",
    });
    // And the figure the row already carried is the one it still carries.
    expect(row.refundStatus).toBe("refunded");
  });

  // The catch around that append, which nothing read. The record is a fact the row cannot carry, so
  // a failed append leaves the money real at the provider and absent from the order with no trace
  // anywhere - unless the catch says so. It is reported rather than rethrown, because a log failure
  // must not take the resolution down with it, so what this case holds is both halves: the sentence
  // names the order, the reason and the thrown cause, and the resolution still completed.
  it("reports a refused record whose append threw, and still resolves the dispute", async () => {
    // Two appends on a versioned row, for the reason above.
    db.$runCommandRaw = require("../helpers/raw-command").rawCommandDouble();
    db.users.findFirst.mockResolvedValue({ id: "admin-1" });
    const row = holdRow(paidCard);
    mockProcessRefund.mockImplementation(async () => {
      row.refundStatus = "refunded";
      row.refundedMinor = 25_000;
      row.refundSettledMinor = 25_000;
      return { refunded: true, message: "ok" };
    });
    const creating = db.order_events.create.getMockImplementation();
    db.order_events.create.mockImplementation(async (args: any) => {
      if (args?.data?.kind === "refund_record_refused") throw new Error("the log is down for this order");
      return creating ? creating(args) : (args?.data ?? {});
    });

    const { res } = await decide();
    db.order_events.create.mockImplementation(creating);

    const { logger } = require("../../apps/order-service/src/controllers/order/shared");
    const said = logger.error.mock.calls.map((call: any[]) => String(call[0])).join("\n");
    expect(said).toContain("the refund record was refused (settled_elsewhere) and the order's log could not be told either");
    // The cause, not only the fact: an operator reading this needs the error the append threw.
    expect(said).toContain("the log is down for this order");
    // And the resolution is not taken down by a log failure: the row still records what the provider
    // did, and the route still answered.
    expect(row.refundStatus).toBe("refunded");
    expect(res.status).toHaveBeenCalledWith(200);
  });
});

it("refuses the refund write when the order's total cannot be priced", async () => {
  // Row 3427. The figure this arm records is the order's total in minor units, and an unpriceable
  // total is not a figure: `refundedMinor` would hold NaN and `refundOwedMinor` would be priced from
  // it, in the two columns every later decision reads as money. The write is refused with a reason
  // rather than skipped, so the catch logs it, `refundRecorded` stays false and the alert that tells
  // a person to write the refund down fires.
  const { logger } = require("../../apps/order-service/src/controllers/order/shared");
  // The alert needs an admin to send to; without one the path logs that nobody could be told, which
  // is a different assertion.
  db.users.findFirst.mockResolvedValue({ id: "admin-1" });

  const { res } = await run("cancel-refund", { ...disputed, status: "Paid", paymentMethod: "card", total: Number.POSITIVE_INFINITY });

  // The reason reaches the log with the figure that could not be priced in it.
  const said = logger.error.mock.calls.map((call: any[]) => String(call[0])).join("\n");
  expect(said).toContain("cannot be priced");
  // And no refund record was written at all: not one carrying NaN, not one carrying a figure priced
  // from a total that is not a number.
  expect(refundRecordWrites()).toHaveLength(0);
  // The refusal is not only in a log line: the alert this path already owns puts it in front of a
  // person, which is what makes it a refusal rather than a skip. A guard that refused silently
  // would leave the row reading as though nothing was refunded, with nothing saying why.
  const notices = db.notifications.create.mock.calls.map((call: any[]) => call[0].data);
  expect(notices.some((data: any) => /could not be recorded/.test(String(data?.title ?? "")))).toBe(true);
  // And the answer claims no refund status the row does not carry.
  expect(res.json.mock.calls[0][0].refundStatus).toBeUndefined();
});
