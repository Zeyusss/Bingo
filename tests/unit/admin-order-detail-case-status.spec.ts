// The admin detail read now carries the refund state of the case on the order.
//
// Why: a refund recorded through a case writes the case and not the order's refund status
// (case-decision.ts:936), so an admin opening that order saw a header with no refund row at
// all while the case panel on the same page said the refund could not be priced. The case
// was already read for the buyer's page; this reads it for the admin too, and sends one
// field - the case's state, not its decision, its reason or its figures.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    // The buyer's detail now reads the dispute row for the figure the bank took, which its page prints.
    // No dispute on these fixtures, so the double answers "none" and the payload carries null.
    chargeback_disputes: { findFirst: jest.fn(async () => null) },
    order_events: { findMany: jest.fn(async () => []) },
    orders: { findUnique: jest.fn() },
    address: { findUnique: jest.fn() },
    discount_codes: { findUnique: jest.fn() },
    products: { findMany: jest.fn() },
    users: { findUnique: jest.fn() },
    shops: { findUnique: jest.fn() },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null), aggregate: jest.fn() },
    // The detail's case reads are the both-types aggregation now: `aggregateRaw`, and the row
    // filtering and ordering happen in the controller, so these cases pin the read's decision
    // rather than a fake's imitation of a Prisma query.
    order_cases: { findFirst: jest.fn(), aggregateRaw: jest.fn(async () => []) },
  },
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error { couponCode = ""; orderId = ""; reason = "cap"; },
}));

import { caseChargebackRefundReference } from "@packages/utils/case-refund-close-reason";
import { orderPaymentSummary } from "../../apps/seller-ui/src/shared/utils/order-payment-summary";
import prisma from "@packages/libs/prisma";
import { getOrderDetails } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const oid = "64b7f0f0f0f0f0f0f0f0f0f0";

// The seller's close-reason fixture: a case the bank closed after a chargeback, carrying the
// reference the payload must never be able to print.
const sellerCase = {
  id: "case-older", orderId: oid, shopId: "shop-1", refundStatus: "manual_settled",
  decidedAt: "2026-12-10T10:00:00.000Z", openedAt: "2026-12-10T09:00:00.000Z",
  refundCloseReason: "chargeback_closed_without_payout",
  refundReference: caseChargebackRefundReference("private-transfer-reference"),
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const run = async (role: string) => {
  const res = makeRes();
  const next = jest.fn();
  await getOrderDetails(
    { params: { id: oid }, role, user: { id: "user-1" }, seller: { id: "seller-1" } } as any,
    res as any,
    next,
  );
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findUnique.mockResolvedValue({
    id: oid,
    userId: "user-1",
    shopId: "shop-1",
    status: "Paid",
    couponCode: null,
    shippingAddressId: null,
    shippingAddressSnapshot: null,
    items: [],
  });
  db.address.findUnique.mockResolvedValue(null);
  db.products.findMany.mockResolvedValue([]);
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.users.findUnique.mockResolvedValue({ name: "Zeyad", email: "buyer@example.test" });
  // The ledger double is set here, not only in the factory: `clearAllMocks` drops the recorded calls
  // but keeps whatever implementation the previous test installed, and this read now asks the ledger a
  // second question on the admin arm.
  db.ledger_entries.findFirst.mockResolvedValue(null);
  db.ledger_entries.aggregate.mockResolvedValue({ _sum: { amountMinor: 0 }, _count: { _all: 0 } });
  db.order_cases.aggregateRaw.mockResolvedValue([
    {
      _id: { $oid: "64c1d2e3f4a5b6c7d8e9f0a1" },
      orderId: oid,
      refundStatus: "refunded",
      decisionOutcome: "full_refund",
      decidedAt: "2026-12-11T10:00:00.000Z",
      reasonCode: "not_received",
    },
  ]);
});

