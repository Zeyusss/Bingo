// Row 1300: a case's hand refund pays its whole decision amount over money the
// provider has already sent back.
//
// Measured on 3749bf4d by driving settleManualRefund with the row the
// charge.refunded webhook leaves behind: order total 1000.00, a case decision of
// 300.00, a 200.00 partial settles at the provider after the decision, then an
// admin confirms the hand payout. The route returned ok and wrote a cod_settlement
// debit of 300.00 where 100.00 was owed, and the same transaction marked the case
// manual_settled and cleared the order to "refunded", so nothing downstream saw the
// excess.
//
// A subtraction from the settled marker is not the fix, and this file is written so
// that the wrong fix cannot pass. The marker is the order's whole history; the cap a
// decision writes is incremental - decideCase caps it at total less refundedMinor
// (case-rules.ts:352-364) - so a 300.00 decision on an order that had already
// returned 200.00 is allowed, and it owes 300.00, not 100.00. The two shapes leave
// the SAME row: committed 500.00, marker 200.00, decision 300.00, manual_pending.
// Nothing on the row says which it is, which is why the decision records the marker
// as it stood (refundSettledBaseMinor) and the route pays the difference since then.
//
// So this file asserts four things, and each of them can fail on its own:
//   1. the after-decision shape pays the decision less what settled after it;
//   2. the before-decision shape pays the whole decision - the shape a plain
//      subtraction gets wrong, and the one that would have caught it;
//   3. the route refuses when the money that settled since the decision covers it;
//   4. the reads that price the payout carry both columns, because a guard against a
//      column a projection does not select reads undefined and passes.
//
// What the seller-ledger writer does with the settlement is proved in its own
// specs; here it is a double, so the only reads of the order row are this route's.

import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

const { resetRawCommandDoubles } = require("../helpers/raw-command");

const orderEventRows: any[] = [];

jest.mock("@packages/libs/prisma", () => {
  const tx = {
    order_cases: { update: jest.fn(), updateMany: jest.fn(), count: jest.fn(async () => 0), aggregateRaw: jest.fn() },
    orders: { update: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
    case_events: { create: jest.fn() },
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),

    // The settle now appends its `refund_settled` to the ORDER's log as well as the case's, so the
    // transaction has to answer the writer's reads: the log's highest seq, the idempotency key, and
    // the append itself (row 2657).
    // Stateful, because the writer refuses a second event for the same key by reading the log it
    // wrote: a double that always answers "not there" cannot fail when the key stops being unique.
    order_events: {
      findMany: jest.fn(async () => orderEventRows.map((_row, index) => ({ seq: index + 1 }))),
      findUnique: jest.fn(async (args: any) =>
        orderEventRows.find((row) => row?.idempotencyKey === args?.where?.idempotencyKey) ?? null,
      ),
      create: jest.fn(async (args: any) => {
        orderEventRows.push(args?.data ?? {});
        return args?.data ?? {};
      }),
    },
    ledger_entries: { create: jest.fn(), findMany: jest.fn(async () => []), findFirst: jest.fn() },
    ledger_refusals: { create: jest.fn() },
    wallet_locks: { upsert: jest.fn(async () => ({ serial: 1 })) },
    shops: { findUnique: jest.fn(async () => null) },
  };
  const prisma: any = {
    order_cases: { findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn() },
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    order_items: { findMany: jest.fn() },
    case_events: { create: jest.fn(), findMany: jest.fn() },
    notifications: { create: jest.fn() },
    shops: { findUnique: jest.fn() },
    users: { findUnique: jest.fn() },
    ledger_entries: { findFirst: jest.fn() },
    $transaction: jest.fn(async (fn: any) => fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle(tx))),
  };
  prisma.__tx = tx;
  return { __esModule: true, default: prisma };
});

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { set: jest.fn(), del: jest.fn(), eval: jest.fn() },
}));

jest.mock("../../apps/order-service/src/utils/payment-provider", () => {
  // Only the provider lookup is faked. Every other member is the shipped one, so a test cannot
  // pass against a rule the tree no longer has - which is what a hand-written factory did here
  // until a production import (handPayableWithoutRead) landed on a hole in it.
  const actual = jest.requireActual("../../apps/order-service/src/utils/payment-provider");
  return { ...actual, resolveProvider: jest.fn() };
});

