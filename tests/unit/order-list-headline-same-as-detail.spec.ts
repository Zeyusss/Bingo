// One order, two screens: the buyer's list and the order's own page must read one headline,
// from one reader, rather than each deriving its own word.
//
// Before this the list had no headline at all. It built a word from `status` through
// refundWordInsteadOfPaid, while the page printed the fold's sentence, so one order could
// read "Paid" in the list and "Refund issued" on its own page - a contradiction the buyer
// sees. The assertion below is not that the two strings are equal today: it is that both
// come out of the same call, so a second derivation anywhere shows up as a difference the
// moment the two readings disagree.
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
    orders: { findMany: jest.fn(), findUnique: jest.fn(), aggregateRaw: jest.fn(async () => []) },
    order_events: { findMany: jest.fn(async () => []) },
    // The list and the detail both read cases through the both-types aggregation now.
    order_cases: {
      findMany: jest.fn(async () => []),
      findFirst: jest.fn(async () => null),
      aggregateRaw: jest.fn(async () => []),
    },
    ledger_entries: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null) },
    products: { findMany: jest.fn(async () => []) },
    shops: { findUnique: jest.fn(async () => ({ id: "shop-1", sellerId: "seller-1", name: "Shop" })) },
    address: { findUnique: jest.fn(async () => null) },
    discount_codes: { findUnique: jest.fn(async () => null) },
    users: { findUnique: jest.fn(async () => ({ id: "buyer-1", name: "Buyer" })) },
  },
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error {
    couponCode = "";
    orderId = "";
    reason = "cap";
  },
}));

import prisma from "@packages/libs/prisma";
import { getUserOrders, getOrderDetails } from "../../apps/order-service/src/controllers/order";
import { LEGACY_RECORD_SENTENCE, ORDER_HEADLINE_UNAVAILABLE } from "@packages/utils/order-headline";
import { orderStatusLabel } from "@packages/utils/order-status";
import { BUYER_CHARGEBACK_LOST_LABEL, BUYER_DISPUTED_OPEN_SENTENCE, CHARGEBACK_LOST_LINE, refundLineFor } from "@packages/utils/refund-copy";
import { guardSharedDouble } from "../helpers/shared-double-guard";

// The hand words, as the copy module writes them.
const HAND_OWED =
  "The money is still owed to you. Our team pays these back by hand rather than through your payment method.";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const OID = "64b7f0f0f0f0f0f0f0f0f0f0";
const req = (params: Record<string, any> = {}) =>
  ({ role: "user", user: { id: "buyer-1" }, query: {}, params } as any);

// The row both endpoints read. The money is fully back - the committed figure and the
// marker are at the order's total, and the status column says "refunded" - and the log
// carries one placement event, so the fold has something to read and the projection is
// stale (null), which is what sends both handlers to the events.
const orderRow = (over: Record<string, any> = {}) => ({
  id: OID,
  orderNumber: "B-1042",
  userId: "buyer-1",
  shopId: "shop-1",
  status: "Paid",
  deliveryStatus: "Delivered",
  paymentMethod: "Credit Card",
  total: 500,
  discountAmount: 0,
  createdAt: new Date("2026-12-01T10:00:00Z"),
  estimatedDeliveryAt: null,
  estimatedDeliverySource: null,
  refundStatus: "refunded",
  refundSettledMinor: 50_000,
  stateProjection: null,
  stateVersion: 3,
  items: [{ productId: "product-1", quantity: 1, price: 500 }],
  shippingAddressSnapshot: null,
  ...over,
});

const placedEvent = {
  orderId: OID,
  seq: 1,
  kind: "placed",
  actorType: "buyer",
  at: new Date("2026-12-01T10:00:00Z"),
  data: { paymentTerms: "prepaid" },
};

const listOnce = async (row: any, events: any[] = [placedEvent]) => {
  db.orders.findMany.mockResolvedValue([row]);
  db.order_events.findMany.mockResolvedValue(events);
  db.order_cases.findMany.mockResolvedValue([]);
  db.order_cases.aggregateRaw.mockResolvedValue([]);
  db.ledger_entries.findMany.mockResolvedValue([]);
  const res = makeRes();
  await getUserOrders(req(), res, jest.fn());
  return res.json.mock.calls[0][0].orders[0];
};

