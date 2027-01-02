// What an order looks like to each audience (row 231).
//
// Three screens read an order and each used to get every column plus the whole
// address row: the buyer's own page carried the reconciliation stamps, the
// refund bookkeeping and the payment intent id. These specs assert the response
// shape field by field, per audience, so a field added back to the spread fails
// here instead of shipping.
jest.mock("stripe", () => {
  return class StripeMock {
    webhooks = { constructEvent: jest.fn() };
  };
}, { virtual: true });

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn(), ttl: jest.fn() },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    // The buyer's detail now reads the dispute row for the figure the bank took, which its page prints.
    // No dispute on these fixtures, so the double answers "none" and the payload carries null.
    chargeback_disputes: { findFirst: jest.fn(async () => null) },
    order_events: { findMany: jest.fn(async () => []) },
    // The shop-scope read: orders keyed two ways. Nothing string-keyed in these fixtures.
    orders: { findUnique: jest.fn(), findMany: jest.fn(), count: jest.fn(), aggregateRaw: jest.fn(async () => []) },
    shops: { findUnique: jest.fn() },
    address: { findUnique: jest.fn() },
    discount_codes: { findUnique: jest.fn() },
    products: { findMany: jest.fn() },
    notifications: { create: jest.fn() },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    ledger_entries: { findFirst: jest.fn(), findMany: jest.fn() },
    // `aggregateRaw` answers the both-types case reads (order-case-rows.ts); `findFirst` and
    // `findMany` stay on the double because the specs still assert what is NOT asked of them.
    order_cases: { findFirst: jest.fn(), findMany: jest.fn(), aggregateRaw: jest.fn(async () => []) },
    help_requests: { findFirst: jest.fn() },
  },
}));

jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: jest.fn(),
  refundAlreadyIssued: jest.fn(),
}));

jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));

jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({
    info: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }),
}));

import { PART_REFUND_STATE_SENTENCE } from "@packages/utils/refund-copy";
import prisma from "@packages/libs/prisma";
import { refundedSettledSentence } from "../../packages/utils/refund-copy";
import {
  deriveOrderState,
  deriveOrderStateFromProjection,
  projectOrderState,
} from "@packages/utils/order-state";
import {
  getOrderDetails,
  getUserOrders,
  getRecentOrders,
  getSellerOrders,
  getAdminOrders,
  ORDER_ADMIN_RELEASE_REFUSAL_VIEW,
} from "../../apps/order-service/src/controllers/order";
import {
  orderDetailSelect,
  orderListQuerySelect,
  orderListSelect,
} from "../../apps/order-service/src/controllers/order/orders";

const db = prisma as any;

const ORDER_ID = "6512a1b2c3d4e5f60718293a";
const BUYER_ID = "6512a1b2c3d4e5f60718293b";

// A row with every column the schema has, not only the ones the projection
// asks for: the response must be decided by the projection, not by what the
// database happened to hand back.
const fullOrderRow = () => ({
  id: ORDER_ID,
  orderNumber: "ORD-1042",
  shopId: "6512a1b2c3d4e5f60718293c",
  userId: BUYER_ID,
  products: ["6512a1b2c3d4e5f60718293d"],
  total: 250,
  status: "Paid",
  sessionId: "cs_test_1",
  paymentIntentId: "pi_1",
  deliveryStatus: "Ordered",
  estimatedDeliveryAt: new Date("2026-12-12T00:00:00Z"),
  estimatedDeliverySource: "seller",
  address: "old free-text address",
  paymentMethod: "Credit Card",
  couponCode: "SAVE10",
  discount: 10,
  shippingFee: 25,
  notes: "leave at the door",
  shippingAddressId: "6512a1b2c3d4e5f60718293e",
  shippingAddressSnapshot: {
    name: "Zeyad",
    phone: "+201000000000",
    street: "1 Market St",
    city: "Cairo",
    country: "EG",
    zip: "44621",
    userId: BUYER_ID,
    label: "home",
    isDefault: true,
  },
  discountAmount: 10,
  createdAt: new Date("2026-12-01T10:00:00Z"),
  updatedAt: new Date("2026-12-01T11:00:00Z"),
  isDeleted: false,
  deletedAt: null,
  refundStatus: "manual",
  refundNote: "provider refused",
  refundOwedMinor: 25000,
  refundedMinor: 0,
  refundAttempts: 4,
  refundLastAttemptAt: new Date("2026-12-02T10:00:00Z"),
  needsReconciliationAt: new Date("2026-12-02T09:00:00Z"),
  reconciliationReason: "stock released",
  reconciliationClearedAt: null,
  reconciliationClearedBy: null,
  reconciliationClearedReason: null,
  // The refusal a person owes. On the row, because the release wrote it there; a
  // screen reading it is the whole point of the three fields.
  releaseRefusedAt: new Date("2026-12-08T21:12:00Z"),
  releaseRefusedReason: "earning_unknown",
  releaseRefusedCaseId: "6512a1b2c3d4e5f607182944",
  items: [
    {
      id: "6512a1b2c3d4e5f60718293f",
      orderId: ORDER_ID,
      productId: "6512a1b2c3d4e5f60718293d",
      quantity: 2,
      price: 125,
      selectedOptions: { size: "M" },
      personalizationData: { text: "Happy birthday" },
      variantKey: "size=M",
      createdAt: new Date("2026-12-01T10:00:00Z"),
    },
  ],
});

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

// The support read asks for a case with one $in holding both forms of the order's id - the
// ObjectId Prisma writes and the plain string a row inserted outside it carries - so a stub
// that answered rows regardless would pass for a read that never looked. This answers the
// pipeline it is handed: rows only when the order id given here is one of the values the
// match asks for, in either form, and only when the status asked for is the row's own.
const mockOrderCase = (
  orderId: string,
  row: { status: string; openedAt: Date; refundStatus?: string } | null,
) => {
  db.order_cases.aggregateRaw.mockImplementation(async (args: any) => {
    const match = args?.pipeline?.[0]?.$match ?? {};
    const asked: unknown[] = Array.isArray(match.orderId?.$in) ? match.orderId.$in : [];
    // Both forms, not either: the read's whole point is that it asks for the ObjectId form and
    // the plain string in one $in, so a fixture satisfied by one of them would go on passing
    // after the other was dropped.
    const wanted =
      asked.includes(orderId) && asked.some((value) => (value as any)?.$oid === orderId);
    // The double answers the pipeline it was handed, the way Mongo would: a status condition,
    // if the query carries one, hides rows outside it. That is what makes the case below
    // meaningful - putting the filter back reds it here rather than only against a real
    // database.
    const statuses: unknown[] | null = Array.isArray(match.status?.$in) ? match.status.$in : null;
    if (!wanted || !row) return null;
    if (statuses && !statuses.includes(row.status)) return null;
    // The refund state only when the read asked for it, the way Mongo answers a $project: a read
    // that dropped the key gets a row without it, which is what makes the case below red rather
    // than pass on a double that hands out every field regardless of what was asked.
    const askedForRefundState = Boolean(
      (args?.pipeline ?? []).some((stage: any) => stage?.$project?.refundStatus),
    );
    return [{
      status: row.status,
      openedAt: { $date: row.openedAt.toISOString() },
      ...(askedForRefundState && row.refundStatus !== undefined ? { refundStatus: row.refundStatus } : {}),
    }];
  });
};

const runDetail = async (role: "user" | "seller" | "admin", user = { id: BUYER_ID, isDeleted: false }) => {
  const res = makeRes();
  const next = jest.fn();
  await getOrderDetails(
    {
      role,
      user,
      seller: { id: "seller-1" },
      params: { id: ORDER_ID },
    } as any,
    res,
    next,
  );
  expect(next).not.toHaveBeenCalled();
  return res.json.mock.calls[0][0].order;
};

const BUYER_KEYS = [
  // The delivery charge as it was copied onto the order at checkout, in piasters. Every audience
  // reads it: the buyer's cash-on-delivery line prints it, the seller's order row prints it marked
  // as collected for delivery rather than earned, and the admin's detail reads it beside the total.
  // It is a column on the order and never a join - a zone's price an admin edits tomorrow must not
  // re-price an order placed today.
  "shippingFeeMinor",
  // Row 1357: the code string the order itself holds. It was the admin's alone (row 1355) until
  // the buyer's page needed a coupon fact that is true of the sale - the code row's terms are the
  // code's terms today, which stops being the sale's once a seller edits them.
  "couponCodeUsed",
  // Row 1357, the second field: the coupon's terms as they were at the sale, shaped from the
  // order's `couponSnapshot`. Null on an order placed before the snapshot existed, and null is
  // "not recorded" - a surface must not fall back to `couponCode`, which still travels and is the
  // code's terms today.
  "couponTerms",
  // The state derived from the order's own history, and the two facts that go with
  // it: whether the log had anything to read, and who cancelled when it did. The
  // page renders its status from these rather than from `status`/`deliveryStatus`.
  "cancelledBy",
  // Row 2222: why it was cancelled. The buyer's status sentence branches on it, so a shop an
  // operator closed and an order a newer checkout replaced stop reading identically.
  "cancelledCause",
  // Row 2222: and whether the refund went through, because the shop-closed sentence promises the
  // money only when the event says it went back.
  "cancelledRefunded",
  "state",
  "stateKnown",
  // The decision the order's case reached: a no_refund decision writes nothing on
  // the order, so the page could not tell an unanswered case from a refused one.
  "caseDecision",
  "couponCode",
  "createdAt",
  // Whether a delivery case is open: the buyer's page decides from it whether
  // "There's a problem" is still available, so it cannot come from page state
  // alone.
  "deliveryDisputedAt",
  "deliveryStatus",
  "discountAmount",
  "estimatedDeliveryAt",
  "estimatedDeliverySource",
  "id",
  "items",
  // The number the buyer reads out, and the one the seller and the admin screens print for the
  // same order. It is on every audience's line view on purpose - see ORDER_LINE_VIEW - so it
  // belongs in the shared list rather than in one audience's extras.
  "orderNumber",
  // Row 1184: the buyer's page has to stop promising that a declined order closes
  // itself once a person is holding it. This boolean is the only thing that tells it:
  // the stamp's name, its timestamp and its reason stay server-side, and nothing the
  // page renders names reconciliation.
  "underReview",
  "paymentMethod",
  // How the refund was paid and whether it failed: the buyer's page says "cash"
  // or "card" from the settlement row and reads the case's refundStatus for a
  // failed attempt, so both come from this projection.
  "refundFailed",
  "refundMethod",
  // The refusal stamp. The page cannot tell a refund the provider refused from one a person owes
  // without it - `refundStatus` reads `manual` for both, and `refundFailed` folds the case's own
  // failure in with it - so the field travels on the buyer's detail. Read through
  // `providerRefusedRefund`, which pairs it with the status, and never named directly.
  "refundProviderRefusedAt",
  "refundStatus",
  // Which refund-sweep guard has stopped this row being asked again. The page needs it to
  // stop printing the retry sentence; the four columns behind it stay on the row.
  "refundSweepStopped",
  "sessionId",
  "shippingAddress",
  "shippingAddressId",
  "status",
  "total",
].sort();