jest.mock("../../apps/order-service/src/utils/payment-capture", () => ({
  captureStateAtProvider: jest.fn(async () => "captured"),
}));

// The writer is a double here: its reads of the order would otherwise arrive
// through the same findUnique the guard uses, and the point of this file is which
// columns the guard's own read carries.
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerQuietly: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
  syncSellerLedgerInTransaction: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
  syncSellerLedgerForOrder: jest.fn(),
  readShopLedger: jest.fn(),
  heldMinorForShop: jest.fn(),
  paidDirectlyToSellerMinor: jest.fn(),
  unattributedMinorForShop: jest.fn(),
  discountMinorForShop: jest.fn(),
  ledgerStartOf: jest.fn(),
  releaseDelayDaysForShop: jest.fn(),
  ORDER_LEDGER_SELECT: {},
}));

jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  __esModule: true,
  completeOrders: jest.fn(),
}));

const prisma = require("@packages/libs/prisma").default;
const { settleManualRefund } = require("../../apps/order-service/src/utils/case-decision");
const { deriveOrderState } = require("@packages/utils/order-state");

const db = prisma as any;
const { caseRowsAggregateRaw } = require("./helpers/order-case-rows-double");
const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

// The case the decision left behind: decided for 300.00, and its refund is waiting
// on a person because the provider would not send it.
const decidedCase = {
  id: "case-1",
  orderId: ORDER_ID,
  userId: "buyer-1",
  status: "decided",
  decidedAt: new Date("2026-12-09T06:00:00.000Z"),
  decisionAmountMinor: 300_00,
  refundStatus: "manual_pending",
  refundKey: "case-refund-case-1",
  reopenedAt: null,
  autoDecidedAt: null,
};

// The order as the webhook leaves it after a 200.00 partial settles: the committed
// figure and the settled marker both rise (orders.ts:1854-1869), and the status
// stays "manual_pending" because the promotion after that write leaves a case-owned
// row alone (orders.ts:1904-1914).
//
// The two shapes this file tells apart carry the same three figures and differ only
// in the base the decision recorded: 0 when the 200.00 landed after the decision,
// 200.00 when it landed before.
const orderRow = {
  id: ORDER_ID,
  userId: "buyer-1",
  shopId: "shop-1",
  status: "Paid",
  isDeleted: false,
  paymentMethod: "Cash on Delivery",
  paymentIntentId: null,
  total: 1000,
  platformFeeMinor: 0,
  platformFeeRecordedAt: null,
  refundedMinor: 500_00,
  refundSettledMinor: 200_00,
  refundSettledBaseMinor: 0,
  refundStatus: "manual_pending",
  refundUnattributedAt: null,
  fundsHeldBy: null,
  chargebackLostAt: null,
  chargebackLostMinor: null,
  needsReconciliationAt: null,
  reconciliationReason: null,
  reconciliationKind: null,
  deliveryStatus: null,
  deliveredAt: null,
  deliveryConfirmedAt: null,
  cashRemittedAt: null,
};

// The transaction's read, projected the way Prisma projects it: a select that does
// not name a column returns a row without it. A mock that hands back every column
// whatever the select says cannot fail when the select loses one, which is exactly
// how this defect would survive its own fix.
const project = (row: Record<string, any>, select?: Record<string, any>) =>
  select ? Object.fromEntries(Object.keys(select).map((key) => [key, row[key]])) : { ...row };

const readAs = (row: Record<string, any>) => {
  db.__tx.orders.findUnique.mockImplementation(async (args: any) => project(row, args?.select));
};

// The reads that price the payout, told apart from every other order read the settle takes.
//
// `refundedMinor` alone stopped being the discriminator when the event writer's own row read began
// selecting that column to seed a snapshot's provenance: that read carries `stateProjection` and is
// not pricing anything. A payout read is a money read and never a snapshot read, so the filter names
// both halves rather than widening the assertion to cover a read it was never about.
const pricedReads = () =>
  db.__tx.orders.findUnique.mock.calls
    .map(([args]: any[]) => args?.select)
    .filter((select: any) => select && "refundedMinor" in select && !("stateProjection" in select));