// The role decides which reading the page is served: `getOrderDetails` derives the audience
// from the authenticated role (`req.role === "seller" ? "seller" : ... : "buyer"`), so the same
// row can be read as the buyer and as staff here without a second fixture.
const detailOnce = async (row: any, events: any[] = [placedEvent], role = "user") => {
  db.orders.findUnique.mockResolvedValue(row);
  db.order_events.findMany.mockResolvedValue(events);
  db.order_cases.findFirst.mockResolvedValue(null);
  db.order_cases.aggregateRaw.mockResolvedValue([]);
  db.ledger_entries.findFirst.mockResolvedValue(null);
  const res = makeRes();
  const next = jest.fn();
  // The seller reading also has to own the shop the row belongs to, or the page refuses before
  // it ever builds a headline - the mocked shop's seller is `seller-1`.
  await getOrderDetails(
    {
      ...req({ id: OID }),
      role,
      user: { id: role === "seller" ? "seller-1" : "buyer-1" },
      // The seller's page reads its shop from `req.seller`, so the seller reading needs one.
      ...(role === "seller" ? { seller: { id: "seller-1" } } : {}),
    },
    res,
    next,
  );
  if (next.mock.calls.length) throw next.mock.calls[0][0];
  if (!res.json.mock.calls.length) throw new Error(`detail did not answer; status calls: ${JSON.stringify(res.status.mock.calls)}`);
  const payload = res.json.mock.calls[0][0];
  if (!payload?.order) throw new Error(`no order in payload: ${JSON.stringify(payload)}`);
  return payload.order;
};
beforeEach(() => {
  jest.clearAllMocks();
  db.ledger_entries.findFirst.mockReset();
  db.ledger_entries.findFirst.mockImplementation(async () => null);
  db.ledger_entries.findMany.mockReset();
  db.ledger_entries.findMany.mockImplementation(async () => []);
  db.order_cases.aggregateRaw.mockReset();
  db.order_cases.aggregateRaw.mockImplementation(async () => []);
  db.order_cases.findFirst.mockReset();
  db.order_cases.findFirst.mockImplementation(async () => null);
  db.order_cases.findMany.mockReset();
  db.order_cases.findMany.mockImplementation(async () => []);
  db.order_events.findMany.mockReset();
  db.order_events.findMany.mockImplementation(async () => []);
  db.orders.findMany.mockReset();
  db.orders.findUnique.mockReset();
});

// The mocked client is created once at module load and never re-created, so its members outlive a
// case, and this file's beforeEach used to clear the calls and install nothing. Both the list and the
// detail arm eight members through their own helpers, so the case after one of them started on the
// previous case's answers; the guard named all eight on the second case. They are put back here, with
// the answer the module declared for each, and per the rule a member a file resets is not watched.
// The five no case arms are watched, so a case that starts arming one is caught.
guardSharedDouble("order-list-headline client", prisma as any, [
  "products.findMany",
  "shops.findUnique",
  "address.findUnique",
  "discount_codes.findUnique",
  "users.findUnique",
]);


it("reads one headline on the list and on the order's own page", async () => {
  const row = orderRow();

  const listed = await listOnce(row);
  const page = await detailOnce(orderRow());

  expect(listed.orderHeadline).toBeTruthy();
  // The same answer, from the same reader - not two derivations that happen to agree.
  expect(listed.orderHeadline).toEqual(page.orderHeadline);
  // And it is not the status column's word wearing a different name: the list used to print
  // exactly that, which is how one order came to read two ways.
  expect(listed.orderHeadline.label).not.toBe(orderStatusLabel(row.status));
});

it("reads the log's pending refund, not the column's Paid, on both screens", async () => {
  // The pair where the column would win if the shared rule regressed: the log carries a
  // `refund_committed`, so the fold says the money is promised and not paid, and the status column
  // still says Paid because nothing moved it. `refundWordInsteadOfPaid` speaks only when the column
  // word is "Paid" and the view has something to say, and `refundViewOf` reads the fold when the
  // payload carries one - which is the rule this case holds.
  const row = () => orderRow({ status: "Paid", refundStatus: null, refundSettledMinor: null });
  const committed = {
    orderId: OID,
    seq: 2,
    kind: "refund_committed",
    actorType: "admin",
    at: new Date("2026-12-02T10:00:00Z"),
    data: { amountMinor: 30_000, window: "manual_pending" },
  };

  const listed = await listOnce(row(), [placedEvent, committed]);
  const page = await detailOnce(row(), [placedEvent, committed]);

  // Both screens say the same thing about it, and neither says the column's word: the column is
  // "Paid" and the money is promised, not paid.
  expect(orderStatusLabel(row().status)).toBe("Paid");
  expect(listed.orderHeadline).toEqual(page.orderHeadline);
  expect(listed.orderHeadline.label).not.toBe("Paid");
  expect(listed.orderHeadline.label.toLowerCase()).toContain("refund");
});