// Row 1718: the one refund figure the buyer's page reads, and the reason it is that one.
//
// A partial refund leaves the order reading Paid with no refundStatus, so the buyer's
// page has nothing to describe the money that came back and printed a total and silence.
// The figure it is given for what came back is the SETTLED amount, money that actually
// moved, and never refundedMinor on its own: handed that one as the answer, the page would
// say money came back before any had. The committed figure rides beside it because the
// page's owed line is committed less settled, and with the settled column alone that
// subtraction has no first term - the live stack measured a hand-pending row carrying 8000
// committed and 3000 settled, and the block printed no owed figure. It is a separate list
// rather than a member of BUYER_KEYS because STAFF_KEYS is derived from BUYER_KEYS and the
// admin's detail deliberately does not carry the settled one through that path.
// The refusal kind rides with the stamp, and for the same reason: the buyer's page derives its
// refund word from the pair, so a payload carrying the stamp and not the kind answers "a send was
// refused" for a check that was never sent. It is sent and never rendered, which is why it is a
// payload field and not a word.
const BUYER_REFUND_KEYS = ["refundSettledMinor", "refundedMinor", "refundUnattributedAt", "refundRefusalKind"];
// The mark rides with the figure it qualifies, and the buyer's detail carries it for the same
// reason the settled figure is there: the page prints that figure as money that came back, and on
// a row where money moved and nobody recorded how much, the mark is the only thing that can stop
// the page stating it plainly. It is not a figure and it is not the shop's arithmetic - it is the
// qualification the buyer's own money line needs.
// The buyer's own receipt confirmation. Their page reads it as a boolean gate - whether the
// cash on a delivered cash-on-delivery order is still owed - and never renders the timestamp,
// so it is the buyer's field and not a staff one. It is sent rather than derived because on a
// row with no log it is the only record of the collection.
const BUYER_RECEIPT_KEYS = ["deliveryConfirmedAt"];
// What the bank took, read from the dispute row for the buyer's page and for no other audience: the
// shop's loss is the smaller of this figure and the shop's earning, so the loss itself stays off the
// buyer's payload while this figure - the fact the buyer's page states - is on it. Its own constant so
// the two pins that subtract by name can say which side of that line it is on.
const BUYER_CHARGEBACK_KEYS = ["chargebackBankMinor"];
const HEADLINE_KEY = ["orderHeadline"];
const BUYER_SUPPORT_KEY = ["orderSupport"];
// The date the shop is paid, for the confirm sentence that used to say "on our usual schedule" on a
// page that dates everything else. Read from the ledger's own earning row, so the sentence and the
// wallet print one figure.
const BUYER_PAYMENT_DATE_KEY = ["shopPaidAt"];

const STAFF_KEYS = BUYER_KEYS.filter(
  (key) =>
    key !== "sessionId" &&
    key !== "shippingAddressId" &&
    key !== "deliveryDisputedAt" &&
    // Row 1184: only the buyer's page makes the promise this field corrects.
    key !== "underReview" &&
    // The refund's method and failure are the buyer's own page: staff screens
    // read the order's refundStatus and the case, not these two.
    key !== "refundMethod" &&
    key !== "refundFailed" &&
    // And the refusal stamp, for the same reason: the admin's detail is sent the word the
    // stamp derives ("manual_refused") and never the raw column, so sending it to staff
    // would be the second spelling this list exists to prevent.
    key !== "refundProviderRefusedAt" &&
    // The decision is the buyer's own page too, for the same reason.
    key !== "caseDecision" &&
    // And so is the refund sweep's stop: it decides one sentence on the buyer's page, and
    // staff screens read the stamp and the loss record themselves.
    key !== "refundSweepStopped" &&
    // Row 2222: the cause feeds a sentence on the buyer's page and the seller's line. The
    // admin's order page reads the order's state and its case log instead, so it is not sent.
    key !== "cancelledCause" &&
    // The same two fields: the buyer's page and the seller's line are the readers.
    key !== "cancelledRefunded",
);

// Row 1222: the refund figures the seller's order page prints, and the only place
// the seller's detail shape differs from the admin's. One named list, read by both
// pins below, so the next patch extends the list rather than re-spelling it.
// The two fields that are not figures: what the cancellation recorded about the money, and why it
// happened. The seller's sentence for a provider cancellation branches on both, because the
// provider closes refunded orders and unpaid ones and the actor alone cannot tell them apart.
const SELLER_CANCELLATION_KEYS = ["cancelledRefunded", "cancelledCause"];

const SELLER_REFUND_KEYS = [
  "refundCaseCloseReason",
  // Row 1272: the moment the bank decided a chargeback, and the only field on this list
  // that is not a figure. Without it the seller's card cannot tell an open dispute from a
  // lost one, and it told the seller the payment could still be taken back after it had.
  "chargebackLostAt",
  "refundOwedMinor",
  // Row 1300: the marker this cap was written beside. The seller's page prices the
  // same figure the hand payout pays, and that figure is the cap less what settled
  // since this base, so a seller read without it prints a number the ledger will not
  // record.
  "refundSettledBaseMinor",
  "refundSettledMinor",
  "refundUnattributedAt",
  "refundedMinor",
];

// The figures on that list that stay the seller's alone (row 1222). `refundedMinor` left
// this list with row 1354: the admin's detail carries it now, because the reconciliation
// queue is a work list of stamped orders and an order leaves it when a person clears it,
// so the queue could not answer "how much came back" on a refunded order after the fact.
const SELLER_REFUND_FIGURE_KEYS = SELLER_REFUND_KEYS.filter(
  (key) => key !== "chargebackLostAt" && key !== "refundedMinor" && key !== "refundCaseCloseReason",
);

// What the admin's detail carries off the seller's list: the bank's loss record.
//
// A lost chargeback keeps `refundStatus: "disputed"` for good, so the status alone could not
// tell an admin reading the order whether the money was still in dispute or already gone -
// the seller's card has read this since row 1272 for the same reason, and the admin's detail
// was the one behind. A timestamp, not a figure.
// What the admin's detail carries off that list: the bank's loss record and, since row
// 1354, what a refund committed. A refunded order, a half-refunded one and a paid one
// printed the same gross total otherwise.
// `refundProviderSaidNoneAt` joined them with row 4,439: the admin's page is the reader for the
// marker a close writes when the provider reported no refund on a row whose own figure records one,
// and the two facts only mean something together - the refund above the line, and this saying who
// disagreed with it and when.
const ADMIN_REFUND_KEYS = ["chargebackLostAt", "refundedMinor", "refundProviderSaidNoneAt"];

/**
 * The receipt-reminder pair, and the admin is the only audience that gets it.
 *
 * Row 669's second half added the attempt column and made the day-7 auto-confirm require it,
 * so the admin's order page renders one line distinguishing "reminded, no answer" from "the
 * send failed, so the buyer was not reached". Neither fact is the buyer's business: their
 * page says what happened to their order, not how many times we tried to ask them. Named
 * here rather than inlined so the two assertions that compare audiences can both subtract it
 * by name.
 */
const ADMIN_RECEIPT_KEYS = ["deliveryConfirmReminderSentAt", "deliveryConfirmReminderAttemptedAt"];

/**
 * The one field the seller's and admin's details carry off the close door's rule.
 *
 * The door for a delivered cash order whose cash never came was a route with no button, so the
 * seller could not reach it. The answer - open, shut and why, or not this shape - is computed on
 * the server from the same rule the route enforces, so the page cannot offer a door that answers
 * 409 or hide one that would have worked. Both staff audiences read it; the buyer has no door, so
 * it stays off that payload.
 */
const STAFF_CLOSE_COD_KEYS = ["uncollectedCodClose"];

const ADDRESS_KEYS = ["city", "country", "name", "phone", "street", "zip"];
beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findUnique.mockResolvedValue(fullOrderRow());
  db.order_events.findMany.mockResolvedValue([]);
  db.ledger_entries.findFirst.mockResolvedValue(null);
  db.ledger_entries.findMany.mockResolvedValue([]);
  db.order_cases.findFirst.mockResolvedValue(null);
  db.order_cases.aggregateRaw.mockResolvedValue(null);
  db.help_requests.findFirst.mockResolvedValue(null);
  db.order_cases.findMany.mockResolvedValue([]);
  db.orders.findMany.mockResolvedValue([fullOrderRow()]);
  db.shops.findUnique.mockResolvedValue({ id: "6512a1b2c3d4e5f60718293c" });
  db.address.findUnique.mockResolvedValue({
    id: "6512a1b2c3d4e5f60718293e",
    userId: BUYER_ID,
    label: "home",
    name: "Zeyad",
    phone: "+201000000000",
    street: "1 Market St",
    city: "Cairo",
    state: "Sharqia",
    zip: "44621",
    country: "EG",
    isDefault: true,
    createdAt: new Date("2026-11-01T10:00:00Z"),
  });
  db.discount_codes.findUnique.mockResolvedValue({
    public_name: "SAVE10",
    discountType: "percentage",
    discountValue: 10,
    usedCount: 4,
    maxUses: 100,
    sellerId: "seller-1",
  });
  db.products.findMany.mockResolvedValue([
    { id: "6512a1b2c3d4e5f60718293d", title: "Mug", images: [{ url: "mug.png" }], stock: 7 },
  ]);
});

// Row 1442's admin-only columns, spelled here rather than read from the view they come
// from: a spec that imports the list it checks cannot catch a field leaving or joining it.
// The fields inside the fold the detail hands a page, listed rather than derived. A key set read off
// `deriveOrderState` would move with the fold and pin nothing, which is what the seller's three cases
// below already do: they build their expectation with the same function under test, so a field
// dropped from the fold moves both sides and all three stay green.
const DERIVED_STATE_KEYS = [
  "axis",
  "caseOpen",
  "committedMinor",
  "deliveryStatus",
  "headline",
  "moneyState",
  "paymentTerms",
  "problemOpen",
  "problemResolved",
  "refundedMinor",
  // The provenance of the figure. It is part of the state a reader is handed, so a payload that
  // carries every field of the fold carries this one too - and a reader given a number without it
  // cannot tell a folded figure from a column read.
  "refundedMinorSource",
  "status",
  // Row 3371: the order's total, as the placement event stated it. Part of the state a reader is
  // handed, so a payload that carries every fold field carries it too.
  "totalMinor",
  "unknownKinds",
  "unattributedAt",
  "wasCancelled",
  "wasDelivered",
] as const;

const ADMIN_HAND_PAYOUT_KEYS = [
  "handPayoutUnrecordedDeclaredAt",
  "handPayoutUnrecordedDeclaredBy",
  "handPayoutUnrecordedNote",
] as const;

/**
 * The close note, and the admin is the only audience that gets it.
 *
 * A row closed on a recorded chargeback loss keeps the three figures in this column - what the order
 * promised, what the bank returned, what will not be sent - and the admin's page prints it under the
 * refund word. The buyer is told what happened in the notice the close sends, which names no figure;
 * the seller is told nothing on the order, because the loss is already on their wallet as a
 * chargeback. Named here rather than inlined so both comparisons subtract it by name, and so the
 * case that pins the admin's response can assert the other two are not handed it.
 */
const ADMIN_CLOSE_NOTE_KEYS = ["refundNote"];

