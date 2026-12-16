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
    order_events: { findMany: jest.fn(async () => []) },
    orders: { findUnique: jest.fn() },
    address: { findUnique: jest.fn() },
    discount_codes: { findUnique: jest.fn() },
    products: { findMany: jest.fn() },
    users: { findUnique: jest.fn() },
    shops: { findUnique: jest.fn() },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },
    order_cases: { findFirst: jest.fn() },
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
import { REFUND_STATES } from "@packages/utils/refund-copy";
import prisma from "@packages/libs/prisma";
import { getOrderDetails } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const oid = "64b7f0f0f0f0f0f0f0f0f0f0";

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
  db.order_cases.findFirst.mockResolvedValue({
    id: "64c1d2e3f4a5b6c7d8e9f0a1",
    refundStatus: "refunded",
    decisionOutcome: "full_refund",
    decidedAt: "2026-12-11T10:00:00.000Z",
    reasonCode: "not_received",
  });
});

it("carries the case's refund state to the admin", async () => {
  const { res, next } = await run("admin");
  expect(next).not.toHaveBeenCalled();
  expect(res.json.mock.calls[0][0].order.refundCaseStatus).toBe("refunded");
});

it("asks for the case carrying the refund evidence, not the newest one", async () => {
  await run("admin");
  // The admin's question is "where is this refund's evidence", so the read filters to a case
  // carrying a state in the refund vocabulary and takes the most recently decided. The buyer's
  // question is "has this been answered", which is why that arm keeps the newest by openedAt.
  // The filter is the refund vocabulary itself, not "not null": a case decided with no
  // refund carries the literal "none" (case-decision.ts:1645, :1975), so a null check kept
  // every refused claim and the card drew a refund row for it.
  expect(db.order_cases.findFirst).toHaveBeenCalledWith({
    where: { orderId: oid, refundStatus: { in: ["refunded", "pending", "unverified", "manual", "manual_pending", "manual_settled", "failed", "disputed"] } },
    orderBy: { decidedAt: "desc" },
    select: { id: true, refundStatus: true, decisionOutcome: true, decidedAt: true, reasonCode: true },
  });
});

// Whether a person paid this case's refund, asked of the ledger because the case state cannot answer
// it: three writers set `manual_settled` and two of them pay nobody (row 2617). The card on this page
// names the payer, so it needs the fact, and it asks the same helper the case panel's read asks so the
// card and the panel cannot put two questions to the ledger.
it("carries whether a person paid the case's refund, from the ledger", async () => {
  db.ledger_entries.findFirst.mockResolvedValue({ id: "ledger-1" });

  const { res } = await run("admin");

  expect(res.json.mock.calls[0][0].order.handPayoutRecorded).toBe(true);
  expect(db.ledger_entries.findFirst).toHaveBeenCalledWith({
    where: { caseId: "64c1d2e3f4a5b6c7d8e9f0a1", entryType: "cod_settlement", direction: "debit" },
    select: { id: true },
  });
});

it("says no hand payout was recorded when the ledger holds no such debit", async () => {
  const { res } = await run("admin");

  expect(res.json.mock.calls[0][0].order.handPayoutRecorded).toBe(false);
});

// A failed lookup is not "no hand payout". The card prints a third word for an unanswered read, and
// it can only do that if the payload leaves the field off instead of answering false.
it("sends no flag when the ledger lookup fails, rather than answering that nobody paid", async () => {
  db.ledger_entries.findFirst.mockRejectedValue(new Error("the ledger is down"));

  const { res, next } = await run("admin");

  expect(next).not.toHaveBeenCalled();
  expect(res.json.mock.calls[0][0].order).not.toHaveProperty("handPayoutRecorded");
});

// The fake applies the query instead of recording it, so the tests below pin the selection
// and not only its shape. A filter the read drops therefore changes which row comes back
// here, which is what a shape assertion alone cannot see.
const applyCaseRead =
  (rows: any[]) =>
  ({ where, orderBy }: any) => {
    const filter = where?.refundStatus;
    const kept = rows.filter((row) => {
      if (!filter) return true;
      if (Array.isArray(filter.in)) return filter.in.includes(row.refundStatus);
      if ("not" in filter) return row.refundStatus !== filter.not;
      return true;
    });
    const key = Object.keys(orderBy ?? {})[0];
    const sorted = [...kept].sort((a: any, b: any) => {
      const av = a[key] ?? "";
      const bv = b[key] ?? "";
      return orderBy[key] === "desc" ? String(bv).localeCompare(String(av)) : String(av).localeCompare(String(bv));
    });
    return Promise.resolve(sorted[0] ?? null);
  };