it("answers a silent log the same way on both screens", async () => {
  // No log rows, no cached fold, and the row's own delivery column silent too: there is
  // nothing to say about this order, so both screens say the constant rather than a guess.
  // The row used to carry a delivery step here, which is the shape the case below covers.
  const silent = () =>
    orderRow({ stateProjection: null, stateVersion: 0, refundStatus: null, refundSettledMinor: null, deliveryStatus: null });

  const listed = await listOnce(silent(), []);
  const page = await detailOnce(silent(), []);

  expect(listed.orderHeadline).toEqual(page.orderHeadline);
  expect(listed.orderHeadline).toEqual(ORDER_HEADLINE_UNAVAILABLE);
});

it("says the step a legacy row's own record has, on both screens", async () => {
  // The row the live pass found: no log at all, and the delivery column says Shipped. #1634
  // answered it with ORDER_HEADLINE_UNAVAILABLE - "we cannot show this order's status" - about
  // an order whose own record states the step. A fact in its own right is not a guess, and the
  // sentence says which source it is: the record, not the progress.
  const legacy = () => orderRow({ stateProjection: null, stateVersion: 0, refundStatus: null, refundSettledMinor: null, deliveryStatus: "Shipped" });

  const listed = await listOnce(legacy(), []);
  const page = await detailOnce(legacy(), []);

  expect(listed.orderHeadline).toEqual(page.orderHeadline);
  expect(listed.orderHeadline.label).toBe("Shipped");
  expect(listed.orderHeadline.sentence).toBe(LEGACY_RECORD_SENTENCE);
  expect(listed.orderHeadline).not.toEqual(ORDER_HEADLINE_UNAVAILABLE);
});

it("answers an order whose kinds this build cannot read from the same reader", async () => {
  // A log the fold cannot classify: the state comes back with unknownKinds, and the page
  // says the status may be behind rather than inventing one. The list must not answer it a
  // second way.
  const unknownKinds = [
    placedEvent,
    { orderId: OID, seq: 2, kind: "a_kind_from_a_newer_build", actorType: "system", at: new Date(), data: null },
  ];
  const listed = await listOnce(orderRow(), unknownKinds);
  const page = await detailOnce(orderRow(), unknownKinds);

  expect(listed.orderHeadline).toEqual(page.orderHeadline);
  expect(listed.orderHeadline.label).toBeTruthy();
});

// The two shapes the live pass found. Both printed "Payment disputed" before this cut - the
// word the list derived from the money fact - and the headline gave them something worse.
//
// Both shapes now read differently for the buyer than for staff, and the difference is the
// point: the buyer is the audience that acts on the word, so the buyer gets the word the row's
// own token supports - "Payment reversed" only where a loss is recorded, and the open-dispute
// sentence that claims the dispute is with the bank rather than that the bank is taking the
// money back. Staff keep the vocabulary they had, because the staff sentence names the
// mechanism they act on. Each case below therefore states both readings on the same row.
const shippedThen = (over: Record<string, any>) => ({
  orderId: OID,
  seq: 0,
  actorType: "system",
  at: new Date("2026-12-01T11:00:00Z"),
  data: null,
  ...over,
});
const paidAndShipped = [
  placedEvent,
  shippedThen({ seq: 2, kind: "payment_settled" }),
  shippedThen({ seq: 3, kind: "shipped", actorType: "seller", at: new Date("2026-12-02T09:00:00Z") }),
];