describe("the order a buyer gets", () => {
  it("is exactly the fields the buyer's page renders", async () => {
    const order = await runDetail("user");

    expect(Object.keys(order).sort()).toEqual(
      [...BUYER_KEYS, ...BUYER_REFUND_KEYS, ...BUYER_RECEIPT_KEYS, ...BUYER_CHARGEBACK_KEYS, ...HEADLINE_KEY, ...BUYER_SUPPORT_KEY, ...BUYER_PAYMENT_DATE_KEY].sort(),
    );
  });

  it("hands the buyer the fold with every field inside it, one level down from the pin above", async () => {
    // The pin above says which fields the buyer's page receives; this says which fields are inside
    // `state`. Nothing else in this file does: the three snapshot cases drive `runDetail("seller")`,
    // so a nested field dropped or renamed on the buyer's route reds nothing without this.
    db.order_events.findMany.mockResolvedValue([
      { seq: 1, kind: "order_placed", actorType: "buyer", at: new Date("2026-12-01T10:00:00Z"), data: null },
      { seq: 2, kind: "packed", actorType: "seller", at: new Date("2026-12-02T10:00:00Z"), data: null },
    ]);

    const order = await runDetail("user");

    expect(Object.keys(order.state).sort()).toEqual([...DERIVED_STATE_KEYS].sort());
    // A field that exists but is filled from the row's column rather than the fold would pass the key
    // pin and still be a different answer to the page, so one value is asserted with the set.
    expect(order.state.deliveryStatus).toBe("Packed");
  });

  it("answers the buyer from the log when the snapshot is stale, as the seller's route does", async () => {
    // The detail read carries `stateProjection` and `stateVersion` for every audience
    // (`orders.ts:5225`), so the buyer's route can read a snapshot too - and the case a reader that
    // looks for a snapshot and not for its stamp fails is the buyer's as much as the seller's.
    const log = [
      { seq: 1, kind: "order_placed", actorType: "buyer", at: new Date("2026-12-01T10:00:00Z"), data: null },
      { seq: 2, kind: "packed", actorType: "seller", at: new Date("2026-12-02T10:00:00Z"), data: null },
    ];
    const stale = projectOrderState(null, log[0] as any, 1);
    db.order_events.findMany.mockResolvedValue(log);
    db.orders.findUnique.mockResolvedValue({ ...fullOrderRow(), stateVersion: 2, stateProjection: stale });

    const order = await runDetail("user");

    expect(order.state.deliveryStatus).toBe("Packed");
    expect(order.state).not.toEqual(deriveOrderStateFromProjection(stale as any));
  });

  it("selects the columns the refund-sweep stop is computed from, on the detail and the list", () => {
    // The stop is computed from four columns. Dropping them from the select leaves the
    // response with null and every other case green, because the prisma fake ignores the
    // select and returns the whole fixture - so the select itself is pinned here.
    const guards = ["needsReconciliationAt", "fundsFrozenAt", "openCaseId", "chargebackLostAt", "chargebackLostMinor"];
    const detail = orderDetailSelect("buyer") as Record<string, unknown>;
    const listQuery = orderListQuerySelect("buyer") as Record<string, unknown>;

    for (const field of guards) {
      expect(detail[field]).toBe(true);
      // The list labels the row from the same fact, so its query has to read it.
      expect(listQuery[field]).toBe(true);
      // And the response view must not: the list sends a pick over orderListSelect.
      expect(orderListSelect("buyer") as Record<string, unknown>).not.toHaveProperty(field);
    }
    expect(orderListQuerySelect("seller")).not.toHaveProperty("fundsFrozenAt");
    expect(orderListQuerySelect("admin")).not.toHaveProperty("fundsFrozenAt");
  });

  it("keeps the case's close reason off the buyer's support payload", async () => {
    // #1602 reads the buyer's support state from this detail, off the same case row. The close
    // reason is the seller's own field and is only true behind the current-loss check, so it
    // must not arrive here as a side effect of that projection - neither on the payload nor in
    // the case query the support read draws from.
    db.order_cases.aggregateRaw.mockResolvedValue([
      {
        _id: { $oid: "case-close-reason" },
        orderId: ORDER_ID,
        refundStatus: "manual_settled",
        decisionOutcome: "full_refund",
        decidedAt: { $date: "2026-12-11T10:00:00.000Z" },
        reasonCode: "not_received",
        refundCloseReason: "chargeback_closed_without_payout",
      },
    ]);

    const order = await runDetail("user");

    expect(order).not.toHaveProperty("refundCaseCloseReason");
    expect(JSON.stringify(order)).not.toContain("chargeback_closed_without_payout");
    expect(order.orderSupport).toBeDefined();
    // The read is the both-types aggregation now, so the projection is its `$project`: the
    // close reason is not in it, which is what keeps it off the buyer's payload.
    const project = db.order_cases.aggregateRaw.mock.calls[0][0].pipeline.find((stage: any) => stage.$project);
    expect(project?.$project ?? {}).not.toHaveProperty("refundCloseReason");
  });

  it("tells the buyer's page which refund-sweep guard has stopped the row", async () => {
    // The page prints "we will try again" on an unverified row, and that sentence is false
    // the moment one of the sweep's three guards lands. The guards are columns the fold
    // never sees, so the page is told the answer rather than deriving it; this is the half
    // that proves the answer is computed from the row. The fixture carries a dispute stamp.
    const order = await runDetail("user");

    expect(order.refundSweepStopped).toBe("disputeStamp");
  });

  it("sees a case whose order id is a plain string, which a typed read cannot", async () => {
    // The double answers the pipeline it is handed, the way Mongo would: the row comes back only
    // when the match asks for BOTH forms of the id. Narrow the read to `{ $oid: orderId }` and
    // this case finds no case at all - which is the direction that matters, the buyer's page
    // going silent about a live case rather than the read refusing something it should take.
    db.order_cases.aggregateRaw.mockImplementation(async (args: any) => {
      const asked: unknown[] = args?.pipeline?.[0]?.$match?.orderId?.$in ?? [];
      const asksBothForms = asked.includes(ORDER_ID) && asked.some((value: any) => value?.$oid === ORDER_ID);
      if (!asksBothForms) return null;
      return [
        {
          _id: { $oid: "case-plain-string-key" },
          orderId: ORDER_ID,
          refundStatus: "failed",
          decisionOutcome: "full_refund",
          decidedAt: { $date: "2026-12-11T10:00:00.000Z" },
          reasonCode: "not_received",
        },
      ];
    });

    const order = await runDetail("user");

    expect(order.refundFailed).toBe(true);
  });

  it("says the refund was cash when the settlement row exists, and that it failed when the case says so", async () => {
    db.ledger_entries.findFirst.mockResolvedValue({ id: "ledger-1" });
    db.order_cases.aggregateRaw.mockResolvedValue([
      { _id: { $oid: "case-failed" }, orderId: ORDER_ID, refundStatus: "failed" },
    ]);

    const order = await runDetail("user");

    expect(order.refundMethod).toBe("cash");
    expect(order.refundFailed).toBe(true);
  });

  it("keeps the six address fields and nothing else from the address row", async () => {
    const order = await runDetail("user");

    expect(Object.keys(order.shippingAddress).sort()).toEqual(ADDRESS_KEYS);
    expect(order.shippingAddress).toEqual({
      name: "Zeyad",
      phone: "+201000000000",
      street: "1 Market St",
      city: "Cairo",
      country: "EG",
      zip: "44621",
    });
  });

  it("reads the address row with the same six fields, not the whole row", async () => {
    await runDetail("user");

    expect(db.address.findUnique).toHaveBeenCalledWith({
      where: { id: "6512a1b2c3d4e5f60718293e" },
      select: { name: true, phone: true, street: true, city: true, country: true, zip: true },
    });
  });

  it("keeps only the fields of a line item the page uses", async () => {
    const order = await runDetail("user");

    expect(Object.keys(order.items[0]).sort()).toEqual(
      ["price", "product", "productId", "quantity", "selectedOptions"].sort(),
    );
  });

  it("narrows the address snapshot too when it is the only address there is", async () => {
    db.address.findUnique.mockResolvedValue(null);

    const order = await runDetail("user");

    expect(Object.keys(order.shippingAddress).sort()).toEqual(ADDRESS_KEYS);
  });

  // The trap this row exists for: a field the row carries must not reach the
  // page just because it is on the row.
  it("never carries the reconciliation or refund bookkeeping", async () => {
    const order = await runDetail("user");
    const keys = Object.keys(order);

    for (const internal of [
      // Row 1184: the buyer is told `underReview` and nothing else. The stamp itself,
      // the case's reason and the rest of the bookkeeping stay on the row and off the
      // buyer's payload.
      "needsReconciliationAt",
      "reconciliationReason",
      "refundNote",
      "refundAttempts",
      "refundOwedMinor",
      // `refundedMinor` is NOT in this list any more: the buyer's detail carries it as the
      // first term of the owed line (committed less settled). It is still not a figure the
      // page states as money returned, and the list still does not carry it - the case
      // below pins both.
      "paymentIntentId",
      "shopId",
      "userId",
      "notes",
      "address",
      "updatedAt",
      "isDeleted",
      "shippingAddressSnapshot",
      "products",
    ]) {
      expect(keys).not.toContain(internal);
    }
  });

  // The field this list used to carry. It was a snapshot of the projection as it
  // stood - the column existed and no screen read it, so leaving it out of every
  // response was the narrowest choice available - rather than a decision argued
  // for on its own. It is now part of the contract: the date cannot be shown
  // without saying who promised it, so the field is in the line view and this
  // assertion replaces the one that kept it out.
  it("carries who promised the delivery date, beside the date", async () => {
    const order = await runDetail("user");

    expect(order.estimatedDeliverySource).toBe("seller");
    expect(order.estimatedDeliveryAt).toEqual(new Date("2026-12-12T00:00:00Z"));
  });

  // The promise the seller made, on the page the buyer reads it on. Nothing
  // wrote this column before, so there was no date to show.
  it("carries the estimated delivery date the seller promised", async () => {
    const order = await runDetail("user");

    expect(order.estimatedDeliveryAt).toEqual(new Date("2026-12-12T00:00:00Z"));
  });

  it("keeps the three coupon fields the page renders and no more", async () => {
    const order = await runDetail("user");

    expect(Object.keys(order.couponCode).sort()).toEqual(
      ["discountType", "discountValue", "public_name"],
    );
    expect(db.discount_codes.findUnique.mock.calls[0][0].select).toEqual({
      public_name: true,
      discountType: true,
      discountValue: true,
    });
  });

  it("asks the database only for what it will use", async () => {
    await runDetail("user");

    const select = db.orders.findUnique.mock.calls[0][0].select;
    expect(select).not.toHaveProperty("user");
    expect(select).not.toHaveProperty("refundNote");
    // In the query and not in the response: it decides one sentence on the buyer's
    // page, and the response carries `underReview` instead of the stamp.
    expect(select).toHaveProperty("needsReconciliationAt", true);
    expect(select.items.select).not.toHaveProperty("personalizationData");
    // Read to decide the answer, so it is in the query and not in the response.
    expect(select).toHaveProperty("shopId", true);
    expect(select).toHaveProperty("userId", true);
  });

  // Row 1184. One fact for one sentence, in the buyer's words: the stamp says it, the
  // buyer's payload carries the boolean and neither the stamp nor the case's reason.
  it("says an order is under review without naming the stamp, and says it is not when nobody is holding it", async () => {
    const held = await runDetail("user");

    expect(held.underReview).toBe(true);
    expect(held).not.toHaveProperty("needsReconciliationAt");
    expect(held).not.toHaveProperty("reconciliationReason");

    db.orders.findUnique.mockResolvedValue({
      ...fullOrderRow(),
      needsReconciliationAt: null,
      reconciliationReason: null,
    });
    const free = await runDetail("user");

    expect(free.underReview).toBe(false);
  });
});