const settle = (reference = "vodafone-1") =>
  settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference });

const settlementDebits = () =>
  db.__tx.ledger_entries.create.mock.calls
    .map(([args]: any[]) => args?.data)
    .filter((data: any) => data && data.entryType === "cod_settlement");

// The order's own log, which this settle did not write before row 2657: its `refund_settled` went to
// `case_events` only, so the fold that the buyer's page reads never saw the payout.
const orderEvents = () =>
  db.__tx.order_events.create.mock.calls
    .map(([args]: any[]) => args?.data)
    .filter((data: any) => data && data.kind === "refund_settled");

// The order's movement log, which `recordRefundMovementIn` appends: a `refund_committed` or a
// `refund_released` with the amount that actually moved. A row that moves nothing appends neither.
const movementEvents = () =>
  orderEventRows.filter((row) => row?.kind === "refund_committed" || row?.kind === "refund_released");

const settlementEvents = () =>
  db.__tx.case_events.create.mock.calls
    .map(([args]: any[]) => args?.data)
    .filter((data: any) => data && data.kind === "refund_settled");

beforeEach(() => {
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
  jest.clearAllMocks();
  orderEventRows.length = 0;
  // The release reads the order's holding cases through the both-types reader: no other case
  // on any order unless a case says otherwise.
  db.__tx.order_cases.aggregateRaw.mockImplementation(caseRowsAggregateRaw([]));
  db.$transaction.mockImplementation(async (fn: any) => fn(asTransactionHandle(db.__tx)));
  db.order_cases.findUnique.mockResolvedValue({ ...decidedCase });
  db.orders.findUnique.mockResolvedValue({ ...orderRow });
  readAs(orderRow);
  db.__tx.orders.updateMany.mockResolvedValue({ count: 1 });
  db.__tx.order_cases.update.mockResolvedValue({});
  db.__tx.case_events.create.mockResolvedValue({});
  db.__tx.ledger_entries.create.mockResolvedValue({});
  db.ledger_entries.findFirst.mockResolvedValue(null);
});