it("does not let a shipment stand in for a payment the bank took back", async () => {
  // Shape one: refundStatus is null, so the money fact lives in the log's chargeback event,
  // and the order is shipped. The headline kept the step's word - "Shipped" - and put the
  // dispute nowhere the list could read it, so a chargeback disappeared from the list while
  // the order's own page still explained it. The money outranks the delivery step now.
  const lost = () => orderRow({
    refundStatus: null,
    refundSettledMinor: null,
    deliveryStatus: "Shipped",
    chargebackLostAt: new Date("2026-12-03T09:00:00Z"),
    chargebackLostMinor: 50_000,
  });
  const events = [...paidAndShipped, shippedThen({ seq: 4, kind: "chargeback_lost" })];

  const listed = await listOnce(lost(), events);
  const page = await detailOnce(lost(), events);
  const staffPage = await detailOnce(lost(), events, "seller");

  expect(listed.orderHeadline).toEqual(page.orderHeadline);
  // The buyer's word, on a row the bank has ruled on: "reversed" is the claim the recorded loss
  // supports, and it is the buyer who needs it - the money is not coming back.
  expect(listed.orderHeadline.label).toBe(BUYER_CHARGEBACK_LOST_LABEL);
  // The staff reading of the same row keeps the word staff have always had: their screens are
  // not where the buyer is told what happened to their money.
  expect(staffPage.orderHeadline.label).toBe("Payment disputed");
  // The row is shipped and that is not what the list says: the step may not speak for the money.
  expect(listed.orderHeadline.label).not.toBe("Shipped");
  // And the fact itself travels with the label, for the second line the list prints under it.
  expect(listed.orderHeadline.refundDetail?.sentence).toBe(CHARGEBACK_LOST_LINE);
  expect(staffPage.orderHeadline.refundDetail?.sentence).toBe(CHARGEBACK_LOST_LINE);
});

it("keeps the open-dispute tense on a shipped row the bank has not decided", async () => {
  // The same shape before the bank answers: the label is the same money word, and the sentence
  // is the in-flight one. A row that printed the loss line here would tell a buyer their money
  // was gone while the bank was still deciding.
  //
  // The tense moved with the cut that shut the door. Both sentences used to say the bank "is taking
  // this payment back", which is a claim about what the bank is doing; the token behind them is
  // written when a dispute OPENS and again when it is LOST, so it proves a dispute touched the
  // payment and nothing more. What the open state still has to say - and what this case pins - is
  // that the chargeback is open and no refund can be issued, present tense, in the buyer's second
  // person and in staff's third, and never the completed line.
  const open = () => orderRow({ refundStatus: null, refundSettledMinor: null, deliveryStatus: "Shipped" });
  const events = [...paidAndShipped, shippedThen({ seq: 4, kind: "chargeback_opened" })];

  const listed = await listOnce(open(), events);
  const page = await detailOnce(open(), events);
  const staffPage = await detailOnce(open(), events, "seller");

  expect(listed.orderHeadline).toEqual(page.orderHeadline);
  expect(listed.orderHeadline.label).toBe("Payment disputed");
  // The buyer's sentence says only what the row knows - a dispute is with the bank - while the
  // staff sentence keeps naming the mechanism, because staff act on it.
  expect(listed.orderHeadline.refundDetail?.sentence).toBe(BUYER_DISPUTED_OPEN_SENTENCE);
  // The buyer's line addresses their own bank, and says the door is shut rather than that a refund
  // is on its way - which is the difference between this and the completed sentence.
  expect(listed.orderHeadline.refundDetail?.sentence).toContain("chargeback is open with your bank");
  expect(listed.orderHeadline.refundDetail?.sentence).not.toBe(CHARGEBACK_LOST_LINE);
  expect(staffPage.orderHeadline.refundDetail?.sentence).toBe(refundLineFor("disputed"));
  // Staff keep their own wording - the mechanism, in the third person - and it is the open state's
  // sentence too: no claim about what the bank is doing, and no completion.
  expect(staffPage.orderHeadline.refundDetail?.sentence).toContain("while the bank's chargeback is open");
  expect(staffPage.orderHeadline.refundDetail?.sentence).not.toBe(CHARGEBACK_LOST_LINE);
  expect(staffPage.orderHeadline.refundDetail?.sentence).not.toContain("is taking this payment back");
});