describe("who cancelled", () => {
  // The detail read took the actor off the last event whose kind is "cancelled", and the fold
  // cancels on four other shapes. The one that reaches a seller is the dispute resolution: it
  // sets status and deliveryStatus to Cancelled and writes only a `dispute_resolved`, so the
  // seller's page drew a cancelled order and named nobody (1431, second half).
  const eventRow = (kind: string, actorType: string, data: Record<string, any> = {}) => ({
    seq: 1,
    kind,
    actorType,
    at: new Date("2026-12-02T10:00:00Z"),
    data,
  });

  it("names the operator who cancelled through a dispute resolution", async () => {
    db.order_events.findMany.mockResolvedValue([
      eventRow("order_placed", "buyer"),
      eventRow("payment_settled", "system"),
      eventRow("dispute_resolved", "admin", { outcome: "cancelled" }),
    ]);
    const order = await runDetail("seller");
    expect(order.cancelledBy).toBe("admin");
  });

  // The provider's cancellations are four writes with three stories, and the actor cannot tell
  // them apart. Each payload the four writes really produce gets a case, and the money the event
  // records is what the seller's sentence branches on.
  it("carries what the provider's cancellation recorded about the money", async () => {
    const payloads = [
      // replaced-session and seller-unavailable: the payment went through and was refunded
      { label: "replaced session", data: { refunded: true, from: "pending_payment", cause: "session_replaced" }, refunded: true, cause: "session_replaced" },
      { label: "replaced session reclaim", data: { refunded: true, from: "abandoned", cause: "session_replaced" }, refunded: true, cause: "session_replaced" },
      { label: "seller unavailable", data: { refunded: true, from: "Paid", cause: "shop_blocked" }, refunded: true, cause: "shop_blocked" },
      // the same write when the refund did not land
      { label: "seller unavailable, refund failed", data: { refunded: false, from: "Paid", cause: "shop_blocked" }, refunded: false, cause: "shop_blocked" },
      // Stripe cancelled an intent that never completed: no `refunded` on the event at all
      { label: "intent cancelled", data: { reason: "abandoned", cause: "intent_cancelled" }, refunded: null, cause: "intent_cancelled" },
    ];
    for (const payload of payloads) {
      db.order_events.findMany.mockResolvedValue([eventRow("order_closed", "provider", payload.data)]);
      const order = await runDetail("seller");
      expect({
        label: payload.label,
        by: order.cancelledBy,
        refunded: order.cancelledRefunded,
        cause: order.cancelledCause,
      }).toEqual({
        label: payload.label,
        by: "provider",
        refunded: payload.refunded,
        cause: payload.cause,
      });
    }
  });

  it("sends the cause to the two pages that choose a sentence from it, and not to the admin", async () => {
    db.order_events.findMany.mockResolvedValue([
      eventRow("order_closed", "provider", { refunded: true, from: "Paid", cause: "shop_blocked" }),
    ]);
    const buyer = await runDetail("user");
    expect(buyer.cancelledCause).toBe("shop_blocked");
    db.order_events.findMany.mockResolvedValue([
      eventRow("order_closed", "provider", { refunded: true, from: "Paid", cause: "shop_blocked" }),
    ]);
    const seller = await runDetail("seller");
    expect(seller.cancelledCause).toBe("shop_blocked");
    db.order_events.findMany.mockResolvedValue([
      eventRow("order_closed", "provider", { refunded: true, from: "Paid", cause: "shop_blocked" }),
    ]);
    const admin = await runDetail("admin");
    expect(admin).not.toHaveProperty("cancelledCause");
  });

  it("drops a cause outside the closed vocabulary rather than passing it on", async () => {
    // A writer that invents a fourth value sends nothing, so no page has to guess at a cause this
    // build does not understand.
    db.order_events.findMany.mockResolvedValue([
      eventRow("order_closed", "provider", { refunded: true, from: "Paid", cause: "seller_penalty" }),
    ]);
    const order = await runDetail("seller");
    expect({ by: order.cancelledBy, cause: order.cancelledCause }).toEqual({
      by: "provider",
      cause: null,
    });
  });

  it("carries no refund figure for a cancellation that recorded none", async () => {
    // The buyer's own cancellation writes `from`, the delivery status and the operator's reason,
    // and nothing about money: null, not false, so nothing claims a refund failed.
    db.order_events.findMany.mockResolvedValue([
      eventRow("cancelled", "buyer", { from: "Paid", deliveryStatus: "Ordered", operatorReason: null }),
    ]);
    const order = await runDetail("seller");
    expect({ by: order.cancelledBy, refunded: order.cancelledRefunded }).toEqual({
      by: "buyer",
      refunded: null,
    });
  });

  it("still names the buyer for the plain cancellation", async () => {
    db.order_events.findMany.mockResolvedValue([eventRow("cancelled", "buyer")]);
    const order = await runDetail("seller");
    expect(order.cancelledBy).toBe("buyer");
  });

  it("answers nobody when the dispute was resolved the other way", async () => {
    db.order_events.findMany.mockResolvedValue([
      eventRow("dispute_resolved", "admin", { outcome: "delivered" }),
    ]);
    const order = await runDetail("seller");
    expect(order.cancelledBy).toBeNull();
  });
});

describe("the order a seller gets", () => {
  it("is the buyer's shape without the buyer's own references, plus the refund figures its page prints", async () => {
    const order = await runDetail("seller");

    // `orderHeadline` is now carried for every audience, not only the buyer: the label is the one
    // word every screen prints for an order, and the admin's own page was printing the stored
    // column instead (admin-order-detail-status-is-the-fold.spec.tsx drives the page).
    expect(Object.keys(order).sort()).toEqual(
      [...STAFF_KEYS, ...SELLER_REFUND_KEYS, ...SELLER_CANCELLATION_KEYS, ...STAFF_CLOSE_COD_KEYS, ...HEADLINE_KEY].sort(),
    );
    // The row's own values, not the row: the page must read what the writer
    // recorded, not a projection that happened to include a default.
    expect(order.refundedMinor).toBe(0);
    expect(order.refundOwedMinor).toBe(25000);
  });

  // Row 1718 moved one word of this policy on purpose, so it is restated rather than
  // loosened: the buyer gets the settled figure and none of the other refund figures,
  // the seller gets the whole list, and the admin keeps the committed one. Deleting this
  // case instead would let the next patch hand the buyer refundedMinor - the field that
  // counts a commitment as money already moved - with nothing to stop it.
  it("gives the buyer the settled figure and the commitment its owed line subtracts, and no other refund figure", async () => {
    const buyer = await runDetail("user");
    expect(buyer).toHaveProperty("refundSettledMinor");
    // The commitment travels to the buyer's DETAIL because the owed line is committed less
    // settled; without it the remainder is null and the block prints nothing, which is what
    // the live stack measured. The figures below it - the owed cap and the settled base the
    // seller's own arithmetic uses - stay the seller's.
    expect(buyer).toHaveProperty("refundedMinor");
    // The mark travels with the settled figure for the same reason: it says that figure cannot be
    // priced, and a page printing the figure without it prints a number nothing can qualify.
    expect(buyer).toHaveProperty("refundUnattributedAt");
    for (const key of SELLER_REFUND_KEYS.filter(
      (key) => key !== "refundSettledMinor" && key !== "refundedMinor" && key !== "refundUnattributedAt",
    )) {
      expect(buyer).not.toHaveProperty(key);
    }

    // The seller's page prices all of them, so all of them travel.
    const seller = await runDetail("seller");
    for (const key of SELLER_REFUND_KEYS) expect(seller).toHaveProperty(key);

    const admin = await runDetail("admin");
    // The loss timestamp, the committed figure (row 1354), and the two fields the card's
    // verdict is priced from: the settled marker, which netRevenueOf subtracts, and the
    // unattributed stamp, which netRevenueOf treats as no revenue at all. A card that could
    // not see the stamp would print "Total Paid" over an order the seller's figure values at
    // zero. The owed and base figures stay the seller's, because nothing on the admin's page
    // adds them up and a field sent for no reader is a field that leaks by default.
    expect(admin).toHaveProperty("refundSettledMinor");
    expect(admin).toHaveProperty("refundUnattributedAt");
    for (const key of SELLER_REFUND_FIGURE_KEYS.filter((key) => key !== "refundSettledMinor" && key !== "refundUnattributedAt")) {
      expect(admin).not.toHaveProperty(key);
    }
    expect(admin.refundedMinor).toBe(0);
  });

  it("answers whether the cash door is open, and hands the buyer no door at all", async () => {
    db.orders.findUnique.mockResolvedValue({
      ...fullOrderRow(),
      status: "Pending",
      deliveryStatus: "Delivered",
      paymentMethod: "COD",
      refundStatus: null,
      cashRemittedAt: null,
    });
    const open = await runDetail("seller");
    // A pattern, not one canonical label: this row says "COD" and the door still takes it.
    expect(open.uncollectedCodClose).toEqual({ kind: "available" });

    db.orders.findUnique.mockResolvedValue({
      ...fullOrderRow(),
      status: "Pending",
      deliveryStatus: "Delivered",
      paymentMethod: "Cash on Delivery",
      refundStatus: null,
      cashRemittedAt: new Date("2026-12-09T22:30:00Z"),
    });
    const shut = await runDetail("seller");
    expect(shut.uncollectedCodClose.kind).toBe("blocked");
    expect(shut.uncollectedCodClose.message).toContain("recorded on 10 Dec 2026");
    // The answer travels; the two columns behind it do not.
    expect(shut).not.toHaveProperty("cashRemittedAt");
    expect(shut).not.toHaveProperty("deliveryDisputedAt");

    // The buyer has no door, and is not told one exists.
    const buyer = await runDetail("user");
    expect(buyer).not.toHaveProperty("uncollectedCodClose");
  });

  it("carries the personalisation the seller has to make", async () => {
    const order = await runDetail("seller");

    expect(order.items[0].personalizationData).toEqual({ text: "Happy birthday" });
  });
});

describe("the order an admin gets", () => {
  it("is the seller's shape without the personalisation, plus the buyer", async () => {
    const order = await runDetail("admin");

    // Three fields are the admin detail's own:
    // - `user`: support has to be able to reach the person who paid, and the detail is the
    //   one place the email belongs;
    // - `chargebackLostAt`: a lost chargeback keeps refundStatus "disputed", so without it
    //   the screen cannot tell a loss from a dispute still in flight;
    // - `shop`: the page named the buyer and never named the shop, so a person arriving from
    //   a queue row could not tell whose order it was. The seller is the shop, so this is
    //   the admin detail's own field and the seller's payload does not gain it.
    // - `refundCaseStatus`: the refund state of the case on the order. A decision writes no
    //   order status (case-decision.ts:936), so an order refunded through a case carries
    //   nothing here and the header read as untouched while the case panel on the same page
    //   said the refund could not be priced. Admin only: it is the operator's view of a case
    //   that the buyer's own page describes in its own words.
    // `orderHeadline` is the fifth field the admin detail carries for itself now: the page prints
    // its label for the status line, because the stored column it used to print disagreed with the
    // admin dashboard and the orders list about the same order.
    // Row 1442's three, written out rather than imported from the view: the admin page's
    // declare control renders its disabled state and its "already declared" label from
    // `handPayoutUnrecordedDeclaredAt`, and the operator's record of who declared and what
    // they said are the other two. They are the admin detail's own - the buyer's page says
    // what happened to their money, and the seller's is not told a payout was made by hand.
    //
    // `cancelHeldByCase` is the cancel control's blocked sentence: the route's own words for a
    // case holding the order's money, carried on the payload so the disabled control and the
    // refusal cannot disagree. It is admin-only for the same reason `refundCaseStatus` is - it is
    // an operator's door, and neither the buyer nor the seller acts on it. Added here rather than
    // loosening this to a subset match: a field appearing in a payload nobody meant to send is
    // exactly what this case exists to notice.
    //
    // `deliveryConfirmedAt` is named on its own rather than inside `ADMIN_RECEIPT_KEYS`, because that
    // const is also the loop below that holds the pair off the BUYER's and SELLER's queries - and the
    // buyer reads this column for its own cash line. The admin reads it for the record-receipt
    // control, which draws only where the route would accept it; without the field the button
    // rendered on an order that already had a receipt.
    //
    // `refundRecordRefusals` is the last of them: the provider sent a refund and the order refused to
    // record it, so the money moved and the row does not say so. The admin page prints those lines
    // above the refund word (RefundRecordRefusals.tsx), which means the payload has to carry them -
    // and the list of fields is where that decision is written down, not a subset match.
    expect(Object.keys(order).sort()).toEqual(
      // `paymentCaveat` is the admin detail's own second line under the refund word: the provider
      // answered and refused, and the row has not been settled since. The same sentence and the
      // same condition as the admin orders list, derived on the server so the two screens cannot
      // disagree - and admin-only, because it is an operator's fact about a door only they use.
      [...STAFF_KEYS, ...ADMIN_REFUND_KEYS, ...ADMIN_RECEIPT_KEYS, "deliveryConfirmedAt", ...STAFF_CLOSE_COD_KEYS, ...HEADLINE_KEY, ...ADMIN_HAND_PAYOUT_KEYS, ...ADMIN_CLOSE_NOTE_KEYS, "cancelHeldByCase", "paymentCaveat", "user", "shop", "refundCaseStatus", "refundSettledMinor", "refundUnattributedAt", "refundRecordRefusals"].sort(),
    );
    expect(order.items[0]).not.toHaveProperty("personalizationData");
  });
});