it("answers with the decided case when a newer one is still open", async () => {
  // Two cases on one order: an older one decided with a refund, a newer one open with no
  // refund status. The newest-by-openedAt read returned the open one, so the header went
  // silent on exactly the orders a case is the evidence for.
  db.order_cases.findFirst.mockImplementation(applyCaseRead([
    { refundStatus: "refunded", decisionOutcome: "full_refund", decidedAt: "2026-12-10T09:00:00.000Z", reasonCode: "not_received", openedAt: "2026-12-10T08:00:00.000Z" },
    { refundStatus: null, decisionOutcome: null, decidedAt: null, reasonCode: null, openedAt: "2026-12-11T09:00:00.000Z" },
  ]));
  const { res } = await run("admin");
  expect(res.json.mock.calls[0][0].order.refundCaseStatus).toBe("refunded");
});

it("answers with the refunding case when a newer case decided nothing was refunded", async () => {
  // The shape that made the null filter useless: case-decision.ts writes "none" on a
  // decision that refunds nothing (:1645 initialises it, :1975 writes it), and that case is
  // DECIDED, so ordering by decidedAt desc puts it first. Without the vocabulary filter the
  // header reads "none" and, before the card's own guard, drew a refund row for an order
  // whose claim was refused. Both rows are decided, so the sort alone cannot separate them.
  db.order_cases.findFirst.mockImplementation(applyCaseRead([
    { refundStatus: "refunded", decisionOutcome: "full_refund", decidedAt: "2026-12-10T09:00:00.000Z", reasonCode: "not_received", openedAt: "2026-12-10T08:00:00.000Z" },
    { refundStatus: "none", decisionOutcome: "no_refund", decidedAt: "2026-12-11T09:00:00.000Z", reasonCode: "claim_refused", openedAt: "2026-12-11T08:00:00.000Z" },
  ]));
  const { res } = await run("admin");
  expect(res.json.mock.calls[0][0].order.refundCaseStatus).toBe("refunded");
});

it("answers with the order's own row when the case read fails", async () => {
  // The case read sits inside the handler's Promise.all, so a rejection used to reject the
  // whole detail: next(error) with no JSON at all, a 500 on a page that rendered before this
  // read existed. A read that fails is the same answer as a case that is not there - the field
  // is null and the card falls back to the order's own row - and the failure is logged, because
  // a read that keeps failing is not an order with no case.
  db.order_cases.findFirst.mockRejectedValue(new Error("mongo is down"));
  const { res, next } = await run("admin");
  expect(next).not.toHaveBeenCalled();
  expect(res.json).toHaveBeenCalledTimes(1);
  expect(res.json.mock.calls[0][0].order.refundCaseStatus).toBeNull();
});

// The read's filter pinned against the vocabulary rather than one state: the shape assertion
// above records the list it was handed, and a filter narrowed to a single state would still
// pass that. Every real state has to survive the read, because a case decided "manual_pending"
// is a refund by hand that the header must be able to name.
it.each([...REFUND_STATES])("carries a case decided %s through to the admin", async (state) => {
  db.order_cases.findFirst.mockImplementation(applyCaseRead([
    { refundStatus: state, decisionOutcome: "full_refund", decidedAt: "2026-12-11T09:00:00.000Z", reasonCode: null, openedAt: "2026-12-11T08:00:00.000Z" },
  ]));
  const { res } = await run("admin");
  expect(res.json.mock.calls[0][0].order.refundCaseStatus).toBe(state);
});

it("gives the buyer no case field, and still gives the buyer its own case answers", async () => {
  const { res } = await run("user");
  const order = res.json.mock.calls[0][0].order;
  expect(order).not.toHaveProperty("refundCaseStatus");
  // The card's payer fact is the admin's, like the case state beside it: the buyer's order page
  // reads the case row for its own copy, not this field.
  expect(order).not.toHaveProperty("handPayoutRecorded");
  expect(order).toHaveProperty("refundFailed");
  expect(order).toHaveProperty("caseDecision");
});

it("sends nothing of the case's decision, reason or figures with it", async () => {
  const { res } = await run("admin");
  const order = res.json.mock.calls[0][0].order;
  expect(order).not.toHaveProperty("caseDecision");
  expect(order).not.toHaveProperty("refundFailed");
  expect(order).not.toHaveProperty("reasonCode");
});