it("takes a dispute from the order's own column when there is no log to fold", async () => {
  // Shape two, and the worse of the two: no events and no cached fold, so the state is null and
  // the arm answered ORDER_HEADLINE_UNAVAILABLE - "we cannot show this order's status" - about a
  // row whose own refundStatus says the payment is disputed. The list used to print that word.
  const noLog = () => orderRow({
    stateProjection: null,
    stateVersion: 0,
    refundStatus: "disputed",
    refundSettledMinor: null,
  });

  const listed = await listOnce(noLog(), []);
  const page = await detailOnce(noLog(), []);
  const staffPage = await detailOnce(noLog(), [], "seller");

  expect(listed.orderHeadline).toEqual(page.orderHeadline);
  expect(listed.orderHeadline.label).toBe("Payment disputed");
  expect(listed.orderHeadline.label).not.toBe(ORDER_HEADLINE_UNAVAILABLE.label);
  expect(listed.orderHeadline.refundDetail?.sentence).toBe(BUYER_DISPUTED_OPEN_SENTENCE);
  expect(staffPage.orderHeadline.refundDetail?.sentence).toBe(refundLineFor("disputed"));
});

// The strip's buckets take the log wherever the log speaks about delivery.
it("refuses a delivered column over a log that says the parcel shipped", async () => {
  // A stale column: the log has the ship event and no delivery, the column says Delivered. The
  // log speaks about delivery, so the column does not get to answer here - that is the reading
  // the other way round from the one below, and both have to hold.
  const staleColumn = () => orderRow({ deliveryStatus: "Delivered", refundStatus: null, refundSettledMinor: null });
  const events = [placedEvent, shippedThen({ seq: 2, kind: "payment_settled" }), shippedThen({ seq: 3, kind: "shipped", actorType: "seller", at: new Date("2026-12-02T09:00:00Z") })];

  const listed = await listOnce(staleColumn(), events);

  expect(listed.orderStage).toBe("in_progress");
});

it("takes the column when the log holds no delivery fact at all", async () => {
  // The row above, one event fewer: a log with only the placement is a log that says nothing
  // about delivery, so the column answers - and it says the parcel arrived.
  const deliveredColumn = () => orderRow({ deliveryStatus: "Delivered", refundStatus: null, refundSettledMinor: null });

  const listed = await listOnce(deliveredColumn(), [placedEvent]);

  expect(listed.orderStage).toBe("completed");
});

it("counts a delivered order that was later refunded as completed", async () => {
  // The decision behind the strip: the buckets count the order's life, not its money. The
  // parcel arrived, so it is completed, whatever the refund says afterwards.
  const deliveredThenRefunded = () => orderRow({
    deliveryStatus: "Delivered",
    refundStatus: "refunded",
    refundSettledMinor: 50_000,
  });
  const events = [
    placedEvent,
    shippedThen({ seq: 2, kind: "payment_settled" }),
    shippedThen({ seq: 3, kind: "shipped", actorType: "seller", at: new Date("2026-12-02T09:00:00Z") }),
    shippedThen({ seq: 4, kind: "delivered", actorType: "seller", at: new Date("2026-12-03T09:00:00Z") }),
    shippedThen({ seq: 5, kind: "refund_settled", at: new Date("2026-12-04T09:00:00Z"), data: { amountMinor: 50_000, full: true } }),
  ];

  const listed = await listOnce(deliveredThenRefunded(), events);

  expect(listed.orderStage).toBe("completed");
});

// The strip's number and the row's word agree on the legacy rows too.
it("counts a legacy row whose record says Delivered as completed", async () => {
  // No log, column Delivered: the headline already says "Delivered" from the record, so the
  // strip has to count it as completed rather than as in progress three inches above.
  const legacy = () => orderRow({ stateProjection: null, stateVersion: 0, refundStatus: null, refundSettledMinor: null, deliveryStatus: "Delivered" });

  const listed = await listOnce(legacy(), []);

  expect(listed.orderHeadline.label).toBe("Delivered");
  expect(listed.orderStage).toBe("completed");
});

it("counts a delivered row whose log only holds a refund as completed", async () => {
  // ORD-1120's shape: the column says Delivered, the log holds one refund event and nothing
  // about delivery. A log that holds money events is not a log that speaks about delivery, so
  // the record answers - and the row counts as completed rather than in progress beside a
  // headline that already says "Delivered".
  const refundOnlyLog = () => orderRow({
    stateProjection: null,
    stateVersion: 0,
    refundStatus: "refunded",
    refundSettledMinor: 50_000,
    deliveryStatus: "Delivered",
  });
  const events = [
    placedEvent,
    { orderId: OID, seq: 2, kind: "refund_settled", actorType: "system", at: new Date("2026-12-04T09:00:00Z"), data: { amountMinor: 50_000, full: true } },
  ];

  const listed = await listOnce(refundOnlyLog(), events);

  expect(listed.orderStage).toBe("completed");
  // The row itself names the money - the refund outranks the step, which is the headline's own
  // precedence - while the strip counts the life. Two different questions, one row.
  expect(listed.orderHeadline.label).toBe("Refund issued");
});