describe("the close note's audience", () => {
  it("sends it to the admin's page and to nobody else's", async () => {
    // The note was selected for this audience before it was sent: `orderDetailSelect` read the column
    // and `orderResponse` builds the payload from `orderDetailLineView`, which did not carry it - so
    // the admin page rendered nothing, and the key pins above were satisfied by a payload with no
    // note in it. The positive case is the one that was missing, and the two negatives are what make
    // it an audience rather than a field that happens to be sent.
    db.orders.findUnique.mockResolvedValue({
      ...fullOrderRow(),
      refundNote: "Closed with nothing sent from here: the buyer's bank already returned money on this payment in a lost chargeback.",
    });

    const admin = await runDetail("admin");
    expect(admin.refundNote).toContain("Closed with nothing sent from here");

    const seller = await runDetail("seller");
    expect(seller).not.toHaveProperty("refundNote");

    const buyer = await runDetail("user");
    expect(buyer).not.toHaveProperty("refundNote");
  });
});

describe("the buyer's order list", () => {
  const runList = async () => {
    const res = makeRes();
    const next = jest.fn();
    await getUserOrders({ user: { id: BUYER_ID }, query: {} } as any, res, next);
    expect(next).not.toHaveBeenCalled();
    return res.json.mock.calls[0][0].orders;
  };

  it("carries the checkout reference payment-success filters by", async () => {
    const orders = await runList();

    expect(db.orders.findMany.mock.calls[0][0].select).toHaveProperty("sessionId", true);
    expect(orders[0].sessionId).toBe("cs_test_1");
  });

  it("does not read line items or the address for a list that renders neither", async () => {
    await runList();

    const select = db.orders.findMany.mock.calls[0][0].select;
    expect(select).not.toHaveProperty("items");
    expect(select).not.toHaveProperty("shippingAddressSnapshot");
    expect(select).not.toHaveProperty("paymentIntentId");
    // The refund-sweep guards are the exception: the list label is chosen from them, so
    // the query reads them and the response does not send them (pinned below).
    expect(select).toHaveProperty("fundsFrozenAt", true);
  });

  it("carries the source of the promise, and null when nobody recorded one", async () => {
    // A refunded order still carries the promise it was given: the source travels
    // with the date so a screen can tell a seller's promise from a platform
    // constant without a second read.
    db.orders.findMany.mockResolvedValue([{ ...fullOrderRow(), refundStatus: "refunded" }]);
    let orders = await runList();
    expect(orders[0].refundStatus).toBe("refunded");
    expect(orders[0].estimatedDeliverySource).toBe("seller");

    // An order written before the column existed. It is null, not an empty
    // string: a page that read "" as a value would show a source it does not
    // have, where null is the absence the screens are told to expect.
    db.orders.findMany.mockResolvedValue([{ ...fullOrderRow(), estimatedDeliverySource: null }]);
    orders = await runList();
    expect(orders[0].estimatedDeliverySource).toBeNull();

    // The type cannot hold that distinction on Mongo - String? forbids only a
    // non-string - so the read normalises: an empty string and a value outside
    // the three literals both come back as null, which is what a writer doing
    // `req.body.source ?? ""` would otherwise turn into a value on the page.
    for (const written of ["", "SELLER", "platform-default"]) {
      db.orders.findMany.mockResolvedValue([
        { ...fullOrderRow(), estimatedDeliverySource: written },
      ]);
      orders = await runList();
      expect({ written, source: orders[0].estimatedDeliverySource }).toEqual({
        written,
        source: null,
      });
    }

    // And the three the column documents pass through unchanged.
    for (const written of ["platform_default", "seller", "admin_override"]) {
      db.orders.findMany.mockResolvedValue([
        { ...fullOrderRow(), estimatedDeliverySource: written },
      ]);
      orders = await runList();
      expect(orders[0].estimatedDeliverySource).toBe(written);
    }
  });

  // A row handed back wider than the select must still leave as the select,
  // which is what fails if the handler goes back to spreading the whole row.
  it("carries a refused decision on the row it refused, and no key at all without one", async () => {
    // The list's own row cannot say a case decided no refund - the decision writes
    // nothing on the order - so the row carries it when it exists. Without one the
    // key is absent rather than null, which keeps the list's shape its own.
    db.order_cases.aggregateRaw.mockResolvedValue([
      {
        _id: { $oid: "case-no-refund" },
        orderId: ORDER_ID,
        refundStatus: "none",
        decisionOutcome: "no_refund",
        decidedAt: { $date: "2026-12-03T10:00:00.000Z" },
        reasonCode: "outside_window",
      },
    ]);

    const orders = await runList();

    expect(orders[0].caseDecision).toEqual({
      outcome: "no_refund",
      decidedAt: "2026-12-03T10:00:00.000Z",
      reasonCode: "outside_window",
    });
    // As on the detail, the mock returns the whole row whatever the select says, so
    // only the select itself can hold this projection: drop reasonCode from it and the
    // clause disappears from the list with every case here still green.
    // The projection is the aggregation's `$project` now: drop reasonCode from it and the
    // clause disappears from the list with every case here still green.
    const project = db.order_cases.aggregateRaw.mock.calls[0][0].pipeline.find((stage: any) => stage.$project);
    expect(project?.$project).toMatchObject({ reasonCode: true });
  });

  it("leaves a row alone for a decision that needs no line on it", async () => {
    // The list narrows to no_refund, while the detail carries whatever outcome the case
    // recorded. That is on purpose and this is where it is pinned: a full refund, a
    // partial one or a replacement is already described by the row's own refund status,
    // so the list has nothing to add, and the same field name therefore carries a
    // narrower shape on this endpoint than on the detail.
    db.order_cases.aggregateRaw.mockResolvedValue([
      {
        _id: { $oid: "case-full-refund" },
        orderId: ORDER_ID,
        refundStatus: "refunded",
        decisionOutcome: "full_refund",
        decidedAt: { $date: "2026-12-03T10:00:00.000Z" },
        reasonCode: null,
      },
    ]);

    const orders = await runList();

    expect(orders[0]).not.toHaveProperty("caseDecision");
  });

  it("sends exactly the list fields even when the row is wider", async () => {
    const orders = await runList();

    // refundSettledMinor rides the buyer's list from row 1718: a row that says "Paid"
    // for an order whose own page shows money back is two answers about one payment, and
    // the list label needs the figure to know which order that is. No other refund
    // figure travels on a list.
    //
    // orderHeadline is the one status a row carries now, computed on the server by the same
    // reader the order's own page uses: a label, a sentence and the refund detail. It is the
    // only status the list prints - the status column's word no longer becomes a second
    // answer on the client.
    //
    // orderStage is the profile strip's bucket, from the same fold: in progress, completed or
    // cancelled. It rides the list because the strip used to count the row's deliveryStatus
    // column and the numbers did not add up to the orders on the page.
    expect(Object.keys(orders[0]).sort()).toEqual(
      ["createdAt", "deliveryStatus", "discountAmount", "estimatedDeliveryAt", "estimatedDeliverySource", "id", "orderHeadline", "orderNumber", "orderStage", "paymentMethod", "refundFailed", "refundSettledMinor", "refundStatus", "refundSweepStopped", "sessionId", "status", "total"].sort(),
    );
  });

  it("labels a stopped row on the list, and says nothing on a row nobody stopped", async () => {
    // The row the list renders gets the same token the page gets, and the columns it came
    // from stay on the server: the label is the surface, the stamp's name is not.
    db.orders.findMany.mockResolvedValue([
      { ...fullOrderRow(), status: "Cancelled", refundStatus: "pending", needsReconciliationAt: null, fundsFrozenAt: new Date("2026-12-02T09:00:00.000Z") },
    ]);
    let orders = await runList();
    expect(orders[0].refundSweepStopped).toBe("caseHold");
    expect(orders[0]).not.toHaveProperty("fundsFrozenAt");
    expect(orders[0]).not.toHaveProperty("chargebackLostAt");

    db.orders.findMany.mockResolvedValue([
      { ...fullOrderRow(), status: "Cancelled", refundStatus: "pending", needsReconciliationAt: null },
    ]);
    orders = await runList();
    // Null, not absent: the list's shape is fixed, and null is the absence every screen
    // here is told to expect.
    expect(orders[0].refundSweepStopped).toBeNull();
  });
});

// The other four responses a line goes out on. A normaliser applied at two of
// five sites is a claim about the code that is not true: the seller's list, the
// admin's list and the dashboard's recent orders spread the same line view, and a
// value nobody documented has to read as absence on each of them.
describe("the staff lists normalise the source too", () => {
  const runSellerList = async () => {
    const res = makeRes();
    const next = jest.fn();
    await getSellerOrders({ seller: { id: "seller-1" }, query: {} } as any, res, next);
    expect(next).not.toHaveBeenCalled();
    return res.json.mock.calls[0][0].orders;
  };

  const runAdminList = async () => {
    const res = makeRes();
    const next = jest.fn();
    db.orders.count.mockResolvedValue(1);
    await getAdminOrders({ query: {} } as any, res, next);
    expect(next).not.toHaveBeenCalled();
    return res.json.mock.calls[0][0].orders;
  };

  const runRecent = async () => {
    const res = makeRes();
    const next = jest.fn();
    await getRecentOrders({ query: {} } as any, res, next);
    expect(next).not.toHaveBeenCalled();
    return res.json.mock.calls[0][0].orders;
  };

  for (const [name, run] of [
    ["the seller's list", runSellerList],
    ["the admin's list", runAdminList],
    ["the admin's recent orders", runRecent],
  ] as const) {
    it(`reads an undocumented value as absence on ${name}`, async () => {
      db.orders.findMany.mockResolvedValue([{ ...fullOrderRow(), estimatedDeliverySource: "SELLER" }]);

      const orders = await run();

      expect(orders[0].estimatedDeliverySource).toBeNull();
    });

    it(`carries the documented value on ${name}`, async () => {
      db.orders.findMany.mockResolvedValue([
        { ...fullOrderRow(), estimatedDeliverySource: "admin_override" },
      ]);

      const orders = await run();

      expect(orders[0].estimatedDeliverySource).toBe("admin_override");
    });
  }
});