describe("a hand payout after money already went back", () => {
  it("debits the decision less what the provider settled after it", async () => {
    const result = await settle();

    expect(result).toEqual({ ok: true });
    const debits = settlementDebits();
    expect(debits).toHaveLength(1);
    // 300.00 decided, 200.00 back with the buyer after the decision: 100.00 is owed.
    expect(debits[0].amountMinor).toBe(100_00);
    // Keyed per payment: the reference is what tells a second instalment on the same decision
    // from a replay of this one.
    expect(debits[0].idempotencyKey).toBe("case-refund-case-1-settled-vodafone-1");
    // The case event carries the money that moved, and says why it is less than the
    // decision: months later that note is the only place a person can read it.
    const event = settlementEvents()[0];
    expect(event.amountMinor).toBe(100_00);
    expect(event.note).toContain("200.00 EGP");
    expect(event.note).toContain("100.00 EGP");
    // The order still leaves the queue in the same transaction, and it leaves carrying
    // the money that moved: 100.00 on top of the 200.00 the provider had already settled
    // (row 1287). The marker is raised, not assigned, because the row's history is not
    // this payout.
    expect(db.__tx.orders.updateMany).toHaveBeenCalledWith({
      // The figures this subtraction was computed from, pinned: the row's committed total and
      // the marker as they were read.
      where: { id: ORDER_ID, refundStatus: "manual_pending", refundedMinor: 500_00, refundSettledMinor: 200_00 },
      data: {
        refundStatus: "refunded",
        refundSettledMinor: { increment: 100_00 },
        // 500.00 committed less the 200.00 the provider settled inside the decision's lifetime.
        // The value, not its presence: this is the clamp's arithmetic and the point of the cut.
        refundedMinor: 300_00,
        refundSettledAt: expect.any(Date),
        refundOwedMinor: null,
        refundSettledBaseMinor: null,
        refundNote: null,
        // The commission this refund did not return. A person moved this money, so no rail asked
        // the provider for the fee back, and the stamp is the only record of which rail returned
        // it - a commission returned on a refunded order is otherwise unreadable.
        platformFeeKeptAt: expect.any(Date),
           },
    });
  });

  it("pays the whole decision when the money settled before it was decided", async () => {
    // The same row, and the opposite meaning: the 200.00 went back before this case
    // was decided, so the decision's 300.00 is money the buyer is still owed and all
    // of it is payable by hand. A subtraction from the marker pays 100.00 here and
    // leaves the buyer 200.00 short, which is why the base is recorded at the
    // decision rather than inferred from the row.
    readAs({ ...orderRow, refundSettledBaseMinor: 200_00 });

    const result = await settle();

    expect(result).toEqual({ ok: true });
    const debits = settlementDebits();
    expect(debits).toHaveLength(1);
    expect(debits[0].amountMinor).toBe(300_00);
    // Nothing settled since the decision, so the event says nothing about an offset.
    expect(settlementEvents()[0].amountMinor).toBe(300_00);
  });

  it("refuses when the money that settled since the decision is the whole decision", async () => {
    readAs({ ...orderRow, refundedMinor: 300_00, refundSettledMinor: 300_00, refundSettledBaseMinor: 0 });

    const result = await settle();

    // Paying nothing and closing would record a hand payout that never happened and
    // take the row out of the queue with it, so the route refuses and a person reads
    // the two figures.
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("the route settled a refund that owed nothing by hand");
    expect(result.code).toBe(409);
    expect(result.reason).toBe("settled_at_or_above_decision");
    expect(result.message).toContain("300.00 EGP");
    expect(settlementDebits()).toHaveLength(0);
    expect(db.__tx.order_cases.update).not.toHaveBeenCalled();
    expect(db.__tx.case_events.create).not.toHaveBeenCalled();
    expect(db.__tx.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses when the money that settled since the decision is more than the decision", async () => {
    readAs({ ...orderRow, refundedMinor: 450_00, refundSettledMinor: 400_00, refundSettledBaseMinor: 0 });

    const result = await settle();

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("the route settled a refund that owed nothing by hand");
    expect(result.reason).toBe("settled_at_or_above_decision");
    expect(result.message).toContain("400.00 EGP");
    expect(settlementDebits()).toHaveLength(0);
  });

  it("refuses when the order's cap is below the decision, and names both figures and the reopen", async () => {
    // The row the close cannot repair by itself: 300.00 decided, 200.00 set aside. Paying the
    // decision records 100.00 more as refunded than the order ever promised, and the close's
    // release cannot put that back - it only takes the recorded figure down to what moved. So the
    // route refuses, and it says so in the reduce route's own words, so that one situation reads
    // one way whichever route a person presses.
    readAs({ ...orderRow, refundOwedMinor: 200_00, refundedMinor: 300_00, refundSettledMinor: null });

    const result = await settle();

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("the route settled a decision larger than the cap it was set against");
    expect(result.code).toBe(409);
    expect(result.reason).toBe("cap_below_decision");
    expect(result.message).toContain("200.00 EGP");
    expect(result.message).toContain("300.00 EGP");
    expect(result.message).toContain("reopening the case and deciding the smaller one");
    expect(settlementDebits()).toHaveLength(0);
    expect(db.__tx.orders.updateMany).not.toHaveBeenCalled();
    expect(db.__tx.case_events.create).not.toHaveBeenCalled();
  });

  it("still pays the whole decision when nothing has settled", async () => {
    readAs({ ...orderRow, refundedMinor: 300_00, refundSettledMinor: null, refundSettledBaseMinor: 0 });

    const result = await settle();

    expect(result).toEqual({ ok: true });
    const debits = settlementDebits();
    expect(debits).toHaveLength(1);
    expect(debits[0].amountMinor).toBe(300_00);
  });

  it("pays the decision in full on a row written before the base existed, as it did before", async () => {
    // No base on the row: this route behaves exactly as it did before the field
    // existed, which is to pay the decision and subtract nothing. The row cannot say
    // which of the two shapes it is, and a guess in either direction moves money on a
    // row nobody has measured, so the arm stays as it was. Every decision made on this
    // build writes the base, so no new row lands here.
    readAs({
      id: ORDER_ID,
      shopId: "shop-1",
      total: 1000,
      refundedMinor: 500_00,
      refundSettledMinor: 200_00,
      refundStatus: "manual_pending",
    });

    const result = await settle();

    expect(result).toEqual({ ok: true });
    expect(settlementDebits()[0].amountMinor).toBe(300_00);
  });

  it("refuses a row written before the base existed whose money moved after the decision", async () => {
    // No base, and the order's last settle is stamped after the case was decided: some
    // of the money moved afterwards and the row does not say how much. Paying the
    // decision would send that money twice; paying the marker-subtracted figure could
    // send the wrong amount the other way. The route refuses instead of guessing, and
    // the row stays where a person can still settle it at the provider.
    readAs({
      ...orderRow,
      refundSettledMinor: 200_00,
      refundSettledBaseMinor: null,
      refundSettledAt: new Date("2026-12-09T07:00:00.000Z"),
    });

    const result = await settle();

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("the route priced a row it cannot price");
    expect(result.code).toBe(409);
    expect(result.reason).toBe("settled_after_decision_unpriced");
    expect(result.message).toContain("300.00 EGP");
    // The sentence that replaced the false promise that reopening is the way out of
    // this. It is asserted here because this is the only case that reaches the
    // unpriced message, and without it a later edit can put "the way out is to reopen
    // the case" back with every other case still green - which is how the promise
    // survived the first time.
    expect(result.message).toContain(
      "Reopening will not clear this: a reopen is refused while anything has settled on the order",
    );
    // Row 1847: the sentence used to open by claiming the case was decided before this build
    // recorded the base figure. The arm is selected by an absent figure, which says nothing about
    // when the row was decided or which build wrote it, so that opening was a provenance claim the
    // screen cannot make. Asserted as words rather than as a reason code: the refusal answers the
    // same with the old sentence, which is why it survived.
    expect(result.message).toContain("This order does not record what has already been returned on this case");
    expect(result.message).not.toMatch(/decided before this build|before this build recorded|was decided before/);
    expect(settlementDebits()).toHaveLength(0);
    expect(db.__tx.order_cases.update).not.toHaveBeenCalled();
    expect(db.__tx.orders.updateMany).not.toHaveBeenCalled();
  });

  it("pays the whole decision on that same row when its last settle is stamped before the decision", async () => {
    // The same missing base, and the provable shape: every settle on the order is
    // stamped earlier than the decision, so nothing can have landed after it and the
    // whole decision is owed.
    readAs({
      ...orderRow,
      refundSettledMinor: 200_00,
      refundSettledBaseMinor: null,
      refundSettledAt: new Date("2026-12-09T05:00:00.000Z"),
    });

    const result = await settle();

    expect(result).toEqual({ ok: true });
    expect(settlementDebits()[0].amountMinor).toBe(300_00);
  });

  it("prices the payout from reads that carry both the marker and the base", async () => {
    await settle();
    const reads = pricedReads();
    expect(reads.length).toBeGreaterThan(0);
    // The columns, not only their effect: a guard against a column the projection
    // does not select reads undefined and passes, and the payout goes out unchanged.
    for (const select of reads) {
      expect(Object.keys(select)).toContain("refundSettledMinor");
      expect(Object.keys(select)).toContain("refundSettledBaseMinor");
    }
  });
});

describe("the payout in the order's own log", () => {
  it("appends the refund to the order's log in the shape the provider path writes", async () => {
    // Field for field with case-decision.ts:2434, because the fold sums whatever it finds: the same
    // kind, the amount that moved, `full` read off the marker this write leaves, the case id, and a
    // null refundKey because no provider refund carries this money. A different kind or a missing
    // amount would fold differently from a provider refund of the same money.
    readAs({ ...orderRow, refundedMinor: 300_00, refundSettledMinor: null, refundSettledBaseMinor: 0 });

    const result = await settle();

    expect(result).toEqual({ ok: true });
    const events = orderEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "refund_settled",
      orderId: ORDER_ID,
      // The settle's own identity, so a retry cannot append a second event and it cannot collide
      // with the decision's, which is keyed `case-decision:<case>[:<generation>]`.
      // The payment, not only the decision: a part payment and the remainder after it are two
      // movements, and one key for two movements drops the second from the order's log.
      idempotencyKey: `refund_settled:${ORDER_ID}:case-settled:case-1:0:vodafone-1`,
      data: { amountMinor: 300_00, caseId: "case-1", refundKey: null },
    });
    // 300 of a 1000 order is not the whole of it, and `full` is read off the marker rather than
    // assumed from the decision's figure.
    expect(events[0].data.full).toBe(false);
  });

  it("records what this payout moved, not the decision it settles, when a provider paid the rest", async () => {
    // The double-count direction: the provider settled 100.00 of a 300.00 decision after it was made,
    // so the hand pays the remaining 200.00. The event has to carry 200.00 - the money that left in
    // this write - or the fold would add the provider's 100.00 a second time.
    readAs({ ...orderRow, refundedMinor: 300_00, refundSettledMinor: 100_00, refundSettledBaseMinor: 0 });

    const result = await settle();

    expect(result).toEqual({ ok: true });
    expect(settlementDebits()[0].amountMinor).toBe(200_00);
    expect(orderEvents()[0].data.amountMinor).toBe(200_00);
    expect(orderEvents()[0].data.amountMinor).not.toBe(300_00);
  });
});