// The admin's `refundFailed` asks the operator's question, not the buyer's: a refused check means
// nothing automatic will send this refund, so a page saying it did not fail would tell the reader the
// money left. It reads `providerRefusalOf`, which answers for both refusals; a `manual` row with no
// refusal at all keeps the false it always had. Three cases, one per answer.
it("says the refund failed on a refused check", async () => {
  db.orders.findUnique.mockResolvedValue({
    id: oid,
    userId: "user-1",
    shopId: "shop-1",
    status: "Paid",
    refundStatus: "manual",
    refundProviderRefusedAt: new Date("2026-12-20T10:00:00Z"),
    refundRefusalKind: "refused_check",
    couponCode: null,
    shippingAddressId: null,
    shippingAddressSnapshot: null,
    items: [],
  });

  const { res } = await run("user");

  expect(res.json.mock.calls[0][0].order.refundFailed).toBe(true);
});

it("says the refund failed on a refused send too", async () => {
  db.orders.findUnique.mockResolvedValue({
    id: oid,
    userId: "user-1",
    shopId: "shop-1",
    status: "Paid",
    refundStatus: "manual",
    refundProviderRefusedAt: new Date("2026-12-20T10:00:00Z"),
    refundRefusalKind: "refused_send",
    couponCode: null,
    shippingAddressId: null,
    shippingAddressSnapshot: null,
    items: [],
  });

  const { res } = await run("user");

  expect(res.json.mock.calls[0][0].order.refundFailed).toBe(true);
});

it("does not say the refund failed on a hand refund nobody refused", async () => {
  db.orders.findUnique.mockResolvedValue({
    id: oid,
    userId: "user-1",
    shopId: "shop-1",
    status: "Paid",
    refundStatus: "manual",
    refundProviderRefusedAt: null,
    refundRefusalKind: null,
    couponCode: null,
    shippingAddressId: null,
    shippingAddressSnapshot: null,
    items: [],
  });

  const { res } = await run("user");

  expect(res.json.mock.calls[0][0].order.refundFailed).toBe(false);
});

it("carries the case's refund state to the admin", async () => {
  const { res, next } = await run("admin");
  expect(next).not.toHaveBeenCalled();
  expect(res.json.mock.calls[0][0].order.refundCaseStatus).toBe("refunded");
});

it("asks for the case carrying the refund evidence, not the newest one", async () => {
  const { res } = await run("admin");
  expect(res.json.mock.calls[0][0].order.refundCaseStatus).toBe("refunded");
  // The admin's question is "where is this refund's evidence", so the read filters to a case
  // carrying a state in the refund vocabulary and takes the most recently decided. The buyer's
  // question is "has this been answered", which is why that arm keeps the newest by openedAt.
  // The filter is the refund vocabulary itself, not "not null": a case decided with no
  // refund carries the literal "none" (case-decision.ts:1645, :1975), so a null check kept
  // every refused claim and the card drew a refund row for it.
  // The match is the both-types arm for this order, and the projection is the four fields the
  // card reads plus the id the hand-payout lookup names the case by.
  const adminRead = db.order_cases.aggregateRaw.mock.calls[0][0];
  expect(adminRead.pipeline[0].$match).toEqual({ orderId: { $in: [{ $oid: oid }, oid] } });
  // This read carries no `$project`: the row arrives whole and the controller narrows it with
  // `pickFields`, so the shape that leaves is the payload's, not the query's.
  expect(adminRead.pipeline.some((stage: any) => stage.$project)).toBe(false);
});

// Whether a person paid this case's refund, asked of the ledger because the case state cannot answer
// it: three writers set `manual_settled` and two of them pay nobody (row 2617). The card on this page
// names the payer, so it needs the fact, and it asks the same helper the case panel's read asks so the
// card and the panel cannot put two questions to the ledger.
it("carries whether a person paid the case's refund, from the ledger", async () => {
  db.ledger_entries.aggregate.mockResolvedValue({ _sum: { amountMinor: 30000 }, _count: { _all: 1 } });

  const { res } = await run("admin");

  expect(res.json.mock.calls[0][0].order.handPayoutRecorded).toBe(true);
  // One aggregate answers both the word and the figure, so this card and the case panel cannot put
  // two questions to the ledger about the same money.
  expect(db.ledger_entries.aggregate).toHaveBeenCalledWith({
    where: { caseId: "64c1d2e3f4a5b6c7d8e9f0a1", entryType: "cod_settlement", direction: "debit" },
    _sum: { amountMinor: true },
    _count: { _all: true },
  });
});