describe("the projection itself", () => {
  it("differs between audiences only where the audiences differ", () => {
    const buyer = orderDetailSelect("buyer");
    const seller = orderDetailSelect("seller");
    const admin = orderDetailSelect("admin");

    // The query is wider than either response (it carries the ids the access
    // checks compare), so the difference is the buyer's own checkout reference.
    // The buyer's own fields: the checkout reference and whether a delivery case
    // is open, which is what decides if the page still offers the report button.
    // The buyer's own field is the checkout reference. `deliveryDisputedAt` used to be here and
    // is read for the staff detail now, because the close door's answer depends on it: read for
    // both audiences, sent to the buyer's response as itself, and turned into
    // `uncollectedCodClose` for staff, so the column travels one way to each.
    expect(Object.keys(buyer)).not.toContain("cashRemittedAt");
    expect(Object.keys(seller)).toEqual(expect.arrayContaining(["deliveryDisputedAt", "cashRemittedAt"]));
    expect(Object.keys(buyer).filter((key) => !(key in seller)).sort()).toEqual([
      // The receipt confirmation, against the SELLER: their page gates the cash line on it and
      // renders no part of it, while the seller reads `cashRemittedAt` for the close door. It is
      // read for the admin too since the admin's record-receipt control landed - that screen draws
      // the control only where the route would accept it - so this list is buyer-versus-seller and
      // not a claim that no staff query has the column. `ADMIN_RECEIPT_KEYS` above is where the
      // admin's half is pinned.
      "deliveryConfirmedAt",
      // Row 1184 added no column here: the stamp is read for every audience and
      // the buyer's response derives `underReview` from it, so the queries differ
      // only where they already did. `deliveryDisputedAt` left this list with the close
      // door: it is read for the staff detail too, because the door's answer depends on it.
      // The refusal stamp is the buyer's response and not the staff one: the admin's detail is
      // sent the word it derives ("manual_refused") and never the raw column, which is why this
      // field is buyer-only by audience rather than shared.
      "refundProviderRefusedAt",
      // And the kind beside it, buyer-only for the same reason: the page asks the pair, so the
      // buyer's query carries both while the staff query carries the stamp and the word it derives.
      "refundRefusalKind",
      "sessionId",
    ]);
    // The admin's detail reads the shop's name as well, which is the admin's own field:
    // the seller is the shop, so it is taken out of the comparison rather than added to the
    // seller's shape.
    // The admin's own fields, taken out of the comparison rather than added to the seller's
    // shape: the shop's name, and the receipt-reminder pair the admin's page renders and the
    // seller's does not. Both are the admin's by audience, not by accident.
    // `deliveryConfirmedAt` is in the set because the admin reads it and the seller does not - the
    // buyer does, for its own cash line, which is why it is named here rather than added to
    // `ADMIN_RECEIPT_KEYS`: that const is the pair the loop below holds off the buyer's query.
    // `refundProviderSaidNoneAt` is here for the same reason: it is the admin's own disagreement
    // note (row 4,439), read by the person settling the refund and by neither other audience.
    const adminOnly = new Set(["refundProviderSaidNoneAt", "shop", "deliveryConfirmedAt", ...ADMIN_RECEIPT_KEYS, ...ADMIN_HAND_PAYOUT_KEYS, ...ADMIN_CLOSE_NOTE_KEYS]);
    const adminWithoutShop = Object.keys(admin).filter((key) => !adminOnly.has(key));
    expect(Object.keys(admin)).toContain("shop");
    for (const key of ADMIN_RECEIPT_KEYS) expect(Object.keys(admin)).toContain(key);
    // And nobody else reads them. This is the guard the list edits above are not: if the pair
    // ever widens into a shared view, the two comparisons would move by the same amount and
    // stay green, which is how internal bookkeeping ends up in a buyer's response.
    for (const key of ADMIN_RECEIPT_KEYS) {
      expect(Object.keys(buyer)).not.toContain(key);
      expect(Object.keys(seller)).not.toContain(key);
    }
    // The close note's pair of the same guard: the admin's query reads it and neither other
    // audience's does, so the note cannot arrive on a page that was not meant to print it.
    for (const key of ADMIN_CLOSE_NOTE_KEYS) {
      expect(Object.keys(admin)).toContain(key);
      expect(Object.keys(buyer)).not.toContain(key);
      expect(Object.keys(seller)).not.toContain(key);
    }
    expect(Object.keys(seller).sort()).toEqual(
      // Row 1222 is the one place the two staff shapes differ: the seller's detail
      // reads the refund figures its own page prints. The buyer's page has its own
      // refund copy. The loss timestamp and, since row 1354, the committed figure are
      // the fields both staff details carry, so neither is a difference.
      // refundUnattributedAt is the second field both staff details carry now: the admin
      // card's verdict reads the same two columns netRevenueOf prices from.
      [...adminWithoutShop, ...SELLER_REFUND_FIGURE_KEYS.filter((key) => key !== "refundSettledMinor" && key !== "refundUnattributedAt")].sort(),
    );
  });

  it("gives the list the same line fields and no line items", () => {
    const list = orderListSelect("buyer");

    for (const key of [
      "id",
      "status",
      "deliveryStatus",
      "total",
      "discountAmount",
      "createdAt",
      "paymentMethod",
      "refundStatus",
      "estimatedDeliverySource",
      "sessionId",
    ]) {
      expect(list).toHaveProperty(key, true);
    }
    expect(list).not.toHaveProperty("items");
    expect(list).not.toHaveProperty("userId");
  });
});

const LINE_KEYS = [
  "createdAt",
  "deliveryStatus",
  "discountAmount",
  "estimatedDeliveryAt",
  "estimatedDeliverySource",
  "id",
  // The number every list row prints for the order. It is on the line view for every audience,
  // so it belongs in the shared list.
  "orderNumber",
  "paymentMethod",
  "refundStatus",
  "status",
  "total",
].sort();

describe("the admin's recent orders", () => {
  const runRecent = async () => {
    const res = makeRes();
    const next = jest.fn();
    db.orders.findMany.mockResolvedValue([
      {
        ...fullOrderRow(),
        user: {
          id: BUYER_ID,
          name: "Zeyad",
          email: "z@example.com",
          phone: "+201000000000",
          role: "user",
          password: "hash",
        },
      },
    ]);
    await getRecentOrders({} as any, res, next);
    expect(next).not.toHaveBeenCalled();
    return res.json.mock.calls[0][0].orders;
  };

  it("carries the admin line fields, the buyer and one line item", async () => {
    const orders = await runRecent();

    // `orderHeadline` and `statusLabel` are the fold this widget now prints: the badge read
    // `order.status` before, so one order could read "Paid" here and "Cancelled" on the orders
    // list a click away (admin-dashboard-badge-reads-fold.spec.ts drives that). They are added
    // beside the line fields, not inside them - the line projection is unchanged.
    expect(Object.keys(orders[0]).sort()).toEqual([...LINE_KEYS, "items", "user", "orderHeadline", "statusLabel"].sort());
    // The buyer is picked too: the only field on the row not narrowed was the
    // one attached to it, and widening that select would have reached every
    // seller's list with nothing to catch it.
    expect(Object.keys(orders[0].user).sort()).toEqual(["email", "id", "name"]);
    expect(db.orders.findMany.mock.calls[0][0].select.user.select).toEqual({
      id: true,
      name: true,
      email: true,
    });
    expect(Object.keys(orders[0].items[0]).sort()).toEqual(
      ["price", "product", "productId", "quantity", "selectedOptions"].sort(),
    );
  });

  it("reads a projection rather than the whole row", async () => {
    await runRecent();

    const args = db.orders.findMany.mock.calls[0][0];
    expect(args).not.toHaveProperty("include");
    expect(args.select).not.toHaveProperty("refundNote");
    expect(args.select).not.toHaveProperty("needsReconciliationAt");
    expect(args.select).not.toHaveProperty("paymentIntentId");
    expect(args.select).not.toHaveProperty("shippingAddressSnapshot");
  });
});

describe("the seller's order list", () => {
  const runSeller = async () => {
    const res = makeRes();
    const next = jest.fn();
    db.orders.findMany.mockResolvedValue([
      {
        ...fullOrderRow(),
        user: {
          id: BUYER_ID,
          name: "Zeyad",
          email: "z@example.com",
          phone: "+201000000000",
          role: "user",
          password: "hash",
          avatar: { url: "avatar.png", public_id: "abc" },
        },
      },
    ]);
    db.orders.count.mockResolvedValue(1);
    await getSellerOrders({ seller: { id: "seller-1" }, query: {} } as any, res, next);
    expect(next).not.toHaveBeenCalled();
    return res.json.mock.calls[0][0].orders;
  };

  it("carries the seller line fields, the buyer and the personalisation", async () => {
    const orders = await runSeller();

    expect(Object.keys(orders[0]).sort()).toEqual([...LINE_KEYS, ...HEADLINE_KEY, "items", "user"].sort());
    // The row the mock returns carries the buyer's email, as a wider query
    // would: the response must still not, and neither may the query ask for it.
    expect(Object.keys(orders[0].user).sort()).toEqual(["avatar", "id", "name"]);
    expect(orders[0].user).not.toHaveProperty("email");
    expect(db.orders.findMany.mock.calls[0][0].select.user.select).toEqual({
      id: true,
      name: true,
      avatar: { select: { url: true } },
    });
    expect(Object.keys(orders[0].user.avatar)).toEqual(["url"]);
    expect(orders[0].user.avatar.url).toBe("avatar.png");
    expect(Object.keys(orders[0].items[0]).sort()).toEqual(
      ["personalizationData", "price", "productId", "quantity", "selectedOptions"].sort(),
    );
  });

  it("does not search by the buyer's email either", async () => {
    db.orders.findMany.mockResolvedValue([]);
    db.orders.count.mockResolvedValue(0);
    await getSellerOrders(
      { seller: { id: "seller-1" }, query: { search: "z@example.com" } } as any,
      makeRes(),
      jest.fn(),
    );
    const where = db.orders.findMany.mock.calls[0][0].where;
    const arms = JSON.stringify(where);
    expect(arms).not.toContain('"email"');
    // Searching by the buyer's name still works.
    expect(arms).toContain('"name"');
  });

  // The defect the reviewer found next door: the rows used to go back as they
  // came, so a seller's list carried the whole order row.
  it("does not hand the seller the reconciliation or refund bookkeeping", async () => {
    const orders = await runSeller();

    for (const internal of [
      "needsReconciliationAt",
      "reconciliationReason",
      "refundNote",
      "refundAttempts",
      "refundOwedMinor",
      // `refundedMinor` is NOT in this list any more: the buyer's detail carries it as the
      // first term of the owed line (committed less settled). It is still not a figure the
      // page states as money returned, and the list still does not carry it - the case
      // below pins both.
      "paymentIntentId",
      "shopId",
      "userId",
      "notes",
      "shippingAddressSnapshot",
      "stateProjection",
      "stateVersion",
      "refundSettledMinor",
      "chargebackLostAt",
    ]) {
      expect(Object.keys(orders[0])).not.toContain(internal);
    }
  });

  it("reads a projection rather than the whole row", async () => {
    await runSeller();

    const args = db.orders.findMany.mock.calls[0][0];
    expect(args).not.toHaveProperty("include");
    expect(args.select).not.toHaveProperty("refundNote");
    expect(args.select).toHaveProperty("needsReconciliationAt", true);
    expect(args.select).toHaveProperty("stateProjection", true);
  });
});

describe("the admin order search", () => {
  const runAdminSearch = async () => {
    const res = makeRes();
    const next = jest.fn();
    db.orders.findMany.mockResolvedValue([
      {
        ...fullOrderRow(),
        user: {
          id: BUYER_ID,
          name: "Zeyad",
          email: "z@example.com",
          phone: "+201000000000",
          role: "user",
          password: "hash",
          tokenVersion: 3,
          isBlocked: false,
        },
        shop: {
          id: "6512a1b2c3d4e5f60718293c",
          name: "Zeyad's shop",
          slug: "zeyads-shop",
          address: "1 Market St",
          sellerId: "seller-1",
          coverBanner: "banner.png",
          socialLinks: [{ x: "@zeyad" }],
        },
      },
    ]);
    db.orders.count.mockResolvedValue(1);
    await getAdminOrders({ query: {} } as any, res, next);
    expect(next).not.toHaveBeenCalled();
    return res.json.mock.calls[0][0].orders;
  };

  it("carries the admin line fields, a buyer name and a shop name", async () => {
    const orders = await runAdminSearch();

    expect(Object.keys(orders[0]).sort()).toEqual(
      [
        ...LINE_KEYS,
        "shop",
        "user",
        // The Payments page's two money columns, answered here from the same
        // module the seller's page uses, and the three flags that let the screen
        // say "not paid", "not recorded" and "refund pending" instead of
        // computing a figure of its own (row 408).
        "platformFee",
        "sellerEarning",
        "tookMoney",
        "feeRecorded",
        "refundReserved",
        // The payment column's word (row 1076). A refunded order keeps "Paid" in its
        // status column, so the word is decided here by the refund reader the buyer's
        // page prints from, and the screen prints what it was sent instead of the status.
        "paymentWord",
        // The second line under that word, for a refund the provider refused: the money did not
        // move, so the word stays "Paid" and the refusal has to be said under it or the row reads
        // like no attempt at all. Derived on the server from the same payload, in the operator's
        // own words rather than the buyer's.
        "paymentCaveat",
        // The refusal a person has to settle, which the queue shows beside the
        // held order. Admin only: the buyer's and the seller's lists must not
        // carry it, and the specs below pin that.
        "releaseRefusedReason",
        "releaseRefusedCaseId",
        "releaseRefusedAt",
      ].sort(),
    );
    expect(orders[0].user).toEqual({ id: BUYER_ID, name: "Zeyad" });
    expect(orders[0].shop).toEqual({ id: "6512a1b2c3d4e5f60718293c", name: "Zeyad's shop" });
  });

  it("does not hand the search the buyer's email, phone, role or flags", async () => {
    const orders = await runAdminSearch();

    for (const internal of ["email", "phone", "role", "password", "tokenVersion", "isBlocked"]) {
      expect(Object.keys(orders[0].user)).not.toContain(internal);
    }
  });

  it("does not hand the search the shop's address, seller id or social links", async () => {
    const orders = await runAdminSearch();

    for (const internal of ["address", "sellerId", "slug", "coverBanner", "socialLinks"]) {
      expect(Object.keys(orders[0].shop)).not.toContain(internal);
    }
  });

  it("reads a projection for the row, the buyer and the shop", async () => {
    await runAdminSearch();

    const args = db.orders.findMany.mock.calls[0][0];
    expect(args).not.toHaveProperty("include");
    expect(args.select.user.select).toEqual({ id: true, name: true });
    expect(args.select.shop.select).toEqual({ id: true, name: true });
    expect(args.select).not.toHaveProperty("refundNote");
    // The admin search reads the sweep's three guards to choose the payment column's word
    // (row 1076): a refund the sweep has stopped is a refund whose label is chosen beside a
    // different sentence. Read, never sent - the spec above pins that the row carries the word
    // and not these columns.
    expect(args.select).toHaveProperty("needsReconciliationAt", true);
    expect(args.select).toHaveProperty("fundsFrozenAt", true);
    expect(args.select).toHaveProperty("openCaseId", true);
  });
});