// The stamp the notice writes, told apart from every other write to the order: the settle's own
// claims go through the transaction, and this one goes through the outer client on purpose, because
// it describes a notice that has already left rather than a step of the settle.
const stampWrites = () =>
  db.orders.updateMany.mock.calls
    .map((call: any[]) => call[0])
    .filter((args: any) => args?.data && "handPayoutNotifiedAt" in args.data);

describe("the buyer hears that the hand payout was recorded", () => {
  it("tells the buyer the money arrived, in the words the order page prints for a hand payout", async () => {
    readAs(orderRow);

    const result = await settle();

    expect(result).toEqual({ ok: true });
    expect(db.notifications.create).toHaveBeenCalledTimes(1);
    const sent = db.notifications.create.mock.calls[0][0].data;
    expect(sent.receiverId).toBe("buyer-1");
    expect(sent.creatorId).toBe("buyer-1");
    expect(sent.redirect_link).toBe(`/order/${ORDER_ID}`);
    // The title and the sentence the buyer's own order page prints at this state, from the one
    // module that owns the words: the notice and the page cannot describe one payout differently.
    expect(sent.title).toBe("Your refund was handed back");
    expect(sent.message).toContain("paid this refund back to you");
    // The amount the payout recorded, not the decision's figure: 300.00 was decided, the provider
    // had already settled 200.00 of it, so 100.00 is what a person handed over.
    expect(sent.message).toContain("100.00");
    expect(sent.message).not.toContain("300.00");
    // And the second fact is stored: the order carries the stamp saying the buyer was told. Before
    // it, a payout recorded and a notice attempted left the same row, so a buyer who was never told
    // looked exactly like one who was.
    expect(stampWrites()).toHaveLength(1);
    expect(stampWrites()[0].where).toEqual({ id: ORDER_ID });
    expect(stampWrites()[0].data.handPayoutNotifiedAt).toBeInstanceOf(Date);
  });

  it("leaves the order unstamped when the notice could not be written", async () => {
    // The row this stamp is for. The notice is best effort, so the settle still succeeds and the
    // payout stands; what must not happen is a stamp saying the buyer was told when the write that
    // would have told them failed. The unstamped payout is the trace.
    readAs(orderRow);
    db.notifications.create.mockRejectedValueOnce(new Error("notifications are down"));

    const result = await settle();

    expect(result).toEqual({ ok: true });
    expect(db.notifications.create).toHaveBeenCalledTimes(1);
    expect(stampWrites()).toHaveLength(0);
  });

  it("says nothing to the buyer when the bank already took the money back", async () => {
    // The lost-chargeback close settles the case without paying anything: the buyer has the money
    // from the bank, so there is no payout to announce. The notice is behind the payout's own figure,
    // and this is the shape that proves it - a notice here would tell a buyer a person paid them.
    readAs({ ...orderRow, chargebackLostAt: new Date("2026-12-08T00:00:00.000Z"), chargebackLostMinor: 1000_00 });

    const result = await settle();

    expect(result).toEqual({ ok: true, closedWithoutPayout: "chargeback" });
    expect(db.notifications.create).not.toHaveBeenCalled();
    expect(stampWrites()).toHaveLength(0);
  });

  it("says nothing to the buyer when the close pays nobody", async () => {
    // The money that settled since the decision covers the whole decision, so this route refuses and
    // no payout is recorded. A notice here would tell a buyer money arrived when none did.
    readAs({ ...orderRow, refundSettledMinor: 300_00 });

    const result = await settle();

    expect(result.ok).toBe(false);
    expect(db.notifications.create).not.toHaveBeenCalled();
  });
});

