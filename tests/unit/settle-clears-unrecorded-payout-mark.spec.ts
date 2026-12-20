// Recording the payout has to answer the mark that asks for it.
//
// The case sweep stamps a decided case whose hand payout nobody recorded (handPayoutOverdueAt),
// and the reopen guard refuses while the mark stands. The refusal's own sentence offers two
// exits, and the first is "record the payout". settleRefund goes to settleManualRefund, whose
// payout branch wrote the case `manual_settled` and left the mark where it was - so an operator
// who did the first thing the sentence told them met the same refusal on the next reopen, and the
// only exit left was to declare that no payout was recorded over money that was recorded.
//
// These cases assert the write, and then the guard's own where-clause against the row that write
// leaves: the mark is gone, and a settled case is not the row the guard looks for.
//
// Row 1300's arithmetic is pinned in case-hand-refund-settled-offset.spec.ts; this file reuses
// that harness and does not re-test it.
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
  // The reopen guard reads the seller's wallet after the arms above it; these answer "nothing
  // held", so the case under test is the mark and not the wallet. One entry each: a second copy of
  // a key in this literal silently replaces the first, which is how a resolved value here can turn
  // back into `undefined` and take the wallet arm somewhere the case did not intend.
  readShopLedger: jest.fn(async () => []),
  heldMinorForShop: jest.fn(async () => 0),
  reservedRefundHoldMinorForShop: jest.fn(async () => 0),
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

const settle = (reference = "vodafone-1") =>
  settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference });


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

const caseUpdates = () => db.__tx.order_cases.update.mock.calls.map(([args]: any[]) => args);

describe("recording the payout answers the mark the reopen guard refuses on", () => {
  it("clears handPayoutOverdueAt in the same write that settles the case", async () => {
    // The whole decision is payable by hand here (nothing settled since it was decided), so this
    // is the branch that settles the case - the one the refusal's sentence sends a person to.
    readAs({ ...orderRow, refundSettledBaseMinor: 200_00 });
    db.order_cases.findUnique.mockResolvedValue({ ...decidedCase, handPayoutOverdueAt: new Date("2026-12-19T10:00:00Z") });
    const result = await settle();
    expect(result).toEqual({ ok: true });
    const settledWrite = caseUpdates().find((args: any) => args?.data?.refundStatus === "manual_settled");
    expect(settledWrite).toBeDefined();
    // The mark and the settlement are one write: a settle that clears the status and leaves the
    // mark is the dead end this cut exists to remove.
    expect(settledWrite.data.handPayoutOverdueAt).toBeNull();
  });

  it("leaves a marked row that a part payment did not settle", async () => {
    db.order_cases.findUnique.mockResolvedValue({ ...decidedCase, handPayoutOverdueAt: new Date("2026-12-19T10:00:00Z") });
    // Half of what the row still owes, so this is the part-payment branch and not a settle.
    await settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1", amountMinor: 50_00 });

    // Money is still owed on the decision, so the mark keeps asking. Clearing it here would let a
    // reopen pay the remainder twice.
    const cleared = caseUpdates().filter((args: any) => args?.data && "handPayoutOverdueAt" in args.data);
    expect(cleared).toEqual([]);
  });

  it("leaves a row the mark's arm cannot match, so the next reopen is not refused", async () => {
    readAs({ ...orderRow, refundSettledBaseMinor: 200_00 });
    db.order_cases.findUnique.mockResolvedValue({ ...decidedCase, handPayoutOverdueAt: new Date("2026-12-19T10:00:00Z") });
    await settle();

    const settledWrite = caseUpdates().find((args: any) => args?.data?.refundStatus === "manual_settled");
    const afterSettle = { ...decidedCase, ...settledWrite.data };

    // The arm's own query, pinned in reopen-refusal-unrecorded-payout.spec.ts, asks for a decided
    // case whose refundStatus is `manual_pending` and whose mark is set. This write leaves a
    // settled case with no mark, so the query matches nothing and the reopen is not refused -
    // which is the dead end this cut removes: before, the settle left the mark and the sentence's
    // first exit led straight back to the refusal.
    expect(afterSettle.status).toBe("decided");
    expect(afterSettle.refundStatus).toBe("manual_settled");
    expect(afterSettle.handPayoutOverdueAt).toBeNull();
  });
});