// The refusal an order's release left behind, on the one list that shows the
// held order and nowhere else.
//
// The mark was written and read by nothing, so an admin looking at an order
// whose money was held saw no reason on it. The admin orders queue carries it
// now. The two other lists spread the same line view and must not: a refusal
// names a case decision, which is operator vocabulary, and neither a buyer nor a
// seller has a page to read it on.
describe("the refusal a person has to settle", () => {
  const runAdminList = async () => {
    const res = makeRes();
    const next = jest.fn();
    db.orders.count.mockResolvedValue(1);
    await getAdminOrders({ query: {} } as any, res, next);
    expect(next).not.toHaveBeenCalled();
    return res.json.mock.calls[0][0].orders;
  };

  const runBuyerList = async () => {
    const res = makeRes();
    const next = jest.fn();
    await getUserOrders({ user: { id: BUYER_ID }, query: {} } as any, res, next);
    expect(next).not.toHaveBeenCalled();
    return res.json.mock.calls[0][0].orders;
  };

  const runSellerList = async () => {
    const res = makeRes();
    const next = jest.fn();
    await getSellerOrders({ seller: { id: "seller-1" }, query: {} } as any, res, next);
    expect(next).not.toHaveBeenCalled();
    return res.json.mock.calls[0][0].orders;
  };

  it("travels on the admin's list, so the queue can say why the order is held", async () => {
    const orders = await runAdminList();

    expect(orders[0].releaseRefusedReason).toBe("earning_unknown");
    expect(orders[0].releaseRefusedCaseId).toBe("6512a1b2c3d4e5f607182944");
    expect(orders[0].releaseRefusedAt).toEqual(new Date("2026-12-08T21:12:00Z"));
    // The mock returns the whole row whatever the select says, so only the select
    // can hold this: drop one of these from it and the field vanishes from the
    // queue with every assertion above still green.
    //
    // Asserted against the view itself rather than against three names: the three
    // names cover today's fields, and a fourth added to the view would reach the
    // select and the response with this case still green. This one grows with it.
    const view = Object.keys(ORDER_ADMIN_RELEASE_REFUSAL_VIEW);
    expect(view.length).toBeGreaterThan(0);
    for (const key of view) {
      expect(db.orders.findMany.mock.calls[0][0].select[key]).toBe(true);
      expect(orders[0]).toHaveProperty(key);
    }
  });

  it("stays off the buyer's list and the seller's list", async () => {
    const buyer = await runBuyerList();
    const seller = await runSellerList();

    for (const row of [buyer[0], seller[0]]) {
      expect(row).not.toHaveProperty("releaseRefusedReason");
      expect(row).not.toHaveProperty("releaseRefusedCaseId");
      expect(row).not.toHaveProperty("releaseRefusedAt");
    }
    for (const call of [db.orders.findMany.mock.calls[0], db.orders.findMany.mock.calls[1]]) {
      expect(call[0].select).not.toHaveProperty("releaseRefusedReason");
    }
  });
});

describe("the state a route answers with when the row carries a snapshot", () => {
  // The risk this cut adds is not in the fold: it is that a route reads a snapshot it
  // should not have. These cases drive the real route, so a reader that checks for a
  // snapshot and not for its stamp is caught here rather than in a report.
  const log = [
    { seq: 1, kind: "order_placed", actorType: "buyer", at: new Date("2026-12-01T10:00:00Z"), data: null },
    { seq: 2, kind: "packed", actorType: "seller", at: new Date("2026-12-02T10:00:00Z"), data: null },
  ];

  it("answers from the snapshot when its stamp is the row's version, and that is the log's answer", async () => {
    const snapshot = projectOrderState(projectOrderState(null, log[0] as any, 1), log[1] as any, 2);
    db.order_events.findMany.mockResolvedValue(log);
    db.orders.findUnique.mockResolvedValue({ ...fullOrderRow(), stateVersion: 2, stateProjection: snapshot });

    const order = await runDetail("seller");

    expect(order.stateKnown).toBe(true);
    expect(order.state).toEqual(deriveOrderState(log as any));
    expect(order.state.deliveryStatus).toBe("Packed");
  });

  it("reads the snapshot even when it disagrees with the log, which is what the replay check reports", async () => {
    // A current snapshot is the answer, by design: it is the fold the row was written with,
    // and a row whose snapshot disagrees with its log is a finding for the nightly replay
    // (projection-disagrees), not something a request re-derives per reader. This case is
    // what fails if the route stops reading the snapshot at all.
    const current = { ...projectOrderState(null, log[0] as any, 2), deliveryStatus: "Shipped" };
    db.order_events.findMany.mockResolvedValue(log);
    db.orders.findUnique.mockResolvedValue({ ...fullOrderRow(), stateVersion: 2, stateProjection: current });

    const order = await runDetail("seller");

    expect(order.state.deliveryStatus).toBe("Shipped");
    expect(order.state).toEqual(deriveOrderStateFromProjection(current as any));
    expect(order.state).not.toEqual(deriveOrderState(log as any));
  });

  it("answers from the log when the snapshot is stale, not from the snapshot", async () => {
    // A snapshot stamped one version behind the row: it says Ordered, the log says
    // Packed, and the route must answer Packed. This is the case a reader that looks
    // for a snapshot and not for its stamp fails.
    const stale = projectOrderState(null, log[0] as any, 1);
    db.order_events.findMany.mockResolvedValue(log);
    db.orders.findUnique.mockResolvedValue({ ...fullOrderRow(), stateVersion: 2, stateProjection: stale });

    const order = await runDetail("seller");

    expect(order.state.deliveryStatus).toBe("Packed");
    // The route folds the log with the row's own column beside it, so the expectation does too:
    // this log never settles a refund, and a fold without the column would answer 0/"none" over a
    // row whose column carries the figure.
    expect(order.state).toEqual(deriveOrderState(log as any, fullOrderRow().refundedMinor ?? null));
    expect(order.state).not.toEqual(deriveOrderStateFromProjection(stale));
  });
});

describe("one order headline for the buyer detail and seller list", () => {
  const log = ["order_placed", "payment_settled", "shipped"].map((kind, i) => ({
    seq: i + 1, kind, actorType: "system", at: new Date("2026-12-01T10:00:00Z"), data: null,
  }));
  const snapshot = log.reduce<ReturnType<typeof projectOrderState> | null>(
    (prior, event) => projectOrderState(prior, event, event.seq),
    null,
  );
  const otherId = "6512a1b2c3d4e5f60718293f";
  const runList = async () => {
    const res = makeRes();
    const next = jest.fn();
    await getSellerOrders({ seller: { id: "seller-1" }, query: {} } as any, res, next);
    expect(next).not.toHaveBeenCalled();
    return res.json.mock.calls[0][0].orders;
  };

  it.each([
    { refundStatus: null, refundSettledMinor: null, label: "Shipped", part: "left the shop" },
    { refundStatus: "pending", refundSettledMinor: null, label: "Refund pending", part: "not been able to confirm" },
    // The settled figure reaches the total, so this row holds the completion and the sentence
    // says it: the label and the line both come from that one fact.
    { refundStatus: "refunded", refundSettledMinor: 25000, label: "Refund issued", part: "is complete" },
    { refundStatus: "refunded", refundSettledMinor: 10000, label: "Partially refunded", part: "has been refunded" },
    { refundStatus: "manual_settled", refundSettledMinor: null, label: "Shipped", part: "left the shop" },
  ])("uses existing words for $label; reads the same fact from the fold or the order row", async ({ label, part, ...facts }) => {
    const order = {
      ...fullOrderRow(), ...facts, needsReconciliationAt: null,
      stateVersion: 3, stateProjection: snapshot, deliveryStatus: "Packed",
    };
    db.orders.findUnique.mockResolvedValue(order);
    db.orders.findMany.mockResolvedValue([order]);
    db.orders.count.mockResolvedValue(1);
    db.order_events.findMany.mockResolvedValue(log);

    const buyer = await runDetail("user");
    db.order_events.findMany.mockClear();
    const [seller] = await runList();
    expect(seller.orderHeadline).toEqual(buyer.orderHeadline);
    // The exact shape, and it caught the new field before the patch existed: the partial row's
    // headline carries a state form beside its sentence, and every other row in this table has
    // none - so the field is absent rather than null on those, which is the difference this
    // assertion exists to see.
    expect(seller.orderHeadline).toEqual({
      label,
      sentence: expect.stringContaining(part),
      buyerUpdate: label !== "Shipped",
      ...(label === "Partially refunded" ? { stateSentence: PART_REFUND_STATE_SENTENCE } : {}),
    });
    expect(seller.status).toBe("Paid");
    expect(seller.deliveryStatus).toBe("Packed");
    expect(db.order_events.findMany).not.toHaveBeenCalled();
  });

  it("uses the existing settled-part sentence when an older bare token would read as a whole refund", async () => {
    const settled = { ...log[2], kind: "refund_settled", seq: 4, data: { full: false, amountMinor: 10000 } };
    const order = {
      ...fullOrderRow(), refundStatus: "refunded", refundSettledMinor: null,
      stateVersion: 4, stateProjection: projectOrderState(snapshot, settled, 4),
    };
    db.order_events.findMany.mockResolvedValue([...log, settled]);
    db.orders.findUnique.mockResolvedValue(order);
    db.orders.findMany.mockResolvedValue([order]);
    db.orders.count.mockResolvedValue(1);
    const buyer = await runDetail("user");
    const [seller] = await runList();
    expect(seller.orderHeadline).toEqual(buyer.orderHeadline);
    // No state sentence on this row, and that is a fact rather than an omission: its part comes
    // from the fold's own line, and the state form is set only by the refund reader's partial arm,
    // which does not speak for a row whose part the fold already carries.
    expect(seller.orderHeadline).toEqual({ label: "Partially refunded", sentence: "100.00 EGP of 250.00 EGP has been refunded.", buyerUpdate: true });
  });

  it("looks up a current cancelled snapshot's cause in a page-scoped batch", async () => {
    const close = { seq: 4, kind: "order_closed", actorType: "provider", at: log[2].at, data: { cause: "shop_blocked", refunded: true } };
    const order = {
      ...fullOrderRow(), status: "Cancelled", refundStatus: "refunded", refundSettledMinor: 25000,
      stateVersion: 4, stateProjection: projectOrderState(snapshot, close, 4),
    };
    db.orders.findUnique.mockResolvedValue(order);
    db.orders.findMany.mockResolvedValue([order]);
    db.orders.count.mockResolvedValue(1);
    db.order_events.findMany.mockResolvedValue([...log, close].map((event) => ({ ...event, orderId: ORDER_ID })));
    const buyer = await runDetail("user");
    db.order_events.findMany.mockClear();
    const [seller] = await runList();
    expect(seller.orderHeadline).toEqual(buyer.orderHeadline);
    expect(seller.orderHeadline).toMatchObject({ label: "Cancelled", sentence: "The shop is no longer available, so this order was cancelled.", buyerUpdate: false });
    expect(seller.orderHeadline.refundDetail.sentence).toContain(refundedSettledSentence());
    expect(db.order_events.findMany).toHaveBeenCalledTimes(1);
  });

  it("replays missing histories in one page-scoped query without mixing orders", async () => {
    db.orders.findMany.mockResolvedValue([
      { ...fullOrderRow(), id: ORDER_ID, stateVersion: 3, stateProjection: { ...snapshot, version: 2 }, refundStatus: null },
      { ...fullOrderRow(), id: otherId, stateVersion: 2, stateProjection: null, refundStatus: null },
    ]);
    db.orders.count.mockResolvedValue(2);
    db.order_events.findMany.mockResolvedValue([
      ...log.map((event) => ({ ...event, orderId: ORDER_ID })),
      ...log.slice(0, 2).map((event) => ({ ...event, orderId: otherId })),
    ]);

    const [first, second] = await runList();
    expect(first.orderHeadline.label).toBe("Shipped");
    expect(second.orderHeadline.label).toBe("Order placed");
    expect(db.order_events.findMany).toHaveBeenCalledTimes(1);
    expect(db.order_events.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { orderId: { in: [ORDER_ID, otherId] } },
      orderBy: { seq: "asc" },
    }));
    // The cases are the both-types aggregation: one read, and its match names both orders.
    expect(db.order_cases.aggregateRaw).toHaveBeenCalledTimes(1);
    expect(db.order_cases.aggregateRaw.mock.calls[0][0].pipeline[0].$match.orderId.$in).toEqual([
      { $oid: ORDER_ID },
      ORDER_ID,
      { $oid: otherId },
      otherId,
    ]);
    expect(db.ledger_entries.findMany).toHaveBeenCalledTimes(1);
    expect(db.ledger_entries.findMany.mock.calls[0][0].where.orderId).toEqual({ in: [ORDER_ID, otherId] });
  });
});