it("appends one event for a settle that is attempted twice", async () => {
  // The route refuses the second call at the rearmed compare-and-set, and the append keys on the
  // settle's own id, so even a second call that got through would not add a row: the writer reads the
  // log for its key first. Both halves are here - two settles, one event.
  readAs({ ...orderRow, refundedMinor: 300_00, refundSettledMinor: null, refundSettledBaseMinor: 0 });
  await settle();
  expect(orderEvents()).toHaveLength(1);

  await settle().catch(() => undefined);

  expect(orderEvents()).toHaveLength(1);
  // And one notice, not two: a second "the money arrived" over one payout is the same lie in the
  // buyer's inbox that a second event would be in the order's log.
  expect(db.notifications.create).toHaveBeenCalledTimes(1);
});

it("makes the order's fold read the money as back, which is the sentence the buyer's page prints", async () => {
  // The reason the row exists: the buyer's order page folds the order's log for its money line, and a
  // settle that wrote only the case's timeline left that fold saying the refund was still pending - so
  // the page printed that it could not confirm the refund, over money that had moved. The row is the one
  // that produces the word: a 300.00 decision reserved on a 1000.00 order, so the fold words it
  // "partly_refunded" because 300.00 of 1000.00 is not the whole of it.
  readAs({ ...orderRow, refundedMinor: 300_00, refundSettledMinor: null, refundSettledBaseMinor: 0 });

  await settle();

  const appended = orderEvents()[0];
  const at = new Date(appended.at);
  const state = deriveOrderState([
    { seq: 1, kind: "order_placed", actorType: "buyer", actorId: "buyer-1", at, data: null },
    { seq: 2, kind: "payment_settled", actorType: "system", actorId: null, at, data: null },
    {
      seq: 3,
      kind: appended.kind,
      actorType: appended.actorType,
      actorId: appended.actorId ?? null,
      at,
      data: appended.data,
    },
  ]);

  // Before this row the fold saw no settled refund on the order at all and said the money was still
  // owed; now it reads the payout. It says "partly_refunded" rather than "refunded" because this
  // fixture's decision is 300.00 of a 1000.00 order - the fold words "refunded" off the event's own
  // `full` (order-state.ts:681), which is true when the marker reaches the order's total.
  expect(state?.moneyState).toBe("partly_refunded");
  expect(state?.moneyState).not.toBe("refund_pending");
});