it("says a person pays it, on both screens, when the row is hand-pending", async () => {
  const row = () => orderRow({
    status: "Paid",
    total: 80,
    refundStatus: "manual_pending",
    refundedMinor: 8000,
    refundSettledMinor: 0,
  });
  const committed = {
    orderId: OID,
    seq: 2,
    kind: "refund_committed",
    actorType: "admin",
    at: new Date("2026-12-02T10:00:00Z"),
    data: { amountMinor: 8000, window: "manual_pending" },
  };

  const listed = await listOnce(row(), [placedEvent, committed]);
  const page = await detailOnce(row(), [placedEvent, committed]);

  expect(listed.orderHeadline.sentence).toBe(HAND_OWED);
  expect(page.orderHeadline.sentence).toBe(HAND_OWED);
  expect(listed.orderHeadline.label).toBe("Refund by hand");
  expect(listed.orderHeadline.sentence).not.toContain("still watching it");
});

it("reads the log's window over a column that is behind it", async () => {
  // The same log as the case above, and a column that has not caught up: `pending` where the log
  // names the hand window. Before the fold read the window these two rows were two sentences,
  // because the column decided; now the log decides, and the column is what it is here - a summary
  // that lags the record. The other reading would let the column veto the log whenever it
  // disagreed, which leaves the fold reading the column, just less often, and it tells a buyer on
  // this row that the system is still watching when nothing is.
  const row = () => orderRow({ status: "Paid", total: 80, refundStatus: "pending", refundSettledMinor: 0 });
  const committed = {
    orderId: OID,
    seq: 2,
    kind: "refund_committed",
    actorType: "admin",
    at: new Date("2026-12-02T10:00:00Z"),
    data: { amountMinor: 8000, window: "manual_pending" },
  };

  const listed = await listOnce(row(), [placedEvent, committed]);
  const page = await detailOnce(row(), [placedEvent, committed]);

  // The pair above and this one now differ only in the column and read the same sentence, which is
  // the fact worth pinning: the log's window outranks a column that is behind it.
  expect(listed.orderHeadline.sentence).toBe(HAND_OWED);
  expect(page.orderHeadline.sentence).toBe(HAND_OWED);
  expect(listed.orderHeadline.sentence).not.toContain("still watching it");
});

it("keeps the provider sentence on both screens when the log names the provider window", async () => {
  // The other half of the precedence above, and the reason this file still pins the provider
  // sentence after the column stopped deciding: a log naming the provider window is the record
  // saying a provider holds this refund, so the buyer reads the provider sentence on both screens.
  //
  // The rule is asymmetric, and it is worth saying in those terms rather than as "the log wins":
  // the log can add a hand answer, the column can give one, and NEITHER can force the provider
  // sentence over the other's hand answer. `refundHandPaid` is a disjunction for that reason, and
  // it is what keeps a handoff row - column `manual_pending`, log still naming the provider window
  // - payable. So this case pins the log's provider window over a column that agrees, the case
  // above pins the log's hand window over a column that lags, and the shape neither covers is a
  // column that gives the hand answer over a log that does not: the column wins there, and that is
  // correct rather than a gap. Without this case the file would only ever prove the hand answer,
  // and a change that made every commitment read as hand pay would pass it.
  const row = () => orderRow({ status: "Paid", total: 80, refundStatus: "pending", refundSettledMinor: 0 });
  const committed = {
    orderId: OID,
    seq: 2,
    kind: "refund_committed",
    actorType: "admin",
    at: new Date("2026-12-02T10:00:00Z"),
    data: { amountMinor: 8000, window: "pending" },
  };

  const listed = await listOnce(row(), [placedEvent, committed]);
  const page = await detailOnce(row(), [placedEvent, committed]);

  expect(listed.orderHeadline.sentence).toContain("still watching it");
  expect(page.orderHeadline.sentence).toContain("still watching it");
});