describe("the buyer order support summary", () => {
  const paid = (extra = {}) => ({
    ...fullOrderRow(), status: "Paid", deliveryStatus: "Delivered", refundStatus: null,
    needsReconciliationAt: null, openCaseId: null, fundsFrozenAt: null,
    createdAt: new Date("2026-01-01T09:17:01Z"), deliveredAt: null, estimatedDeliveryAt: null,
    ...extra,
  });

  it("uses actual arrival plus the widest product window when that beats the estimate", async () => {
    const base = fullOrderRow();
    const first = base.items[0];
    const second = { ...first, productId: "6512a1b2c3d4e5f607182941" };
    db.orders.findUnique.mockResolvedValue(paid({
      estimatedDeliveryAt: new Date("2026-01-05T12:00:00Z"), deliveredAt: new Date("2026-02-05T12:00:00Z"),
      items: [first, second],
    }));
    db.products.findMany.mockResolvedValue([
      { id: first.productId, title: "Mug", images: [], returnWindowDays: 7 },
      { id: second.productId, title: "Plate", images: [], returnWindowDays: 21 },
    ]);
    const order = await runDetail("user");
    // The window closes on 2026-02-26, which is in the past at any run after that date, so the
    // action is "none": the report control is only offered while the window is open, and the page
    // and the route now answer that question the same way.
    expect(order.orderSupport).toMatchObject({ action: "none", closesAt: "2026-02-26T21:59:59.999Z" });
    expect(order.items[1].product).toEqual({ id: second.productId, title: "Plate", images: [] });
    expect(order).not.toHaveProperty("deliveredAt");
    expect(order).not.toHaveProperty("reconciliationReason");
  });

  it("offers the report only while the window is open, and the page and the route agree", async () => {
    // The control and the route disagreed: a live "There's a problem" was drawn beside "The last
    // day to open one was 12 Nov 2026", and the POST could only be refused. Both now ask the same
    // two functions, so a closed window means no control - and an open one still means a control,
    // which is the half that proves the guard is the window rather than a blanket refusal.
    const day = 24 * 60 * 60 * 1000;
    db.products.findMany.mockResolvedValue([{ id: fullOrderRow().items[0].productId, title: "Mug", images: [], returnWindowDays: 7 }]);

    // Both clocks have to be open: the delivery window counts from the arrival, and the 180-day
    // cap counts from the order, which is why the placed date moves with the arrival here.
    db.orders.findUnique.mockResolvedValue(
      paid({ createdAt: new Date(Date.now() - 3 * day), deliveredAt: new Date(Date.now() - 2 * day) }),
    );
    expect((await runDetail("user")).orderSupport.action).toBe("report");

    db.orders.findUnique.mockResolvedValue(
      paid({ createdAt: new Date(Date.now() - 401 * day), deliveredAt: new Date(Date.now() - 400 * day) }),
    );
    expect((await runDetail("user")).orderSupport.action).toBe("none");
  });

  it("keeps a null window and the exact hard cap when neither delivery date exists", async () => {
    db.orders.findUnique.mockResolvedValue(paid());
    // No delivery date, so the 180-day limit is the only clock, and it ran out on 2026-06-30.
    expect((await runDetail("user")).orderSupport).toMatchObject({
      action: "none", closesAt: null, refundLimitAt: "2026-06-30T09:17:01.000Z",
    });
    db.orders.findUnique.mockResolvedValue(paid({ deliveredAt: new Date("2026-06-29T12:00:00Z") }));
    expect((await runDetail("user")).orderSupport.closesAt).toBe("2026-06-30T09:17:01.000Z");
  });

  it("says unknown on failure, and keeps closed accounts and deleted orders out of the support read", async () => {
    db.orders.findUnique.mockResolvedValue(paid());
    db.help_requests.findFirst.mockRejectedValueOnce(new Error("support query unavailable"));
    expect((await runDetail("user")).orderSupport.action).toBe("unknown");
    db.help_requests.findFirst.mockClear();
    expect((await runDetail("user", { id: BUYER_ID, isDeleted: true })).orderSupport.action).toBe("none");
    db.orders.findUnique.mockResolvedValue(paid({ isDeleted: true }));
    expect((await runDetail("user")).orderSupport.action).toBe("none");
    expect(db.help_requests.findFirst).not.toHaveBeenCalled();
    expect(await runDetail("seller")).not.toHaveProperty("orderSupport");
  });

  it("does not advertise a form the existing write gate refuses", async () => {
    db.orders.findUnique.mockResolvedValue(paid({ needsReconciliationAt: new Date(), reconciliationKind: "dispute" }));
    expect((await runDetail("user")).orderSupport.action).toBe("none");
  });

  it("offers the case link only where the case screen can resolve the case", async () => {
    db.orders.findUnique.mockResolvedValue(paid());
    mockOrderCase(ORDER_ID, { status: "open", openedAt: new Date("2026-01-05T10:00:00Z") });
    expect((await runDetail("user")).orderSupport).toMatchObject({
      action: "view_case", closesAt: null, caseState: "open", reportedAt: "2026-01-05T10:00:00.000Z",
    });
    // A decided case with no marker on any request is a row the case screen cannot read:
    // it fetches the case from the request's caseOpenedAt or its own openCase, so a link
    // there would open a page with nothing on it. Nothing is offered, and no deadline
    // either, because the window that case used is spent.
    mockOrderCase(ORDER_ID, { status: "decided", openedAt: new Date("2026-01-02T10:00:00Z") });
    expect((await runDetail("user")).orderSupport).toMatchObject({
      action: "none", closesAt: null, refundLimitAt: null,
    });
    // A row in a state the model does not name - the two live `awaiting_admin` rows - is a
    // case the buyer is shown, and the state it carries is the catch-all rather than the raw
    // string, because the page prints a sentence per state it can name.
    mockOrderCase(ORDER_ID, { status: "awaiting_admin", openedAt: new Date("2026-01-05T10:00:00Z") });
    expect((await runDetail("user")).orderSupport).toMatchObject({
      action: "view_case", caseState: "in_review", reportedAt: "2026-01-05T10:00:00.000Z",
    });
    db.order_cases.findFirst.mockResolvedValue(null);
  db.order_cases.aggregateRaw.mockResolvedValue(null);
  });

  it("asks for the order's case in both forms of the id it is stored under", async () => {
    db.orders.findUnique.mockResolvedValue(paid());
    mockOrderCase(ORDER_ID, { status: "open", openedAt: new Date("2026-01-05T10:00:00Z") });
    await runDetail("user");
    // The read's own request, not its answer: a case row can be stored with the order's id as
    // an ObjectId or as a plain string, and a read that names only one of them leaves the
    // other invisible - which is how five orders offered "Report a problem" over a live case.
    const match = db.order_cases.aggregateRaw.mock.calls[0][0].pipeline[0].$match;
    expect(match.orderId.$in).toEqual(expect.arrayContaining([{ $oid: ORDER_ID }, ORDER_ID]));
  });

  it("offers the case link from the request's own marker, and no deadline beside it", async () => {
    db.orders.findUnique.mockResolvedValue(paid());
    db.help_requests.findFirst.mockResolvedValue({
      createdAt: new Date("2026-01-01T10:00:00Z"), type: "damaged",
      caseOpenedAt: new Date("2026-01-05T10:00:00Z"), sellerNotifiedAt: new Date("2026-01-01T10:00:05Z"),
    });
    // The state and the day the buyer reported it, so the card can say what is happening
    // instead of only naming a link they already knew about - and the case's refund state, which
    // is null here because this fixture's case row carries none. The field is on the payload
    // unconditionally: a case with no refund state and a case whose state is missing must read the
    // same to the page, and an absent key would make the page's fallback untestable.
    expect((await runDetail("user")).orderSupport).toEqual({
      action: "view_case", closesAt: null, refundLimitAt: null, sellerNotifiedAt: null,
      caseUnlockedAt: null, caseState: "open", caseRefundStatus: null,
      reportedAt: "2026-01-01T10:00:00.000Z",
    });
    // The same read carries the case's own refund state, which the money block needs on the card
    // order whose column was closed out as refunded when the case took the money over. One pipeline,
    // one row: this field and `caseState` above come from the same `$sort`/`$limit 1`.
    mockOrderCase(ORDER_ID, {
      status: "open", openedAt: new Date("2026-01-05T10:00:00Z"), refundStatus: "manual_pending",
    });
    expect((await runDetail("user")).orderSupport).toMatchObject({
      action: "view_case", caseState: "open", caseRefundStatus: "manual_pending",
    });
    // No case row, which is what this test's other arms read: they assert what the request link
    // says, and a case row left standing answers for them instead.
    mockOrderCase(ORDER_ID, null);

    // And the same request without a case is the request link, with the seller's notice
    // and the unlock date the help route would answer with.
    db.help_requests.findFirst.mockResolvedValue({
      createdAt: new Date("2026-01-01T10:00:00Z"), type: "damaged",
      caseOpenedAt: null, sellerNotifiedAt: new Date("2026-01-01T10:00:05Z"),
      caseUnlockedAt: new Date("2026-01-03T10:00:00Z"),
    });
    // No unlock date on an ask whose 48 hours are long gone: the case route answers null
    // for every reason that is not "locked", because a stored date in the past would
    // promise an unlock that already went. This read says what that route says.
    expect((await runDetail("user")).orderSupport).toMatchObject({
      action: "view_request", sellerNotifiedAt: "2026-01-01T10:00:05.000Z", caseUnlockedAt: null,
    });
    // A fresh ask is the locked state, and there the date the help route answers with is
    // the one this payload carries: the stored moment, not a second sum.
    const justAsked = new Date(Date.now() - 60_000);
    const unlocks = new Date(justAsked.getTime() + 48 * 60 * 60 * 1000);
    db.help_requests.findFirst.mockResolvedValue({
      createdAt: justAsked, type: "damaged", caseOpenedAt: null,
      sellerNotifiedAt: justAsked, caseUnlockedAt: unlocks,
    });
    expect((await runDetail("user")).orderSupport).toMatchObject({
      action: "view_request", caseUnlockedAt: unlocks.toISOString(),
    });
    db.help_requests.findFirst.mockResolvedValue(null);
  });
});