it("reaches the word the buyer's page prints for a whole order refunded by hand", async () => {
  // The other half of the money line: a buyer who paid 1000.00 and had a 1000.00 decision settled by
  // hand must read "refunded", not "partly refunded". `full` on this event is what says so, and it is
  // read off the settled marker against the order's total (order-refund-record.ts:66 scales the total
  // to minor), so the fixture has to be a decision for the whole order.
  db.order_cases.findUnique.mockResolvedValue({ ...decidedCase, decisionAmountMinor: 1000_00 });
  // The decision reserved the whole order, which is what `refundedMinor` carries until the payout
  // lands, and nothing has settled against it yet.
  readAs({ ...orderRow, refundedMinor: 1000_00, refundSettledMinor: null, refundSettledBaseMinor: 0 });

  const result = await settle();

  expect(result).toEqual({ ok: true });
  expect(settlementDebits()[0].amountMinor).toBe(1000_00);
  const appended = orderEvents()[0];
  expect(appended.data.full).toBe(true);

  const at = new Date(appended.at);
  const state = deriveOrderState([
    { seq: 1, kind: "order_placed", actorType: "buyer", actorId: "buyer-1", at, data: null },
    { seq: 2, kind: "payment_settled", actorType: "system", actorId: null, at, data: null },
    {
      seq: 3,
      kind: appended.kind,
      actorType: appended.actorType,
      actorId: appended.actorId ?? null,
      at,
      data: appended.data,
    },
  ]);

  expect(state?.moneyState).toBe("refunded");
});