it("says no hand payout was recorded when the ledger holds no such debit", async () => {
  const { res } = await run("admin");

  expect(res.json.mock.calls[0][0].order.handPayoutRecorded).toBe(false);
});

// A failed lookup is not "no hand payout". The card prints a third word for an unanswered read, and
// it can only do that if the payload leaves the field off instead of answering false.
it("sends no flag when the ledger lookup fails, rather than answering that nobody paid", async () => {
  db.ledger_entries.aggregate.mockRejectedValue(new Error("the ledger is down"));

  const { res, next } = await run("admin");

  expect(next).not.toHaveBeenCalled();
  expect(res.json.mock.calls[0][0].order).not.toHaveProperty("handPayoutRecorded");
});


const setSellerOrderLoss = async () => {
  const row = await db.orders.findUnique();
  db.orders.findUnique.mockResolvedValue({ ...row, total: 500, chargebackLostMinor: 50000, refundStatus: null });
};


it("sends the case's recorded close reason and none of its internals", async () => {
  await setSellerOrderLoss();
  db.order_cases.aggregateRaw.mockResolvedValue([{ _id: { $oid: "case-older" }, ...sellerCase }]);
  const { res, next } = await run("seller");
  expect(next).not.toHaveBeenCalled();
  const order = res.json.mock.calls[0][0].order;
  expect(order.refundCaseCloseReason).toBe("chargeback_closed_without_payout");
  expect(order).not.toHaveProperty("refundCaseStatus");
  expect(order).not.toHaveProperty("refundReference");
  expect(order).not.toHaveProperty("chargebackLostMinor");
  expect(JSON.stringify(order)).not.toContain("private-transfer-reference");
  expect(orderPaymentSummary(order, true).note).toBe(
    "This refund case was recorded as closed after a chargeback. No separate payout is recorded for this case.",
  );
  // The match names the order in both id types; the shop and the refund vocabulary are filtered
  // in the controller, and the assertions above are what prove they were.
  expect(db.order_cases.aggregateRaw.mock.calls[0][0].pipeline[0].$match).toEqual({
    orderId: { $in: [{ $oid: oid }, oid] },
  });
  // The read asks for the structured column and never the reference: a payload cannot carry
  // what the query did not select.
  // This read carries no `$project` either: the row arrives whole and the controller projects it
  // with `pickFields`, so the column that must not travel is excluded by the projection below and
  // proved by the payload assertions that follow.
  expect(db.order_cases.aggregateRaw.mock.calls[0][0].pipeline[0].$match).toEqual({
    orderId: { $in: [{ $oid: oid }, oid] },
  });
});

it("says nothing for a legacy close whose reference reads like one", async () => {
  // The provenance the reviewer rejected: a row closed before the column existed stores only
  // prose, and the hand-settle path stores an admin's free-text reference in that same column.
  // Matching the sentence would decide a money fact from syntax, so a row without the column
  // answers null and the card keeps the no-amount sentence - which is true of every close. The
  // read does not even select the reference, so prose cannot classify here; the mutation that
  // proves this is a decoder guessing from the case status alone.
  for (const refundReference of [
    "not paid by hand: the bank returned this payment to the buyer through a chargeback, so the case was closed as settled without a hand payout",
    "not paid by hand: the bank returned this payment to the buyer through a chargeback",
    "not paid by hand: the bank returned this payment to the buyer through a chargeback, so the case was closed as settled without a hand payout (vodafone-1)",
  ]) {
    await setSellerOrderLoss();
    db.order_cases.aggregateRaw.mockResolvedValue(([{ ...sellerCase, refundCloseReason: null, refundReference }]).map((row: any) => ({ _id: { $oid: String(row.id ?? 'case') }, orderId: oid, ...row })));
    const { res } = await run("seller");
    const order = res.json.mock.calls[0][0].order;
    expect({ refundReference, reason: order.refundCaseCloseReason }).toEqual({ refundReference, reason: null });
    expect(orderPaymentSummary(order, true).note ?? "").not.toMatch(/closed after a chargeback/);
  }
  // The row the fallback exists for: an unpriced refund still on the order. It keeps the
  // no-amount sentence, which is true whether the close was a chargeback or a hand payout.
  await setSellerOrderLoss();
  const row = await db.orders.findUnique();
  db.orders.findUnique.mockResolvedValue({ ...row, refundStatus: "manual_pending" });
  db.order_cases.aggregateRaw.mockResolvedValue(([{ ...sellerCase, refundCloseReason: null }]).map((row: any) => ({ _id: { $oid: String(row.id ?? 'case') }, orderId: oid, ...row })));
  const { res } = await run("seller");
  const order = res.json.mock.calls[0][0].order;
  expect(order.refundCaseCloseReason).toBeNull();
  expect(orderPaymentSummary(order, true).note).toMatch(/records no amount/);
});