// The case the chargeback close leaves: the structured reason the writer sets
// (case-decision.ts:674-686), the operator reference beside it, and the order's own status
// cleared by the same transaction. The seller's payload must carry the reason and nothing else.
const sellerCase = {
  id: "case-older", orderId: oid, shopId: "shop-1", refundStatus: "manual_settled",
  decidedAt: "2026-12-10T10:00:00.000Z", openedAt: "2026-12-10T09:00:00.000Z",
  refundCloseReason: "chargeback_closed_without_payout",
  refundReference: caseChargebackRefundReference("private-transfer-reference"),
};

const setSellerOrderLoss = async () => {
  const row = await db.orders.findUnique();
  db.orders.findUnique.mockResolvedValue({ ...row, total: 500, chargebackLostMinor: 50000, refundStatus: null });
};

const pickSellerCase = (rows: any[]) => ({ where, orderBy, select }: any) => {
  const matching = rows.filter((row) =>
    (!where.orderId || row.orderId === where.orderId) &&
    (!where.shopId || row.shopId === where.shopId) &&
    (!where.refundStatus?.in || where.refundStatus.in.includes(row.refundStatus)),
  );
  for (const clause of [...orderBy].reverse()) {
    const [key, direction] = Object.entries(clause)[0] as [string, string];
    matching.sort((a, b) => direction === "desc" ? String(b[key]).localeCompare(String(a[key])) : String(a[key]).localeCompare(String(b[key])));
  }
  return Promise.resolve(matching.length ? Object.fromEntries(Object.keys(select).map((key) => [key, matching[0][key]])) : null);
};

it("sends the case's recorded close reason and none of its internals", async () => {
  await setSellerOrderLoss();
  db.order_cases.findFirst.mockImplementation(pickSellerCase([sellerCase]));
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
  expect(db.order_cases.findFirst.mock.calls[0][0].where).toMatchObject({ orderId: oid, shopId: "shop-1" });
  // The read asks for the structured column and never the reference: a payload cannot carry
  // what the query did not select.
  expect(db.order_cases.findFirst.mock.calls[0][0].select).toEqual({
    refundStatus: true,
    refundCloseReason: true,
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
    db.order_cases.findFirst.mockImplementation(pickSellerCase([{ ...sellerCase, refundCloseReason: null, refundReference }]));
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
  db.order_cases.findFirst.mockImplementation(pickSellerCase([{ ...sellerCase, refundCloseReason: null }]));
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
  db.order_cases.findFirst.mockImplementation(pickSellerCase([{
    ...sellerCase, refundStatus: "refunded", refundCloseReason: null, refundReference: "vodafone-1",
  }]));
  const { res } = await run("seller");
  const order = res.json.mock.calls[0][0].order;
  expect(order.refundCaseCloseReason).toBeNull();
  expect(orderPaymentSummary(order, true).note ?? "").not.toMatch(/closed after a chargeback/);
});

it("uses the newer refund case instead of borrowing the older case's chargeback close", async () => {
  await setSellerOrderLoss();
  db.order_cases.findFirst.mockImplementation(pickSellerCase([sellerCase, {
    ...sellerCase, id: "case-newer", refundStatus: "manual_pending",
    decidedAt: "2026-12-11T10:00:00.000Z", openedAt: "2026-12-11T09:00:00.000Z",
    refundCloseReason: null, refundReference: "a separate refund awaiting review",
  }]));
  const { res } = await run("seller");
  expect(res.json.mock.calls[0][0].order.refundCaseCloseReason).toBeNull();
});

it("does not read another shop's case", async () => {
  await setSellerOrderLoss();
  db.order_cases.findFirst.mockImplementation(pickSellerCase([
    { ...sellerCase, id: "case-foreign", shopId: "shop-2", decidedAt: "2026-12-12T12:00:00.000Z" },
  ]));
  const { res } = await run("seller");
  expect(res.json.mock.calls[0][0].order.refundCaseCloseReason).toBeNull();
});

it("does not expose the seller reason to the other audiences or after the loss is cleared", async () => {
  for (const role of ["seller", "user", "admin"]) {
    db.order_cases.findFirst.mockResolvedValue(sellerCase);
    const { res } = await run(role);
    const order = res.json.mock.calls[0][0].order;
    if (role === "seller") {
      expect(order.refundCaseCloseReason).toBeNull();
      expect(db.order_cases.findFirst).not.toHaveBeenCalled();
    } else {
      expect(order).not.toHaveProperty("refundCaseCloseReason");
    }
  }
});

it("says null rather than staying silent when the order has no case", async () => {
  db.order_cases.findFirst.mockResolvedValue(null);
  const { res } = await run("admin");
  // Null, not absent: the card reads "no case spoke" and "the case could not be read" the
  // same way, and neither may be rendered as the case saying nothing happened.
  expect(res.json.mock.calls[0][0].order.refundCaseStatus).toBeNull();
});