it("claims the row it just settled when it appends the event", async () => {
  // The writer's own claim is the `where` this append hands it, and it has to name the state this
  // settle wrote: with the id alone the claim cannot miss on a row this transaction just updated, so
  // the throw that answers a miss would be dead and the comment above it would be claiming protection
  // the code does not provide.
  readAs({ ...orderRow, refundedMinor: 300_00, refundSettledMinor: null, refundSettledBaseMinor: 0 });

  await settle();

  const claims = db.__tx.orders.updateMany.mock.calls.map(([args]: any[]) => args?.where);
  const appendClaim = claims[claims.length - 1];
  expect(appendClaim).toEqual({
    id: ORDER_ID,
    refundStatus: "refunded",
    refundedMinor: 300_00,
  });
});

it("refuses to commit the payout when the append's claim misses", async () => {
  // The rollback that keeps money from committing without its event: the settle's own clear matches the
  // row and the append's claim does not, which is the shape a row moved by something else leaves behind.
  // The throw is what rolls the ledger row and the case event back with the columns.
  readAs({ ...orderRow, refundedMinor: 300_00, refundSettledMinor: null, refundSettledBaseMinor: 0 });
  // Every other write on the row matches; only the append's own claim - the one that names the status
  // and the committed figure this settle set - comes back empty.
  db.__tx.orders.updateMany.mockImplementation(async (args: any) => {
    const where = args?.where ?? {};
    const isAppendClaim = where.refundStatus === "refunded" && "refundedMinor" in where;
    return { count: isAppendClaim ? 0 : 1 };
  });

  await expect(settle()).rejects.toThrow(/could not take its refund event/);
  // The ledger row is written before this throw, inside the transaction the throw aborts: the double
  // cannot roll it back, so what this case pins is the refusal itself. In the database the abort is the
  // transaction's own - the ledger row, the cleared columns and the case event go back with the error -
  // and the throw is the only thing standing between a payout and a log that does not carry it.
  expect(settlementDebits()).toHaveLength(1);
});

// Row 3562's last clause, through the settled arm of the settle door: a row already carrying more
// than the order total. The committed figure this write leaves is
// `max(reserved - settledSinceDecision, markerAfter)` (case-decision.ts:1461). On a row past the
// total the second term is the larger one, so nothing comes off and nothing is logged - the figure
// is not taken below money that moved, and there is no release to record. What the row carries
// afterwards is the assertion; the argument the caller passed says nothing about it.
describe("a hand payout on a row already past the order total", () => {
  it("settles at the marker the payout leaves, and logs the raise it took", async () => {
    // Past the total in both figures: 1,200.00 committed and 1,100.00 already moved on a 1,000.00
    // order. The subtraction `reserved - settledSinceDecision` gives 1,200.00 here, and the marker
    // this payout leaves is 1,400.00 - so the clamp at case-decision.ts:1461 is the term that
    // decides the row, and it decides it upwards.
    readAs({
      ...orderRow,
      refundedMinor: 1_200_00,
      refundSettledMinor: 1_100_00,
      refundSettledBaseMinor: 1_100_00,
    });

    const result = await settle();

    expect(result).toEqual({ ok: true });
    expect(settlementDebits()).toHaveLength(1);
    expect(settlementDebits()[0].amountMinor).toBe(300_00);
    const close = db.__tx.orders.updateMany.mock.calls
      .map(([args]: any[]) => args?.data)
      .find((data: any) => data?.refundStatus === "refunded");
    // The row carries the marker this write leaves, not the subtraction: 1,400.00.
    expect(close.refundedMinor).toBe(1_400_00);
    // And the log says the committed figure moved up by 200.00, because it did. A write that
    // lowered the figure instead would leave the fold and the column disagreeing about money
    // that has already moved.
    const movements = movementEvents();
    expect(movements).toHaveLength(1);
    expect(movements[0].kind).toBe("refund_committed");
    expect(movements[0].data.amountMinor).toBe(200_00);
  });
});