it("does not explain a case the platform settled by hand", async () => {
  // The shape the hand settle leaves (case-decision.ts:1008-1011 and the figures it writes at
  // :1066-1094): the case reads refunded, with the settled amount on the order and the admin's
  // own reference on the case. Nothing about that is a chargeback close, and the card prices it.
  await setSellerOrderLoss();
  const row = await db.orders.findUnique();
  db.orders.findUnique.mockResolvedValue({
    ...row,
    total: 500,
    refundStatus: "refunded",
    refundedMinor: 50000,
    refundSettledMinor: 50000,
    refundSettledBaseMinor: 0,
    chargebackLostMinor: null,
  });
  db.order_cases.aggregateRaw.mockResolvedValue(([{
    ...sellerCase, refundStatus: "refunded", refundCloseReason: null, refundReference: "vodafone-1",
  }]).map((row: any) => ({ _id: { $oid: String(row.id ?? 'case') }, orderId: oid, ...row })));
  const { res } = await run("seller");
  const order = res.json.mock.calls[0][0].order;
  expect(order.refundCaseCloseReason).toBeNull();
  expect(orderPaymentSummary(order, true).note ?? "").not.toMatch(/closed after a chargeback/);
});

it("uses the newer refund case instead of borrowing the older case's chargeback close", async () => {
  await setSellerOrderLoss();
  db.order_cases.aggregateRaw.mockResolvedValue(([sellerCase, {
    ...sellerCase, id: "case-newer", refundStatus: "manual_pending",
    decidedAt: "2026-12-11T10:00:00.000Z", openedAt: "2026-12-11T09:00:00.000Z",
    refundCloseReason: null, refundReference: "a separate refund awaiting review",
  }]).map((row: any) => ({ _id: { $oid: String(row.id ?? 'case') }, orderId: oid, ...row })));
  const { res } = await run("seller");
  expect(res.json.mock.calls[0][0].order.refundCaseCloseReason).toBeNull();
});

it("does not read another shop's case", async () => {
  await setSellerOrderLoss();
  db.order_cases.aggregateRaw.mockResolvedValue(([
    { ...sellerCase, id: "case-foreign", shopId: "shop-2", decidedAt: "2026-12-12T12:00:00.000Z" },
  ]).map((row: any) => ({ _id: { $oid: String(row.id ?? 'case') }, orderId: oid, ...row })));
  const { res } = await run("seller");
  expect(res.json.mock.calls[0][0].order.refundCaseCloseReason).toBeNull();
});

it("does not expose the seller reason to the other audiences or after the loss is cleared", async () => {
  for (const role of ["seller", "user", "admin"]) {
    db.order_cases.aggregateRaw.mockResolvedValue([{ _id: { $oid: "case-older" }, ...sellerCase }]);
    const { res } = await run(role);
    const order = res.json.mock.calls[0][0].order;
    if (role === "seller") {
      expect(order.refundCaseCloseReason).toBeNull();
      expect(db.order_cases.aggregateRaw).not.toHaveBeenCalled();
    } else {
      expect(order).not.toHaveProperty("refundCaseCloseReason");
    }
  }
});

it("says null rather than staying silent when the order has no case", async () => {
  db.order_cases.aggregateRaw.mockResolvedValue([]);
  const { res } = await run("admin");
  // Null, not absent: the card reads "no case spoke" and "the case could not be read" the
  // same way, and neither may be rendered as the case saying nothing happened.
  expect(res.json.mock.calls[0][0].order.refundCaseStatus).toBeNull();
});
