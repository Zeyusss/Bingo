import { guardSharedDouble } from "../helpers/shared-double-guard";
import { caseRefundCloseReasonOf } from "@packages/utils/case-refund-close-reason";
import { refundedCashTitle } from "../../packages/utils/refund-copy";
import { REFUND_OUTCOME_TITLES, refundOutcomeBody } from "../../apps/order-service/src/utils/refund-notifications";
import { orderPaymentSummary } from "../../apps/seller-ui/src/shared/utils/order-payment-summary";
// The decision path, tested for the things that would cost money if they broke:
// a decision is made once, a failed provider call does not mark a case decided,
// a bad amount never reaches a provider, and the ledger gets exactly one row per
// movement.

import { stripeWebhookOrderPaymentMethod } from "../helpers/stripe-order-payment-method";
import { walletBalanceOf } from "../../packages/utils/seller-ledger";

import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";
import { expectColumnWriteRidesAnAppend } from "../helpers/column-write-rides-an-append";
const { resetRawCommandDoubles } = require("../helpers/raw-command");


// A real ObjectId string: `getCase` refuses an order id the driver could not parse, and a
// fixture id that is not one would be testing the refusal instead of the case.
const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

// The append's handle is the PR's claim ("in this transaction"), and nothing else asserts it: a
// handle that was the plain client would still pass every case in this file, because the plain
// client's mock has no order_events model to write to. So the real writer stays real and a spy
// records the client it was handed.
// The chokepoint, doubled the way the order-events writer is: the real writer stays real and a spy
// records the claim each site hands it. A case that asserts the row alone cannot tell a routed write
// from a site that writes the row itself - the unrouted write leaves the same row for these inputs -
// so the call is the only witness that says which one happened.
jest.mock("../../apps/order-service/src/utils/refunded-minor-write", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/refunded-minor-write");
  return {
    ...actual,
    writeRefundedMinor: jest.fn((...args: any[]) => (actual.writeRefundedMinor as any)(...args)),
  };
});

jest.mock("../../apps/order-service/src/utils/order-events", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/order-events");
  return {
    ...actual,
    recordOrderEventIn: jest.fn((...args: any[]) => (actual.recordOrderEventIn as any)(...args)),
  };
});

// The structured logger, doubled so a case can say which arm wrote a line rather than only that a
// line was written. `createLogger` is called once at module load in `case-decision.ts`, so the
// instance is shared for the file: each case that asserts on it clears it first.
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn(), success: jest.fn() };
  return { __esModule: true, createLogger: () => logger, __logger: logger };
});

jest.mock("@packages/libs/prisma", () => {
  const { ledgerRefusalsDouble } = require("../helpers/ledger-refusals-double");
  // The order's log, as a real table behaves for this writer: a row is claimable once, so
  // findFirst answers only after a create has stored it. A double that answered a fixed
  // count would make every case green whatever the append did.
  const orderEventRows: any[] = [];
  const tx = {
    // Declared, not defaulted: the drift reads and writes are on the payment, and a double without
    // the member is a TypeError rather than a silent empty answer.
    payment_drifts: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []), upsert: jest.fn(async () => ({})), updateMany: jest.fn(async () => ({ count: 1 })) },
    // Row 693's release reads the order's remaining open cases inside the same
    // transaction. Zero here means this was the last one; the release then finds
    // no recorded fee on the doubles below and writes nothing, which keeps these
    // cases about the decision. The release itself is proved in
    // case-release-once.spec.ts and case-release-wiring.spec.ts.
    order_cases: { update: jest.fn(), updateMany: jest.fn(), count: jest.fn(async () => 0), aggregateRaw: jest.fn() },
    orders: { update: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
    case_events: { create: jest.fn() },
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
    order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(async (args: any) =>
        orderEventRows.some((row) => row?.idempotencyKey === args?.where?.idempotencyKey) ? { seq: 1 } : null,
      ),
      create: jest.fn(async (args: any) => {
        orderEventRows.push(args?.data ?? {});
        return args?.data ?? {};
      }),
    },
    // The seller-ledger writer now runs inside this transaction, so the fake has to
    // answer the reads it makes there. Empty rows is the honest answer for a fixture
    // that never earned: no credit means no reversal to write.
    // The closure path also reads whether a hand payout was already recorded, which is
    // the same table by a different read: findFirst answers "was this order already paid
    // by hand", findMany answers "what did this order earn".
    ledger_entries: {
      // The writer's insert is an upsert on the idempotency key: a row already under the key is
      // matched instead of inserted, so no duplicate-key error is left to abort the caller's
      // transaction. It delegates to this double's own create, so the assertions that read
      // create.mock.calls keep asserting the key and the fields the write was actually given.
      // It answers the QUERY it was handed, not just the payload: a call whose where does not name
      // the idempotency key is not the idempotent insert this double is here for, and it throws
      // rather than writing something plausible.
      upsert: jest.fn(async (args: any) => {
        if (typeof args?.where?.idempotencyKey !== "string" || !args.where.idempotencyKey) {
          throw new Error("ledger_entries.upsert was called without a where on idempotencyKey");
        }
        return prisma.__tx.ledger_entries.create({ data: args.create });
      }),
      create: jest.fn(),
      findMany: jest.fn(async () => []),
      findFirst: jest.fn(),
    },
    ledger_refusals: ledgerRefusalsDouble(),
    // The dispute record the ledger writer reads to plan a chargeback per dispute
    // (rows 1434, 1437). Empty is the honest answer for every case in this file: the
    // hand-settle cases are cash payouts with no chargeback on the order at all, and the
    // lost-chargeback cases pin the arm for rows written before this record existed -
    // their debit carries the per-order key order:<id>:chargeback, which is the key the
    // record-less arm still writes and the key those cases assert. A case that wants the
    // per-dispute arm supplies its own rows here; that arm is pinned in
    // chargeback-per-dispute.spec.ts.
    chargeback_disputes: { findMany: jest.fn(async () => []) },
    // The shop's money barrier: every transactional ledger write takes it, so a reversal
    // and a payout cannot commit from one snapshot.
    wallet_locks: { upsert: jest.fn(async () => ({ serial: 1 })) },
    // The seller's release delay: the one read the ledger writer makes that nothing else
    // in this transaction makes, which is what makes it the marker for "the writer ran
    // through the transaction" rather than through the plain client.
    shops: { findUnique: jest.fn(async () => null) },
  };
  const prisma: any = {
    // Declared, not defaulted: the drift reads and writes are on the payment, and a double without
    // the member is a TypeError rather than a silent empty answer.
    payment_drifts: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []), upsert: jest.fn(async () => ({})), updateMany: jest.fn(async () => ({ count: 1 })) },
    order_cases: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn(), aggregateRaw: jest.fn() },
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    // Row 804: a refunding decision names the order lines it gives back, so the
    // path reads the order's lines and the allocations earlier decisions made.
    // The decision reads lines through the both-types raw path now, so the double answers a
    // pipeline rather than a typed query: `orderItemRowsAggregateRaw` refuses a shape it does
    // not recognise and keeps the two id arms apart.
    order_items: { findMany: jest.fn(), aggregateRaw: jest.fn(async () => []) },
    case_events: { create: jest.fn(), findMany: jest.fn() },
    notifications: { create: jest.fn() },
    // The seller's copy of the decision is resolved through their shop.
    shops: { findUnique: jest.fn() },
    // Row 729: a decision that keeps the money completes the order, and
    // completion needs the buyer.
    users: { findUnique: jest.fn() },
    ledger_entries: {
      findFirst: jest.fn(),
      findMany: jest.fn(async () => []),
      // The case read's hand-payout answer is one aggregate over this table now (19 Dec row, the
      // figure beside the flag), so a double without it throws inside the route.
      aggregate: jest.fn(async () => ({ _sum: { amountMinor: 0 }, _count: { _all: 0 } })),
    },
    // Same read, on the plain client: the belt that runs after the commit writes through
    // this one, so it has to answer the chargeback planning read too. See the note on the
    // transactional fake above for why it is empty here.
    chargeback_disputes: { findMany: jest.fn(async () => []) },
    $transaction: jest.fn(async (fn: any) => fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle(tx))),
  };
  prisma.__tx = tx;
  prisma.__orderEventRows = orderEventRows;
  return { __esModule: true, default: prisma };
});

// Who the admin is has its own spec (admin-recipient.spec.ts). What matters here is
// that a notice was addressed to one at all, so the rule is pinned to a stable id.
jest.mock("@packages/libs/notify/admins", () => ({
  __esModule: true,
  adminRecipient: jest.fn(async () => ({ id: "admin-1" })),
  adminRecipientId: jest.fn(async () => "admin-1"),
}));

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  // `eval` answers 1 by default: the lease scripts and the marker write all ask "did it land", and a
  // bare jest.fn() answers undefined, which reads as "not ours" and silently skips the marker.
  // `get` answers absent by default: the claim reads the key only after a failed SET NX, and an
  // absent read is the "someone else holds it" answer these cases are about.
  default: { set: jest.fn(), del: jest.fn(), get: jest.fn(async () => null), eval: jest.fn(async () => 1) },
}));

jest.mock("../../apps/order-service/src/utils/payment-provider", () => {
  // The provider lookup is faked; the rule that decides which manual answers a person may pay by
  // hand is not, because it is the thing these cases are about.
  const actual = jest.requireActual("../../apps/order-service/src/utils/payment-provider");
  return { resolveProvider: jest.fn(), handPayableWithoutRead: actual.handPayableWithoutRead };
});

// The refund arm under test is the one that ships, so the case below drives the real
// processRefund instead of a return value invented in the test. Only the provider's own
// API is faked: the refunds list is the call the pre-send check makes, and a rate limit is
// the answer that used to come back as "pending".
const mockStripeRefundList = jest.fn();
const mockStripeRefundCreate = jest.fn();
jest.mock(
  "stripe",
  () =>
    class StripeMock {
      refunds = { create: mockStripeRefundCreate, list: mockStripeRefundList };
      paymentIntents = {
        retrieve: jest.fn(async () => ({
          transfer_data: { destination: "acct_1" },
          application_fee_amount: 0,
        })),
      };
    },
  { virtual: true },
);

// The completion a keep-the-money decision re-runs (row 729). Mocked because
// what it does is proved in its own specs; what is asserted here is that the
// decision asks for it, with the claim that makes the sale stand.
// The writer, wrapped so a case can see the client it was handed. It delegates to the real
// one, because the rest of this file depends on what the writer actually does with this
// fixture; only the call itself is observed. Same shape as guarded-write-counts and
// stripe-refund-event, and for the same reason: the in-transaction writer is the contract,
// and the quiet belt writes the same key afterwards, so nothing else distinguishes them.
// The writer, wrapped so a case can read the identity the decision hands it. It delegates to the
// real one, because what the writer does with an id is proved in refund-counted-by-identity.spec.ts
// over a real row; what this file needs is the argument, which nothing else can see.
jest.mock("../../apps/order-service/src/utils/order-refund-record", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/order-refund-record");
  return {
    ...actual,
    recordRefundedMinor: jest.fn((...args: any[]) => (actual.recordRefundedMinor as any)(...args)),
  };
});

jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/seller-ledger-write");
  return {
    ...actual,
    syncSellerLedgerInTransaction: jest.fn(actual.syncSellerLedgerInTransaction),
    syncSellerLedgerQuietly: jest.fn(actual.syncSellerLedgerQuietly),
  };
});

jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  __esModule: true,
  completeOrders: jest.fn(),
}));

// Row 836: the completion asks the order's provider whether the payment was taken before it
// writes Paid and pays the seller. This file is about the decision, not about that answer, so
// it is pinned to "captured" here; the question itself and the refusals it produces for a
// declined intent, an unreadable provider and a provider that is not Stripe are proved in
// case-completion-capture.spec.ts. A decision test that needs the refusal arm should mock it
// there rather than here.
jest.mock("../../apps/order-service/src/utils/payment-capture", () => ({
  captureStateAtProvider: jest.fn(async () => "captured"),
}));

const prisma = require("@packages/libs/prisma").default;
const redis = require("@packages/libs/redis").default;
const { resolveProvider } = require("../../apps/order-service/src/utils/payment-provider");
const { completeOrders } = require("../../apps/order-service/src/controllers/order/shared");
const {
  decideCase,
  moneySettledByStatus,
  refundCommittedByStatus,
  setFundsFrozen,
  settleManualRefund,
} = require("../../apps/order-service/src/utils/case-decision");
const { manualRefundNoticeClaimWhere } = require("../../apps/order-service/src/utils/case-order-filters");
const { orderMarkClearWhere } = require("../../apps/order-service/src/utils/case-order-filters");

// The claim is given back through the compare-and-delete, not an unconditional
// del, and it carries the token this caller took.
const expectClaimReleased = () => {
  const claimCall = [...redis.set.mock.calls].reverse().find(([key]: any[]) => key === "case-decision:case-1");
  expect(claimCall).toBeTruthy();
  expect(redis.eval).toHaveBeenCalledWith(expect.any(String), 1, "case-decision:case-1", claimCall![1]);
};

const openCase = {
  id: "case-1",
  orderId: ORDER_ID,
  userId: "buyer-1",
  status: "awaiting_seller",
  decidedAt: null,
  decisionAmountMinor: null,
  refundStatus: null,
  autoDecidedAt: null,
};
const order = { id: ORDER_ID, total: 80, paymentMethod: "Cash on Delivery", paymentIntentId: null };

// The exact guarded where the decision writes with: the row it read, still
// undecided, and the generation it read when the case had been reopened. Written
// out rather than objectContaining, because a loosened matcher cannot tell a pinned
// write from an unguarded one.
const decidedWriteWhere = (over: Record<string, any> = {}) => ({
  id: "case-1",
  status: "awaiting_seller",
  ...over,
  AND: [{ OR: [{ decidedAt: null }, { decidedAt: { isSet: false } }] }],
});

const provider = (impl: any) => resolveProvider.mockReturnValue({ ok: true, provider: { name: "cod", refund: impl } });

// The notice stamp is cleared by its own compare-and-set before the status write, so a
// test that wants the status write to miss has to answer that first write with a match.
const orderWriteCount = (statusCount: number) => async (args: any) =>
  args?.data && Object.keys(args.data).length === 1 && "refundNotifiedAt" in args.data
    ? { count: 1 }
    : { count: statusCount };

const { caseRowsAggregateRaw } = require("./helpers/order-case-rows-double");

beforeEach(() => {
  resetRawCommandDoubles();
  jest.clearAllMocks();
  // No other case on any order unless a case says otherwise.
  prisma.__tx.order_cases.aggregateRaw.mockImplementation(caseRowsAggregateRaw([]));
  // The Stripe-label case below installs the real resolver with mockImplementation, and
  // clearAllMocks clears calls, not implementations. This reset is a no-op today: the
  // provider(...) call at the end of this block installs the file's default with
  // mockReturnValue, which replaces whatever is in the slot, so every case starts from the
  // default whether or not this line exists. It is here to state the invariant - a case
  // starts from the default and from nothing else - so that if that install is ever made
  // conditional, the reset is already holding the slot.
  resolveProvider.mockReset();
  mockStripeRefundList.mockReset();
  mockStripeRefundCreate.mockReset();
  // The default transaction runs its callback against the shared double. The
  // rollback cases at the end of this file install their own, and this puts the
  // ordinary one back for every other case.
  prisma.$transaction.mockImplementation(async (fn: any) => fn(asTransactionHandle(prisma.__tx)));
  prisma.order_cases.findUnique.mockResolvedValue({ ...openCase });
  prisma.orders.findUnique.mockResolvedValue({ ...order });
  // The order's lines. One line worth the order's own total, so a decision has a
  // line to name and its cap is the order's remaining amount - which is what
  // these cases were written against before a refund had to name its lines.
  prisma.order_items.aggregateRaw.mockImplementation(
    require("./helpers/order-case-rows-double").orderItemRowsAggregateRaw({
      orderId: ORDER_ID,
      rows: [{ id: "line-1", productId: "product-1", quantity: 1, price: 80 }],
    }),
  );
  prisma.order_cases.findMany.mockResolvedValue([{ id: "case-1" }]);
  // The same case, on the raw path the cap now reads: its id is what the earlier-decision
  // read below is keyed on, so a double that answered nothing would let every case refund
  // as though it were the order's first decision.
  prisma.order_cases.aggregateRaw.mockImplementation(
    caseRowsAggregateRaw([{ id: "case-1", orderId: ORDER_ID }]),
  );
  prisma.case_events.findMany.mockResolvedValue([]);
  // the guarded increment reads the order inside the transaction
  prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: null });
  (prisma as any).__orderEventRows.length = 0;
  prisma.__tx.order_events.create.mockClear();
  prisma.__tx.orders.updateMany.mockResolvedValue({ count: 1 });
  // The post-commit hand-refund notices are claimed with one conditional write on the
  // plain client. No case in this file may start sending them by accident: the claim
  // is answered "already notified" unless a case says otherwise.
  prisma.orders.updateMany.mockResolvedValue({ count: 0 });
  // The case write is guarded: it lands only if the row is still the one read.
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 1 });
  prisma.ledger_entries.findFirst.mockResolvedValue(null);
  prisma.__tx.ledger_entries.findFirst.mockResolvedValue(null);
  redis.set.mockResolvedValue("OK");
  redis.del.mockResolvedValue(1);
  redis.eval.mockResolvedValue(1);
  provider(async () => ({ provider: "stripe", refunded: true, pending: false, message: "refunded" }));
});

// Every member of the shared double is put back the way this file's own beforeEach left it: a
// case that installs an answer and walks away leaves it installed for every case after it, and
// `jest.clearAllMocks()` does not touch implementations.
// The three members this file installs once and never re-installs: the log's reads answer from the
// factory and nothing puts them back, and `create` is only `mockClear`'d, which clears calls and
// not the implementation.
//
// `order_cases.aggregateRaw` is deliberately NOT on this list, and its absence is not an omission
// to fix: the file re-installs it in the same beforeEach that clears the calls, so it cannot leak
// and watching it would only red cases doing the right thing. It is the shape the other three
// should copy, not a member to add here.
guardSharedDouble("case-decision", prisma as any, [
  "__tx.order_events.findMany",
  "__tx.order_events.findUnique",
  "__tx.order_events.create",
]);

describe("a case is decided once", () => {
  it("refuses to settle a cash refund whose reservation is gone", async () => {
    // The decision held this amount on the order. If the hold is no longer there -
    // released on a reopen, or never recorded - paying it out would move money the
    // order has no record of, so settle refuses instead of trusting the case.
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "decided",
      decidedAt: new Date(),
      refundStatus: "manual_pending",
      decisionAmountMinor: 30_00,
      refundKey: "case-refund-case-1",
    });
    prisma.orders.findUnique.mockResolvedValue({ ...order, total: 800, refundedMinor: 0 });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 0 });

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "not_reserved" });
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("does not commit a second time on a row that already carries a cap and no status", async () => {
    // The row the unattributable cancel arm leaves behind: a cap on the column, no refund status, and
    // no movement in the committed figure - the arm appends nothing, because nothing moved. A decision
    // on that row has to see the obligation the column carries, or it commits the same money again:
    // the capacity check reads the cap through the same reading the surfaces use, so the decision is
    // refused before a provider is called and before the queue can record a second commitment for one
    // debt (the `case-not-sent-queued` append on the arm below).
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      total: 800,
      refundedMinor: 0,
      refundStatus: null,
      refundOwedMinor: 800_00,
      refundOwedSource: "cap",
      refundSettledBaseMinor: 0,
      refundSettledMinor: 0,
    });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, reason: "nothing_left" });
    // The sentence matters as much as the code, and it is asserted rather than assumed: nothing has
    // been refunded on this row, and telling an admin it "has already been refunded in full" is a
    // false statement about money on a money screen. What is true is that the row owes a figure
    // nobody has sent, and that a person has to read the provider first.
    expect((result as { message: string }).message).toContain("owes 800.00 EGP that nobody has sent yet");
    expect((result as { message: string }).message).not.toContain("already been refunded in full");
    expect(resolveProvider).not.toHaveBeenCalled();
    expect(prisma.__tx.order_events.create).not.toHaveBeenCalled();
  });

  it("answers a manual row whose cap sits outside the column with the capacity refusal, not the blocked guard", async () => {
    // The provider-unreadable-permanent shape: `manual`, the cap recorded, and `refundedMinor` where it
    // was. `manual` is in the subtraction for this row, and that entry is what decides which refusal a
    // person reads. The capacity check runs before the refund-state guard, so the decision is refused
    // for having nothing left, in the sentence that names the money nobody has sent.
    //
    // Take `manual` out of the list and nothing about the money changes - the guard below refuses a
    // refunding decision on `manual` anyway, and the capacity clamps to zero on the hand-off shape by
    // itself. What changes is the sentence: the person is told "A person is already settling a refund
    // on this order" instead of the figure the row owes. That swap is what this case holds, so the
    // entry cannot be dropped as redundant and the comment beside it is not the only thing keeping it.
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      total: 800,
      refundedMinor: 0,
      refundStatus: "manual",
      refundOwedMinor: 800_00,
      refundOwedSource: "cap",
      refundSettledBaseMinor: 0,
      refundSettledMinor: 0,
    });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, code: 400, reason: "nothing_left" });
    expect((result as { message: string }).message).toContain("owes 800.00 EGP that nobody has sent yet");
    expect((result as { message: string }).message).not.toContain("A person is already settling a refund");
    expect(resolveProvider).not.toHaveBeenCalled();
    expect(prisma.__tx.order_events.create).not.toHaveBeenCalled();
  });

  it("does not subtract a cap the sweep's hand-off already put inside the committed column", async () => {
    // The row `settle-pending-refund.ts:975-1010` writes: `manual`, `refundedMinor` raised to the
    // committed figure, and the cap recorded beside it. The cap is inside the column there, so a
    // decision on that row is refused for having nothing left by the column alone - not by the cap
    // counted a second time. This case is the one that stops `manual` being added to the subtraction
    // as if every manual row were the provider-unreadable-permanent shape; the two are the same
    // status, the same source and different arithmetic.
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      total: 800,
      refundedMinor: 800_00,
      refundStatus: "manual",
      refundOwedMinor: 800_00,
      refundOwedSource: "cap",
      refundSettledBaseMinor: 0,
      refundSettledMinor: 0,
    });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    // The outcome, not a capacity figure: on this row the subtraction and the committed column both
    // reach zero, and the case is here to hold that a person's parked hand-off is never given a
    // second decision on top of it. A future writer of `manual` with a cap covering only part of what
    // is owed would still refuse here, which is the direction this row must keep.
    expect(result).toMatchObject({ ok: false, reason: "nothing_left" });
    expect(resolveProvider).not.toHaveBeenCalled();
    expect(prisma.__tx.order_events.create).not.toHaveBeenCalled();
  });

  it("does not subtract a cap the committed column already carries", async () => {
    // The other side of the subtraction, and the reason it is not applied whatever the status: a
    // decision that parked a hand refund wrote `manual_pending` AND incremented `refundedMinor` by
    // the same amount, so the cap on that row is already inside the committed figure. Counting it
    // again would price the order at nothing and refuse a decision that is owed money.
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      total: 800,
      refundedMinor: 400_00,
      refundStatus: "manual_pending",
      refundOwedMinor: 400_00,
      refundOwedSource: "person",
      refundSettledBaseMinor: 0,
      refundSettledMinor: 0,
    });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    // Not refused for having nothing left: the remaining 400 EGP is still this decision's to refund.
    expect((result as { reason?: string }).reason).not.toBe("nothing_left");
  });

  it("names the figure the promise leaves, not the whole order, when a partial refund is too large", async () => {
    // The sentence a person acts on. The row owes 600 EGP nobody has sent, so what a decision may
    // still refund is the 200 left of the order - and the refusal has to say 200, not 800, or it
    // invites a decision for money the row has already promised.
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      total: 800,
      refundedMinor: 0,
      refundStatus: null,
      refundOwedMinor: 600_00,
      refundOwedSource: "cap",
      refundSettledBaseMinor: 0,
      refundSettledMinor: 0,
    });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "partial_refund", amountMinor: 900_00 });

    expect(result).toMatchObject({ ok: false, reason: "amount_above_total" });
    expect((result as { message: string }).message).toContain("has 200.00 EGP left to refund");
  });

  it("answers an already-decided case with its own decision and calls no provider", async () => {
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      decidedAt: new Date(),
      decisionAmountMinor: 80_00,
      refundStatus: "manual_pending",
    });
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(result).toEqual({ ok: true, alreadyDecided: true, amountMinor: 80_00, refundStatus: "manual_pending" });
    expect(resolveProvider).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it("refuses when another caller holds the claim", async () => {
    redis.set.mockResolvedValue(null);
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(result).toMatchObject({ ok: false, code: 409, reason: "decision_in_progress" });
    expect(resolveProvider).not.toHaveBeenCalled();
  });

  it("claims the case before it does any work, with a token the release can be conditioned on", async () => {
    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(redis.set).toHaveBeenCalledWith("case-decision:case-1", expect.any(String), "PX", 60_000, "NX");
    // Not a shared constant: two callers writing the same value could not tell
    // whose claim the release is clearing.
    expect(redis.set.mock.calls[0][1]).not.toBe("processing");
  });
});

describe("a bad amount never reaches a provider", () => {
  it.each([
    ["a partial refund above the total", { outcome: "partial_refund", amountMinor: 8_001 }, "amount_above_total"],
    ["a partial refund of zero", { outcome: "partial_refund", amountMinor: 0 }, "amount_not_positive"],
    ["an outcome nobody defined", { outcome: "keep_it", amountMinor: 100 }, "unknown_outcome"],
  ])("refuses %s", async (_name, decision, reason) => {
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", ...(decision as any) });
    expect(result).toMatchObject({ ok: false, code: 400, reason });
    expect(resolveProvider).not.toHaveBeenCalled();
    // The claim is given back, so the case is not left locked out.
    expectClaimReleased();
    expect(onlyNoticeStampClaims()).toBe(true);
  });
});

describe("a provider that answers that nothing moved is a failure, not a decision", () => {
  it("treats a returned failure as a failure, the way it treats a thrown one", async () => {
    provider(async () => ({
      provider: "stripe",
      answer: "refused",
      refusal: "failed",
      refunded: false,
      pending: false,
      message: "No paymentIntentId on record - process refund manually in Stripe dashboard.",
    }));
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(result).toMatchObject({ ok: false, code: 502, reason: "refund_failed" });
    expect(onlyNoticeStampClaims()).toBe(true);
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
    expectClaimReleased();
  });

  it("refuses a case whose order has no payment method at all", async () => {
    resolveProvider.mockReturnValue({
      ok: false,
      reason: "unknown_method",
      message: "This order has no payment method recorded, so no provider can refund it.",
    });
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(result).toMatchObject({ ok: false, code: 400, reason: "unknown_method" });
    expect(onlyNoticeStampClaims()).toBe(true);
  });
});

it("decides a refund on the card label Stripe checkout stored and sends it to Stripe", async () => {
  const actualProvider = jest.requireActual("../../apps/order-service/src/utils/payment-provider");
  resolveProvider.mockImplementation(actualProvider.resolveProvider);
  prisma.orders.findUnique.mockResolvedValue({
    ...order,
    status: "Paid",
    paymentMethod: stripeWebhookOrderPaymentMethod(),
    paymentIntentId: "pi_checkout_fixture",
  });
  mockStripeRefundList.mockResolvedValueOnce({ data: [] });
  mockStripeRefundCreate.mockResolvedValueOnce({ id: "re_checkout_fixture", status: "succeeded" });

  const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

  expect(result).toMatchObject({ ok: true, amountMinor: 80_00, refundStatus: "refunded" });
  expect(mockStripeRefundCreate).toHaveBeenCalledTimes(1);
  expect(mockStripeRefundCreate).toHaveBeenCalledWith(
    expect.objectContaining({ payment_intent: "pi_checkout_fixture", amount: 80_00 }),
    { idempotencyKey: "case-refund-case-1" },
  );
  expect(prisma.__tx.order_cases.updateMany).toHaveBeenCalledWith({
    where: expect.objectContaining({ id: "case-1" }),
    data: expect.objectContaining({ refundStatus: "refunded" }),
  });
});

it("clears the hand-payout clock when it decides the case again", async () => {
  // A decision starts a new round of the case's life, so the overdue stamp from the round that
  // ended must not survive into it. Left set, the refund queue prints "decided over a day ago and
  // no payout has been recorded" about a decision made minutes earlier, and the sweep can never
  // correct it - its page excludes a stamped row, so the new decision would lose its whole day of
  // grace.
  //
  // Driven, not pinned: this runs the real decision over a row that carries the stamp and asserts
  // what the write leaves. A source pin that read `case-decision.ts` for the line would pass with
  // the write no longer happening.
  // The row is the one the decision read, and the guarded write lands on it, so the
  // assertions below are about the row that comes back rather than about the shape of a
  // mock's argument.
  const storedRow: any = { ...openCase, handPayoutOverdueAt: new Date("2026-12-18T09:00:00.000Z") };
  prisma.order_cases.findUnique.mockResolvedValue(storedRow);
  prisma.__tx.order_cases.updateMany.mockImplementation(async ({ data }: any) => {
    if (data && "decidedAt" in data) Object.assign(storedRow, data);
    return { count: 1 };
  });

  const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

  expect(result).toMatchObject({ ok: true });
  const decisionWrite = prisma.__tx.order_cases.updateMany.mock.calls
    .map(([args]: any[]) => args)
    .find((args: any) => args?.data && "decidedAt" in args.data);
  expect(decisionWrite).toBeDefined();
  expect(storedRow.decidedAt).toBeInstanceOf(Date);
  // The row that comes back carries no stamp from the round that just ended.
  expect(storedRow.handPayoutOverdueAt).toBeNull();
});

describe("a provider that could not be read leaves the decision unpayable by hand", () => {
  it("records the refund as owed, not as money that is on its way", async () => {
    // The real processRefund, so this pins what the shipped arm does to a decision rather
    // than what a stub returns. A rate limit on the pre-send check is the answer that means
    // nobody read the provider; if it came back as "pending", REFUND_STATUSES_THAT_MOVED_MONEY
    // would record the buyer's refund as sent and commit the decision with nothing sent.
    const { processRefund } = require("../../apps/order-service/src/utils/processRefund");
    // A card order: a cash one answers "no payment to refund" before the provider is ever
    // asked, so the arm under test would never run.
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_case_unreadable",
    });
    provider((args: any) =>
      processRefund(args.order, { amountMinor: args.amountMinor, idempotencyKey: args.idempotencyKey }),
    );
    mockStripeRefundList.mockRejectedValue(
      Object.assign(new Error("rate limited"), { type: "StripeRateLimitError" }),
    );

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    // "unverified", not "manual_pending": nobody read the provider, and the settle route's
    // hand payout is exactly what must not happen on a row in that state. It refuses an
    // unverified case with its own sentence, so the state is the guard rather than a note.
    expect(result).toMatchObject({ ok: true, refundStatus: "unverified" });
    expect(refundCommittedByStatus("unverified")).toBe(false);
    expect(moneySettledByStatus("unverified")).toBe(false);
    expect(prisma.__tx.order_cases.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "case-1" }),
      data: expect.objectContaining({
        refundStatus: "unverified",
        refundError: expect.stringContaining("could not be read"),
      }),
    });
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("leaves the settled marker where it was when the provider accepted the refund but has not paid it out", async () => {
    // The provider's own "pending": it has taken the refund and has not sent the money. The order
    // is owed it, so the committed figure rises and the ledger row is written - but the settled
    // marker is the figure every hand payout is priced against, and counting unconfirmed money
    // there prices a payout as covered for money the buyer never received. The replay reads that
    // marker against the log, and no lane appends a `refund_settled` event on this arm, so the two
    // agree now instead of the log being reported as silent for every pending decision.
    const actualProvider = jest.requireActual("../../apps/order-service/src/utils/payment-provider");
    resolveProvider.mockImplementation(actualProvider.resolveProvider);
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      status: "Paid",
      paymentMethod: stripeWebhookOrderPaymentMethod(),
      paymentIntentId: "pi_case_pending",
    });
    mockStripeRefundList.mockResolvedValueOnce({ data: [] });
    mockStripeRefundCreate.mockResolvedValueOnce({ id: "re_pending_fixture", status: "pending" });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: true, refundStatus: "pending" });
    const orderWrites = prisma.__tx.orders.updateMany.mock.calls.map(([args]: any[]) => args);
    const raised = orderWrites.find((args: any) => args?.data && "refundedMinor" in args.data);
    // The committed figure moves: the order is owed this money, and the cap reads it.
    expect(raised).toBeDefined();
    // The marker does not. This is the assertion that fails on the old behaviour, where the marker
    // rode the same flag the cap does.
    expect(raised.data.refundSettledMinor).toBeUndefined();
    // And the ledger row is still written: the refund exists and the platform owes it, which is
    // the question the ledger asks - unchanged by this cut.
    expect(prisma.__tx.ledger_entries.create).toHaveBeenCalled();
  });

  it("leaves the settled marker where it was when a pending decision loses the case row and the retry records it", async () => {
    // The same refund, one arm over. When the decision loses the case row to a decision or a reopen
    // that landed first, the transaction throws CASE_MOVED and a fresh one records the money this
    // decision's own provider call moved. That retry passed `moneyMoved: true` and no `moneySettled`,
    // and `recordRefundedMinor` falls back to the moved flag when the settled flag is absent - so the
    // marker rose here for exactly the refund the main path had just stopped counting. A default that
    // reads correctly on every path that passes the flag explicitly and wrongly on the one that
    // forgets is the whole of this defect.
    const actualProvider = jest.requireActual("../../apps/order-service/src/utils/payment-provider");
    resolveProvider.mockImplementation(actualProvider.resolveProvider);
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      status: "Paid",
      paymentMethod: stripeWebhookOrderPaymentMethod(),
      paymentIntentId: "pi_case_pending",
    });
    mockStripeRefundList.mockResolvedValueOnce({ data: [] });
    mockStripeRefundCreate.mockResolvedValueOnce({ id: "re_pending_retry", status: "pending" });
    // The case row is the winner's: the claim inside the transaction matches nothing, which is the
    // CASE_MOVED the retry exists for. Once, so the cases after this one get the harness default back.
    prisma.__tx.order_cases.updateMany.mockResolvedValueOnce({ count: 0 });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    // This decision lost the case row, and its sentence says so. What the case is about is the money
    // it recorded on the way out.
    expect(result).toMatchObject({ ok: false, reason: "decided_elsewhere" });
    const orderWrites = prisma.__tx.orders.updateMany.mock.calls.map(([args]: any[]) => args);
    const raised = orderWrites.filter((args: any) => args?.data && "refundedMinor" in args.data);
    // Two writes: the arm inside the transaction that lost the case row, and the retry's in a fresh
    // one. The first rolls back with its transaction and the second is the one that counts, and the
    // assertion is on both because the defect was the retry disagreeing with the arm it retried.
    expect(raised.length).toBeGreaterThanOrEqual(2);
    for (const write of raised) {
      expect(write.data.refundSettledMinor).toBeUndefined();
    }
    // And the retry still writes the ledger row: the refund exists and the platform owes it.
    expect(prisma.__tx.ledger_entries.create).toHaveBeenCalled();
  });

  it("says so when the recovery itself takes the order past its total", async () => {
    // The recovery exists for when something has already gone wrong, and it was the one arm that did
    // not check what the main path checks: `recorded.overTotal` at :2971 warns and writes a case
    // event, and the recovery read `recorded.ok` alone. So an overshoot on the path that exists for
    // bad days was silent.
    //
    // The fixture is the race, not a forced row: the pre-check reads an empty column, and by the
    // time the recovery reads it another writer has taken it to the total - so the recovery's own
    // record is what overshoots.
    const actualProvider = jest.requireActual("../../apps/order-service/src/utils/payment-provider");
    resolveProvider.mockImplementation(actualProvider.resolveProvider);
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      status: "Paid",
      paymentMethod: stripeWebhookOrderPaymentMethod(),
      paymentIntentId: "pi_case_over",
      refundedMinor: 0,
      refundOwedMinor: null,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 8000 });
    mockStripeRefundList.mockResolvedValueOnce({ data: [] });
    mockStripeRefundCreate.mockResolvedValueOnce({ id: "re_over", status: "pending" });
    prisma.__tx.order_cases.updateMany.mockResolvedValueOnce({ count: 0 });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, reason: "decided_elsewhere" });
    // The main path's event is written inside the transaction that then rolled back; the recovery's
    // is the one this case is about, and its note is what tells them apart.
    const overTotal = prisma.__tx.case_events.create.mock.calls
      .map(([args]: any[]) => args?.data)
      .filter((data: any) => data?.kind === "refund_over_total");
    expect(overTotal.some((data: any) => String(data.note).includes("recovery took order"))).toBe(true);
    // And it names the magnitude, not the column: the recovery's own record is what overshoots, so
    // the note has to say by how much rather than print a column figure that now stops at the total.
    const recoveryNote = String(
      overTotal.find((data: any) => String(data.note).includes("recovery took order"))?.note ?? "",
    );
    expect(recoveryNote).toContain("called for");
    expect(recoveryNote).toContain("went back past the order's value");
  });

  it("tells the buyer nothing was confirmed, not that the refund is on its way", async () => {
    // The half the row, the route and the panel did not cover. On this arm the buyer was told the
    // refund "is being refunded" and would show in their bank in 5 to 10 business days, while
    // nothing had been sent and nobody had read the provider - which stops the one person who
    // would chase it from chasing it.
    const { processRefund } = require("../../apps/order-service/src/utils/processRefund");
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_case_unreadable",
    });
    provider((args: any) =>
      processRefund(args.order, { amountMinor: args.amountMinor, idempotencyKey: args.idempotencyKey }),
    );
    mockStripeRefundList.mockRejectedValue(
      Object.assign(new Error("rate limited"), { type: "StripeRateLimitError" }),
    );

    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    // The whole sentence: a fragment would let the composition defect this case exists for back in.
    expect(prisma.notifications.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        title: "We could not confirm your refund",
        message:
          "A refund of 80.00 EGP was agreed for this order. We could not confirm the last refund attempt, and nothing counts as refunded until the provider confirms it.",
      }),
    });
    const told = prisma.notifications.create.mock.calls
      .map(([args]: any[]) => String(args?.data?.message ?? ""))
      .join(" ");
    expect(told).not.toMatch(/being refunded/i);
    expect(told).not.toMatch(/business days/i);
  });

  it("records a refused read as unverified too, because a refund may already exist", async () => {
    // The other manual answer nobody read: the pre-send check was answered with a permanent
    // failure rather than an outage, so a refund may already be there and paying by hand could
    // pay the buyer twice. The reason is carried from the provider wrapper for this arm.
    provider(async () => ({
      provider: "stripe",
      answer: "manual",
      refunded: false,
      pending: false,
      manual: true,
      manualReason: "provider-unreadable-permanent",
      message: "The payment provider refused the refund-state check.",
    }));

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: true, refundStatus: "unverified" });
    expect(prisma.__tx.order_cases.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "case-1" }),
      data: expect.objectContaining({ refundStatus: "unverified" }),
    });
  });

  it("records a manual answer with no reason as unverified, not as a hand payout", async () => {
    // The boundary this cut moved. A `manual` result that says nothing about why used to be read as
    // the cash case, because the cash provider was the one that carried no reason; a card provider
    // that forgot one was therefore paid by hand. The absence is now refused, so this lands on
    // `unverified` - the state whose settle route says nothing may be paid until the provider has
    // been read - and a provider that forgets fails closed rather than open.
    provider(async () => ({
      provider: "stripe",
      answer: "manual",
      refunded: false,
      pending: false,
      manual: true,
      message: "The provider asked for this refund to be settled by hand.",
    }));

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: true, refundStatus: "unverified" });
    expect(prisma.__tx.order_cases.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "case-1" }),
      data: expect.objectContaining({ refundStatus: "unverified" }),
    });
  });

  it("still offers the hand payout when the provider answered and refused the refund", async () => {
    // The other side of the rule: the provider was asked and said no, so no money moved and the
    // refund has to go another way. Blocking this arm would leave an order nobody can pay.
    provider(async () => ({
      provider: "stripe",
      answer: "manual",
      refunded: false,
      pending: false,
      manual: true,
      manualReason: "provider-refused-send",
      message: "The provider refused this refund.",
    }));

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: true, refundStatus: "manual_pending" });
    expect(prisma.__tx.order_cases.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "case-1" }),
      data: expect.objectContaining({ refundStatus: "manual_pending" }),
    });
  });
});

describe("the buyer's words for every arm the case door can produce", () => {
  // The class the unverified copy defect belongs to: every case above pins the row, the route or the
  // panel, and none read what the buyer is told. The arms are derived from the map rather than
  // listed, so a sixth arm arrives covered - listing them is how this one went unnoticed, because
  // the list and the map were written by the same person on the same day.
  const { buyerRefundCopy } = require("../../apps/order-service/src/utils/buyer-refund-copy");
  // The arms allowed to claim the money moved or is moving. Exempting an arm is this line, with a
  // reason: `refunded` paid the buyer, and `pending` is a refund a provider accepted and something
  // is watching.
  const MAY_CLAIM_MONEY = ["refunded", "pending"];
  const quietArms = Object.keys(buyerRefundCopy).filter((state) => !MAY_CLAIM_MONEY.includes(state));

  it("derives its arms from the map, so a new one cannot arrive uncovered", () => {
    expect(quietArms.length).toBeGreaterThan(0);
    // The allow-list itself is pinned: adding a name here to quiet an arm is then a two-place edit
    // that shows in the diff, rather than a one-word change in a setup line nothing costs.
    expect(MAY_CLAIM_MONEY).toEqual(["refunded", "pending"]);
    // And no allow-list name without an arm behind it.
    expect([...Object.keys(buyerRefundCopy)].sort()).toEqual([...MAY_CLAIM_MONEY, ...quietArms].sort());
  });

  const options = {
    lead: "A refund of 80.00 EGP was agreed for this order",
    followUp: "none" as const,
    scope: "agreed" as const,
    method: "card" as const,
    moneyBack: false,
  };

  it.each(quietArms)("does not tell the buyer money moved on the %s arm", (state) => {
    const copy = buyerRefundCopy[state](options);
    const told = `${copy.title}. ${copy.message}`;
    expect(told).not.toMatch(/being refunded/i);
    expect(told).not.toMatch(/was refunded/i);
    expect(told).not.toMatch(/business days/i);
    expect(told).not.toMatch(/has been refunded/i);
  });

  it("still tells the buyer the money moved on the refunded arm", () => {
    // The claim, not a word: this arm says the money went back and the agreed amount is complete.
    const copy = buyerRefundCopy.refunded({ ...options, moneyBack: true });
    expect(`${copy.title}. ${copy.message}`).toMatch(/gone back/i);
    expect(`${copy.title}. ${copy.message}`).toMatch(/complete/i);
  });
});

describe("cash writes no ledger row until an admin settles it", () => {
  it("decides the case as manual_pending and leaves the ledger alone", async () => {
    provider(async () => ({ provider: "cod", refunded: false, pending: false, manual: true, manualReason: "no-provider", message: "by hand" }));
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(result).toMatchObject({ ok: true, refundStatus: "manual_pending" });
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
    expect(prisma.__tx.order_cases.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "case-1" }),
      data: expect.objectContaining({ refundStatus: "manual_pending" }),
    });
    // The order carries the reason the queue row exists for, written with the
    // status in the same transaction.
    expect(prisma.__tx.orders.updateMany).toHaveBeenCalledWith({
      where: orderMarkClearWhere(ORDER_ID, "case-1"),
      data: expect.objectContaining({
        refundStatus: "manual_pending",
        refundNote: expect.stringContaining("has not been finished"),
      }),
    });
  });

  // The status is a gate, not a label. A decided order that still owes a refund
  // has to keep reading pending_payment, because that is the status the money
  // path and the sweep key on: a decision that moved it would take the order out
  // from under its own obligation, and the completion path would then answer 200
  // for an order the case is still holding money against. Nothing here is broken
  // today; this is the tripwire for the edit that would be.
  it("leaves a decided order reading pending_payment while it still owes a refund", async () => {
    provider(async () => ({ provider: "cod", refunded: false, pending: false, manual: true, manualReason: "no-provider", message: "by hand" }));
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    const orderRow: Record<string, any> = { id: ORDER_ID, status: "pending_payment", refundOwedMinor: null, refundSettledBaseMinor: null };
    // The decision's own order write, chosen by the obligation it carries rather than
    // by position: the release attempt that runs in this same transaction writes the
    // order too, so the last updateMany is not always the decision's.
    const write = prisma.__tx.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .filter((args: any) => args?.data && Object.prototype.hasOwnProperty.call(args.data, "refundOwedMinor"))
      .at(-1)!;
    // No status in the decision's write at all: the order keeps the one it has.
    expect(write.data).not.toHaveProperty("status");
    Object.assign(orderRow, write.data);
    expect(orderRow.status).toBe("pending_payment");
    // And the obligation it does write is the amount the decision says is owed.
    expect(orderRow.refundOwedMinor).toBe(result.amountMinor);
    expect(orderRow.refundStatus).toBe("manual_pending");
  });

  it("stamps the order when the hand refund starts, so it can age in the queue", async () => {
    provider(async () => ({ provider: "cod", refunded: false, pending: false, manual: true, manualReason: "no-provider", message: "by hand" }));
    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    // The refunds queue orders by refundLastAttemptAt ascending, and a missing
    // field sorts before every date, so a hand refund with no stamp sits on page
    // one for as long as it is open and pushes the rows a person can settle
    // behind it. The transition is the attempt: it is when a person has to start
    // paying, and the field means "when the last try was", so it ages against the
    // provider retries it shares the queue with.
    const orderWrite = prisma.__tx.orders.updateMany.mock.calls
      .map(([arg]: any[]) => arg)
      .find((arg: any) => arg?.data?.refundStatus === "manual_pending");
    expect(orderWrite).toBeTruthy();
    expect(orderWrite.data.refundLastAttemptAt).toBeInstanceOf(Date);
  });

  it("records the settled marker as the base the hand refund is priced from", async () => {
    // Row 1300. The marker is the order's whole history and the obligation this
    // decision writes is incremental, so what settles against it is the marker less
    // the figure recorded here. Taken from the row the decision was computed from, not
    // from a second read inside the transaction: a settle landing inside the decision's
    // own provider call is most likely its own refund, and counting it as money that
    // moved before the decision would pay it twice.
    // 25.00 already back on the order, and the marker says the same, so the decision
    // has 55.00 of room and asks for 50.00 of it.
    prisma.orders.findUnique.mockResolvedValue({ ...order, refundedMinor: 25_00, refundSettledMinor: 25_00 });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 25_00, refundSettledMinor: 90_00 });
    provider(async () => ({ provider: "cod", refunded: false, pending: false, manual: true, manualReason: "no-provider", message: "by hand" }));

    const result = await decideCase({
      caseId: "case-1",
      actorId: "admin-1",
      outcome: "partial_refund",
      amountMinor: 50_00,
      lineIds: ["line-1"],
    } as any);
    expect(result).toMatchObject({ ok: true, refundStatus: "manual_pending", amountMinor: 50_00 });

    const orderWrite = prisma.__tx.orders.updateMany.mock.calls
      .map(([arg]: any[]) => arg)
      .find((arg: any) => arg?.data?.refundStatus === "manual_pending");
    expect(orderWrite).toBeTruthy();
    expect(orderWrite.data.refundOwedMinor).toBe(50_00);
    // The base is the marker as the decision's own row had it (25.00), not the amount
    // this decision owes, and not the in-transaction figure (90.00, a settle that landed
    // inside the provider call).
    expect(orderWrite.data.refundSettledBaseMinor).toBe(25_00);
  });

  it("leaves the attempt stamp alone when the provider sent the refund", async () => {
    provider(async () => ({ provider: "stripe", refunded: true, pending: false, message: "refunded" }));
    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    // A provider refund is not a hand payout: nothing has to be aged against a
    // person's queue, and stamping it here would make the field mean two things.
    const orderWrite = prisma.__tx.orders.updateMany.mock.calls
      .map(([arg]: any[]) => arg)
      .find((arg: any) => arg?.data?.refundStatus === "refunded");
    expect(orderWrite).toBeTruthy();
    expect(orderWrite.data.refundLastAttemptAt).toBeUndefined();
  });

  it("tells the buyer the refund is still owed and with the team, not that it is done", async () => {
    provider(async () => ({ provider: "cod", refunded: false, pending: false, manual: true, manualReason: "no-provider", message: "by hand" }));
    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    // The full sentence, not a fragment: a composition defect is exactly what a
    // stringContaining here would let through.
    expect(prisma.notifications.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        title: "We still owe you this refund",
        // Cash on delivery: the refund is handed over, so the message must not
        // tell this buyer to watch a card statement. The closing clause now says the buyer will be
        // told when it is paid, because that notice exists: settleManualRefund sends it in the call
        // that records the payout (case-hand-refund-settled-offset.spec.ts holds that half). The
        // hand-over deadline the sentence used to carry is still absent - nothing measures it.
        message:
          "A refund of 80.00 EGP was agreed for this order. You will still be refunded; our team has been told and will review it. We will arrange the refund with you, and we will tell you when it has been paid.",
      }),
    });
  });

  it("refuses a hand settlement that carries no reference, and writes nothing (row 1442)", async () => {
    // The ledger row's reference and the case's refundReference are the only two things
    // tying this payout to the transfer that carried it. Without one the row is a
    // promise with a figure on it, and the closes below that pay nobody must not be
    // caught by the same rule - which is why it sits in this branch, not at the top.
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      decidedAt: new Date(),
      decisionAmountMinor: 80_00,
      refundStatus: "manual_pending",
      reopenedAt: null,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 80_00, shopId: "shop-1" });

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });

    expect(result).toMatchObject({ ok: false, code: 400, reason: "reference_required" });
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
    expect(prisma.__tx.order_cases.update).not.toHaveBeenCalled();
    expect(prisma.__tx.orders.updateMany).not.toHaveBeenCalled();
    // The admin has usually already sent the money by the time they read this. The
    // sentence sends them to that transfer, and the only "send it again" in it is the
    // one it forbids.
    const message = String((result as any).message);
    expect(message).toMatch(/do not send it again/i);
    expect(message).not.toMatch(/(?<!do not )send it again/i);
    expect(message).toMatch(/reference/i);
  });

  it("refuses a reference of spaces, and stores the reference trimmed", async () => {
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      decidedAt: new Date(),
      decisionAmountMinor: 80_00,
      refundStatus: "manual_pending",
      reopenedAt: null,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 80_00, shopId: "shop-1" });

    const blank = await settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "   " });
    expect(blank).toMatchObject({ ok: false, code: 400, reason: "reference_required" });
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();

    const settled = await settleManualRefund({
      caseId: "case-1",
      adminId: "admin-1",
      reference: "  vodafone-1  ",
    });
    expect(settled).toEqual({ ok: true });
    // What the ledger row and the case carry is the reference, not the whitespace
    // around it: a trailing space is a different key from the one on the bank line.
    const ledger = prisma.__tx.ledger_entries.create.mock.calls[0][0].data;
    expect(ledger.reference).toBe("vodafone-1");
    const caseWrite = prisma.__tx.order_cases.update.mock.calls[0][0];
    expect(caseWrite.data.refundReference).toBe("vodafone-1");
  });

  it("writes the row when the admin confirms the payout", async () => {
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      decidedAt: new Date(),
      decisionAmountMinor: 80_00,
      refundStatus: "manual_pending",
      reopenedAt: null,
    });
    // the decision already held the amount on the order
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 80_00, shopId: "shop-1" });
    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1" });
    expect(result).toEqual({ ok: true });
    // The settle's column write and the event that records the money ride one transaction: the
    // write names 80.00 and the `refund_settled` append on the same handle carries that 80.00.
    expectColumnWriteRidesAnAppend(prisma.__tx, { figureMinor: 80_00 });
    // Settling does not ADD to refundedMinor - the decision already held it - and since the
    // settle stopped counting the reservation on top of what the provider had already settled,
    // it names the figure explicitly. On this row nothing settled before the decision, so the
    // payout is the whole decision and the committed figure is unchanged at 80.00.
    const settleReservationWrites = prisma.__tx.orders.updateMany.mock.calls.filter(
      ([arg]: any) => "refundedMinor" in (arg?.data ?? {}),
    );
    expect(settleReservationWrites).toHaveLength(1);
    expect(settleReservationWrites[0][0].data.refundedMinor).toBe(80_00);
    expect(prisma.__tx.orders.updateMany).toHaveBeenCalledWith({
      // The figures the correction was computed from, so two settles cannot race it.
      where: {
        id: ORDER_ID,
        refundStatus: "manual_pending",
        refundedMinor: 80_00,
        OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }],
      },
      data: {
        refundStatus: "refunded",
        // Row 1287: the payout is money that moved, so the queue clear carries the
        // marker too - the row had none, so this is the first figure it can vouch for.
        refundSettledMinor: 80_00,
        refundSettledAt: expect.any(Date),
        refundOwedMinor: null,
        refundSettledBaseMinor: null,
        refundNote: null,
        refundedMinor: 80_00,
        // Row 4010: a hand payout returns no fee, so the close stamps the rail that moved the
        // money - a commission returned on a refunded order is otherwise unreadable.
        platformFeeKeptAt: expect.any(Date),
           },
    });
    const clearCall = prisma.__tx.orders.updateMany.mock.calls.filter(
      ([arg]: any) => arg?.data?.refundStatus === "refunded",
    )[0][0];
    expect(clearCall.data.refundedMinor).toBe(80_00);
    // The reversal commits with the status: the writer reads this order's rows through
    // the transaction, not through the plain client. Swapping tx for prisma at the call
    // site leaves the plain client as the only reader and turns this red.
    // The reversal commits with the status: the writer's own read of the order (its
    // ORDER_LEDGER_SELECT projection, which nothing else in this transaction asks for) goes
    // through the transaction. Swapping tx for prisma at the call site leaves this
    // unasked and turns the case red.
    expect(prisma.__tx.orders.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ cashRemittedAt: true, fundsHeldBy: true }),
      }),
    );
    expect(prisma.__tx.ledger_entries.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        entryType: "cod_settlement",
        amountMinor: 80_00,
        reference: "vodafone-1",
        idempotencyKey: "case-refund-case-1-settled-vodafone-1",
      }),
    });
  });

  it("answers a second settle of the same refund with already settled, not the driver's error", async () => {
    // Two admins click settle at the same time. Both find the reservation and both
    // reach the ledger insert, and the row's key stops the second one. The second
    // admin needs to know the money is settled, not be shown a driver message with
    // a file path and a code excerpt in it.
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      decidedAt: new Date(),
      decisionAmountMinor: 80_00,
      refundStatus: "manual_pending",
      refundKey: "case-refund-case-1",
      reopenedAt: null,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 80_00 });
    prisma.$transaction
      .mockImplementationOnce(async (fn: any) => fn(asTransactionHandle(prisma.__tx)))
      .mockRejectedValueOnce(
        Object.assign(new Error("Unique constraint failed on the fields: (`idempotencyKey`)"), { code: "P2002" }),
      );

    const [first, second] = await Promise.all([
      settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1" }),
      settleManualRefund({ caseId: "case-1", adminId: "admin-2", reference: "vodafone-1" }),
    ]);

    expect(first).toEqual({ ok: true });
    expect(second).toMatchObject({ ok: false, code: 409, reason: "already_settled" });
    // The reference it matched, named: two genuine instalments both typed "cash" collide, and
    // an operator who has just handed money over a second time must not read "already settled"
    // as "your payment was recorded".
    expect((second as any).message).toBe(
      "A cash refund under reference vodafone-1 is already recorded on this case, so nothing more was written. If this is a separate payment, record it under its own reference.",
    );
    expect((second as any).message).not.toMatch(/unique|constraint|prisma|idempotencyKey|\/src\//i);
    expect(prisma.__tx.ledger_entries.create).toHaveBeenCalledTimes(1);
  });

  it("reads a lost commit as a double settle, because Mongo reports it as a write conflict", async () => {
    // The case the duplicate-key catch misses: both settles see the ledger row
    // absent, the first to commit wins, and Mongo aborts the other at commit as
    // P2034. The loser looks for the row the winner wrote and answers with the
    // same sentence, never with the driver's message.
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      decidedAt: new Date(),
      decisionAmountMinor: 80_00,
      refundStatus: "manual_pending",
      refundKey: "case-refund-case-1",
      reopenedAt: null,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 80_00 });
    prisma.$transaction.mockRejectedValueOnce(
      Object.assign(new Error("Write conflict during plan execution"), { code: "P2034" }),
    );
    prisma.ledger_entries.findFirst.mockResolvedValue({ id: "ledger-1", idempotencyKey: "case-refund-case-1-settled" });

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-2", reference: "vodafone-1" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "already_settled" });
    expect((result as any).message).toBe(
      "A cash refund under reference vodafone-1 is already recorded on this case, so nothing more was written. If this is a separate payment, record it under its own reference.",
    );
    expect((result as any).message).not.toMatch(/conflict|prisma|P2034|\/src\//i);
    // The pair the insert is keyed on, not a prefix scan: the unique index is the whole key, and
    // caseId carries its own index. The reference is in the key, so this asks whether THIS
    // payment wrote the row rather than whether the decision has ever been paid.
    expect(prisma.ledger_entries.findFirst).toHaveBeenCalledWith({
      where: { caseId: "case-1", idempotencyKey: "case-refund-case-1-settled-vodafone-1" },
    });
  });

  it("retries a write conflict that left no ledger row", async () => {
    // A conflict from something else is not a double settle: nothing is there, so
    // the settle is tried once more rather than telling the admin it already ran.
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      decidedAt: new Date(),
      decisionAmountMinor: 80_00,
      refundStatus: "manual_pending",
      refundKey: "case-refund-case-1",
      reopenedAt: null,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 80_00 });
    prisma.$transaction.mockRejectedValueOnce(
      Object.assign(new Error("Write conflict during plan execution"), { code: "P2034" }),
    );
    prisma.ledger_entries.findFirst.mockResolvedValue(null);

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1" });

    expect(result).toEqual({ ok: true });
    // Two for the settle - the conflict, then the retry. The seller-ledger sync that follows
    // the commit bounds its chargeback debits with a conditional write on one document rather
    // than a transaction (rows 1434, 1437), so it adds none.
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(prisma.__tx.ledger_entries.create).toHaveBeenCalledTimes(1);
  });

  it("answers a conflict that never clears with a plain sentence", async () => {
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      decidedAt: new Date(),
      decisionAmountMinor: 80_00,
      refundStatus: "manual_pending",
      refundKey: "case-refund-case-1",
      reopenedAt: null,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 80_00 });
    prisma.$transaction
      .mockRejectedValueOnce(Object.assign(new Error("Write conflict during plan execution"), { code: "P2034" }))
      .mockRejectedValueOnce(Object.assign(new Error("Write conflict during plan execution"), { code: "P2034" }));
    prisma.ledger_entries.findFirst.mockResolvedValue(null);

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "settle_not_recorded" });
    expect((result as any).message).not.toMatch(/conflict|prisma|P2034|\/src\//i);
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("refuses to settle a case with no cash refund waiting", async () => {
    prisma.order_cases.findUnique.mockResolvedValue({ ...openCase, decidedAt: new Date(), refundStatus: "refunded" });
    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });
    expect(result).toMatchObject({ ok: false, code: 409, reason: "not_manual_pending" });
  });

  // Row 1133. The gate refuses everything it does not name, which was already the safe
  // direction; what changes is that a value nobody has classified says so instead of
  // reading as "this case has nothing waiting", which is a sentence about a settled case.
  it("refuses a refund status it does not know, and says the status is the reason", async () => {
    prisma.order_cases.findUnique.mockResolvedValue({ ...openCase, decidedAt: new Date(), refundStatus: "part_settled" });
    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });
    expect(result).toMatchObject({ ok: false, code: 409, reason: "unrecognised_case_refund_status" });
    expect((result as any).message).toMatch(/part_settled/);
    expect((result as any).message).not.toMatch(/no cash refund waiting/);
  });
});

// Row 1133, split on 20 Dec. One predicate was answering three questions at once - the ledger
// row, the cap inside `recordRefundedMinor`, and the settled marker - and `pending` is on the
// right side of the first two and the wrong side of the third. Each question is named now, and
// the two are asserted apart: a single flipped assertion would have left the ledger and the cap
// covered by nothing.
describe("which refund statuses mean the refund is committed and owed", () => {
  it("names them, and reads every other value as not committed", () => {
    expect(refundCommittedByStatus("manual_settled")).toBe(true);
    expect(refundCommittedByStatus("refunded")).toBe(true);
    // The provider has accepted the refund and has not paid it out. The order is owed it, which
    // is what the cap and the ledger ask - so this one stays true.
    expect(refundCommittedByStatus("pending")).toBe(true);
    expect(refundCommittedByStatus("manual_pending")).toBe(false);
    expect(refundCommittedByStatus("failed")).toBe(false);
    expect(refundCommittedByStatus("part_settled")).toBe(false);
    expect(refundCommittedByStatus(null)).toBe(false);
    expect(refundCommittedByStatus(undefined)).toBe(false);
  });
});

describe("which refund statuses mean the money has settled", () => {
  it("excludes pending, because the provider has not paid it out", () => {
    expect(moneySettledByStatus("manual_settled")).toBe(true);
    expect(moneySettledByStatus("refunded")).toBe(true);
    // The change: a pending refund raises nothing. The marker is the figure every hand payout is
    // priced against, and no lane appends a `refund_settled` event for this arm, so a marker
    // counting it says the money left on the row whose own sentence says it cannot be confirmed.
    expect(moneySettledByStatus("pending")).toBe(false);
    expect(moneySettledByStatus("manual_pending")).toBe(false);
    expect(moneySettledByStatus("unverified")).toBe(false);
    expect(moneySettledByStatus("failed")).toBe(false);
    expect(moneySettledByStatus(null)).toBe(false);
    expect(moneySettledByStatus(undefined)).toBe(false);
  });
});

// Row 1287. The settle records the payout in the platform ledger, closes the case and
// clears the order out of the queue, all in one transaction - and it used to leave the
// order's settled marker at zero with no settled timestamp, so a row the platform had
// paid cash out on said nothing had come back. No money reader shows it today (revenue
// asks the status first and a refunded row answers from `refundedMinor`), but four
// writers price a base from the marker and are safe only because each refuses a refunded
// order before it reads: this is the record gap that keeps that trap from being one edit
// away from opening.
describe("the hand settle records the money it moved (row 1287)", () => {
  const decidedByHand = (extra: Record<string, any> = {}) => {
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "decided",
      decidedAt: new Date(),
      decisionAmountMinor: 80_00,
      refundStatus: "manual_pending",
      refundKey: "case-refund-case-1",
      reopenedAt: null,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 80_00, shopId: "shop-1", ...extra });
  };
  // The settle's own write to the order, chosen by the status it sets rather than by
  // position, because the seller-ledger writer runs in this same transaction.
  const queueClear = () =>
    prisma.__tx.orders.updateMany.mock.calls
      .map(([arg]: any[]) => arg)
      .find((arg: any) => arg?.data?.refundStatus === "refunded");

  it("stamps the settled marker with the payout it just made", async () => {
    decidedByHand();
    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1" });
    expect(result).toEqual({ ok: true });
    const write = queueClear();
    expect(write).toBeTruthy();
    // The row had no marker, so this payout is the first money it can vouch for, and it
    // is written at the payout - the figure the ledger row above it carries - not at the
    // decision, which a provider refund may have paid part of.
    expect(write.data.refundSettledMinor).toBe(80_00);
    expect(write.data.refundSettledAt).toBeInstanceOf(Date);
    // The obligation and the base it was priced against still leave with the queue row.
    expect(write.data.refundOwedMinor).toBeNull();
    expect(write.data.refundSettledBaseMinor).toBeNull();
  });

  it("adds the payout to the marker a partial provider settle left, instead of restating it", async () => {
    // 30.00 of the 80.00 decision came back at the provider after it was made, so the
    // hand payout is the 50.00 remainder - and the marker has to end at 80.00. Assigning
    // the payout instead of adding it would leave the row claiming 50.00 moved when 80.00
    // had.
    decidedByHand({ refundSettledMinor: 30_00, refundSettledBaseMinor: 0 });
    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1" });
    expect(result).toEqual({ ok: true });
    expect(prisma.__tx.ledger_entries.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ entryType: "cod_settlement", amountMinor: 50_00 }),
    });
    const write = queueClear();
    expect(write.data.refundSettledMinor).toEqual({ increment: 50_00 });
    expect(write.data.refundSettledAt).toBeInstanceOf(Date);
  });

  it("writes no marker when it refuses a decision the provider has already covered", async () => {
    // 80.00 decided and 80.00 already back at the provider: there is no hand payout, and
    // the refusal must not stamp a settle that did not happen.
    decidedByHand({ refundSettledMinor: 80_00, refundSettledBaseMinor: 0 });
    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1" });
    expect(result).toMatchObject({ ok: false, code: 409, reason: "settled_at_or_above_decision" });
    expect(prisma.__tx.orders.updateMany).not.toHaveBeenCalled();
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
  });
});

describe("a cash refund holds its amount from the decision", () => {
  const cash = () =>
    provider(async () => ({ provider: "cod", refunded: false, pending: false, manual: true, manualReason: "no-provider", message: "by hand" }));

  it("holds the amount once at the decision and counts it once through the payout", async () => {
    // The whole cash path: the decision reserves, the admin settles, and the order
    // is recorded for the amount exactly once. Adding it again at settle is the
    // double count that made every cash refund settle as already paid.
    cash();
    const decided = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(decided).toMatchObject({ ok: true, refundStatus: "manual_pending" });
    // an order with no amount on record takes the value outright; the write is
    // still one write, and the second one below is what must not happen
    expect(prisma.__tx.orders.updateMany).toHaveBeenCalledWith({
      where: {
        id: ORDER_ID,
        OR: [{ refundedMinor: null }, { refundedMinor: { isSet: false } }],
        // The pin is unconditional: this pass writes no marker, and it still prices its committed
        // figure from the marker it read, so a marker that moved in the window makes it stale.
        AND: [{ OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] }],
      },
      data: expect.objectContaining({ refundedMinor: 80_00 }),
    });

    // The row after the decision's append: the version that write landed on, so this append takes the
    // next number rather than the same one. The writer refuses a reply that is not the number its own
    // read computed, so a row double pinned without it fails the second write.
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 80_00, stateVersion: 1 });
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "decided",
      decidedAt: new Date(),
      decisionAmountMinor: 80_00,
      refundStatus: "manual_pending",
      refundKey: "case-refund-case-1",
      reopenedAt: null,
    });
    const settled = await settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1" });
    expect(settled).toEqual({ ok: true });
    // Settle confirms the hold, it does not add to it. Two writes name refundedMinor now - the
    // decision's reservation and the settle's correction - and on this row both leave it at the
    // decision's 80.00, because nothing settled before the decision and the payout is the whole
    // of it.
    const reservationWrites = prisma.__tx.orders.updateMany.mock.calls.filter(
      ([arg]: any) => "refundedMinor" in (arg?.data ?? {})
    );
    expect(reservationWrites).toHaveLength(2);
    for (const [arg] of reservationWrites) expect(arg.data.refundedMinor).toBe(80_00);
    // The queue clear is the settle's write, the one that marks the order refunded.
    // The decision's own write also carries refundOwedMinor (it is what puts the
    // amount in the queue), so the filter is the status, not the field.
    const queueClears = prisma.__tx.orders.updateMany.mock.calls.filter(
      ([arg]: any) => arg?.data?.refundStatus === "refunded"
    );
    expect(queueClears).toHaveLength(1);
    // The queue clear names the committed figure now: the settle subtracts the part of the
    // reservation the provider had already settled, floored at the marker. On this row nothing
    // settled before the decision, so the figure it leaves is the decision's own 80.00.
    expect(queueClears[0][0].data.refundedMinor).toBe(80_00);
    expect(prisma.__tx.ledger_entries.create).toHaveBeenCalledTimes(1);
  });

  it("does not count the provider's settlement twice when the settle pays the remainder", async () => {
    // The measured row: 250.00 order, the provider settled 40.00 inside the decision's lifetime,
    // the case decides 100.00, and the settle pays the 60.00 that is left. The reservation
    // committed the whole 100.00, so refundedMinor read 140.00 against 100.00 that moved - and
    // that figure is the cap the next decision reads and the figure netRevenueOf subtracts.
    cash();
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "decided",
      decidedAt: new Date("2026-12-01T09:00:00Z"),
      decisionAmountMinor: 100_00,
      refundStatus: "manual_pending",
      reopenedAt: null,
    });
    // This settle appends twice in one transaction - the release for the 40.00 the provider already
    // settled, then the `refund_settled` for the 60.00 this payout moves - so the row's version has
    // to be the one the last append landed on. It is read from the append count, which is the same
    // number the shared double answers, and the store is reset so the two start together.
    require("../helpers/raw-command").resetRawCommandDoubles();
    prisma.__tx.orders.findUnique.mockImplementation(async () => ({
      refundedMinor: 140_00,
      refundSettledMinor: 40_00,
      refundSettledBaseMinor: 0,
      shopId: "shop-1",
      stateVersion: prisma.__tx.order_events.create.mock.calls.length,
    }));

    const settled = await settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1" });
    // The cash arm's release and the event that records the money ride one transaction: the
    // release moves 4000 off the column and the `refund_released` append on the same handle carries
    // that 4000. The settle's own 6000 is a second append and does not stand in for this one.
    expectColumnWriteRidesAnAppend(prisma.__tx, { figureMinor: 4_000 });

    expect(settled).toEqual({ ok: true });
    const clear = prisma.__tx.orders.updateMany.mock.calls.filter(
      ([arg]: any) => arg?.data?.refundStatus === "refunded",
    )[0][0];
    // 140.00 committed less the 40.00 the provider had already settled, which is the part of the
    // reservation this payout does not use.
    expect(clear.data.refundedMinor).toBe(100_00);
    // The marker moves by the payout alone: 40.00 already moved, 60.00 moves now.
    expect(clear.data.refundSettledMinor).toEqual({ increment: 60_00 });

    // And the 40.00 that came off the reservation is a fact on the order's log before the settle
    // says what moved: without it the fold goes on counting the provider's settlement twice - once
    // as money that moved and once as money still reserved - which is the defect in the other
    // direction from a release the log never heard about.
    const movements = prisma.__tx.order_events.create.mock.calls.map(([arg]: any) => arg.data);
    const released = movements.filter((row: any) => row.kind === "refund_released");
    expect(released).toHaveLength(1);
    expect(released[0]).toMatchObject({ data: { amountMinor: 40_00 }, actorType: "admin", actorId: "admin-1" });
    expect(String(released[0].idempotencyKey)).toContain(":released:settled");
  });

  it("floors the correction at the marker, so a marker-only row is not taken under money that moved", async () => {
    // The shape where the clamp is the whole protection: a provider settlement that raised
    // refundSettledMinor without raising refundedMinor (orders.ts:2553-2582). The reservation
    // added its own 100.00, the unused part is 40.00, and 100.00 - 40.00 is 60.00 - below the
    // 100.00 that has actually moved. Without the floor this row would understate committed money
    // by the 40.00 that is already gone.
    cash();
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "decided",
      decidedAt: new Date("2026-12-01T09:00:00Z"),
      decisionAmountMinor: 100_00,
      refundStatus: "manual_pending",
      reopenedAt: null,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 100_00,
      refundSettledMinor: 40_00,
      refundSettledBaseMinor: 0,
      shopId: "shop-1",
    });

    const settled = await settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1" });

    expect(settled).toEqual({ ok: true });
    const clear = prisma.__tx.orders.updateMany.mock.calls.filter(
      ([arg]: any) => arg?.data?.refundStatus === "refunded",
    )[0][0];
    // 100.00 - 40.00 would be 60.00; the marker the same write leaves is 100.00, and committed
    // money cannot be less than money that moved.
    expect(clear.data.refundedMinor).toBe(100_00);
  });

  it("floors at the marker when a reopen's release left the committed figure under it", async () => {
    // The second route to the same inequality, and the one the provider-written marker does not
    // cover: a reopen's release lowers refundedMinor and deliberately leaves the marker alone,
    // so after release-then-decide the marker can sit above the committed figure. Here 60.00 is
    // committed and 100.00 has moved, the price finds nothing left to pay, and the figure this
    // write leaves is the marker - not the 60.00 the subtraction alone would produce, and not a
    // negative.
    cash();
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "decided",
      decidedAt: new Date("2026-12-01T09:00:00Z"),
      decisionAmountMinor: 100_00,
      refundStatus: "manual_pending",
      reopenedAt: null,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 100_00,
      refundSettledMinor: 80_00,
      refundSettledBaseMinor: 0,
      shopId: "shop-1",
    });

    const settled = await settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1" });

    expect(settled).toEqual({ ok: true });
    const clear = prisma.__tx.orders.updateMany.mock.calls.filter(
      ([arg]: any) => arg?.data?.refundStatus === "refunded",
    )[0][0];
    expect(clear.data.refundedMinor).toBe(100_00);
    // 100.00 - 80.00 is 20.00 and the marker this write leaves is 100.00, so without the floor
    // the row would be taken 80.00 under the money that has moved.
    expect(clear.data.refundSettledMinor).toEqual({ increment: 20_00 });
  });

  it("refuses to settle a reservation it cannot attribute when another case still holds money", async () => {
    // The sequence that makes this reachable: case A decides and leaves the order manual_pending
    // with its reservation pooled in refundedMinor, the sweep releases the freeze because A is
    // decided, and a second case opens - orderOpenForACaseArms refuses a refund status of
    // "pending" and keeps every other state open on purpose, and a decision writes no order status
    // at all. So case B can reach this settle on a row whose committed figure is A's and B's
    // money together, and the subtraction below would take "B's decision less what the provider
    // settled" out of both.
    //
    // The refusal is the point: the figure is refused rather than guessed at, and nothing is
    // written - no ledger row, no case status, no order write.
    cash();
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "decided",
      decidedAt: new Date("2026-12-01T09:00:00Z"),
      decisionAmountMinor: 100_00,
      refundStatus: "manual_pending",
      reopenedAt: null,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 200_00,
      refundSettledMinor: 0,
      refundSettledBaseMinor: 0,
      shopId: "shop-1",
    });
    // The other case on this order carries a reserved refund and no case status worth asking
    // about. It is read through the both-types reader, so this fixture is what pins the
    // reservation half of the predicate: drop that half and the count is zero, the settle
    // proceeds, and the refusal below never happens.
    prisma.__tx.order_cases.aggregateRaw.mockImplementationOnce(
      caseRowsAggregateRaw([{ id: "case-2", orderId: ORDER_ID, status: "decided", refundStatus: "manual_pending" }])
    );

    const settled = await settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1" });

    expect(settled).toMatchObject({ ok: false, reason: "reservation_not_attributable" });
    // Refused before the money: nothing was recorded.
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
    expect(prisma.__tx.order_cases.update).not.toHaveBeenCalled();
    expect(prisma.__tx.orders.updateMany).not.toHaveBeenCalled();
  });

  it("does not block a settle on a case that is merely open, because it holds no reservation", async () => {
    // The state the narrow count exists for. An open undecided case has no reservation on the order
    // - refundStatus is null until a decision writes one - so on an order with one reserved case and
    // one merely open case every minor unit belongs to the reserved one and the settle is
    // attributable. A count over case statuses would refuse this row and tell the person it could not
    // be attributed, which is false about this row, and the way out it offers is to close a case
    // nobody needed to close.
    cash();
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "decided",
      decidedAt: new Date("2026-12-01T09:00:00Z"),
      decisionAmountMinor: 100_00,
      refundStatus: "manual_pending",
      reopenedAt: null,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 100_00,
      refundSettledMinor: 0,
      refundSettledBaseMinor: 0,
      shopId: "shop-1",
    });
    // No other case holds a reservation: the second case is open and undecided.
    // The other case on this order is open and carries no reservation, so it must not count:
    // a predicate that asked about the status as well would refuse this row.
    prisma.__tx.order_cases.aggregateRaw.mockImplementationOnce(
      caseRowsAggregateRaw([{ id: "case-2", orderId: ORDER_ID, status: "open" }])
    );

    const settled = await settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1" });

    expect(settled).toEqual({ ok: true });
    // A hand payout is not a close without one, and the write says so rather than leaving
    // whatever the row carried: the seller's card reads this column alone.
    expect(prisma.__tx.order_cases.update.mock.calls[0][0].data.refundCloseReason).toBeNull();
    const clear = prisma.__tx.orders.updateMany.mock.calls.filter(
      ([arg]: any) => arg?.data?.refundStatus === "refunded",
    )[0][0];
    expect(clear.data.refundedMinor).toBe(100_00);
  });

  it("refuses a cash decision the cap has no room for, rather than taking the card exception", async () => {
    // A card refund may record past the total, because the provider has already
    // moved that money. Cash has not moved at decision time, so the cap refuses.
    // Forcing moneyMoved true for cash records past the total and turns this green
    // the wrong way, which is what this test is here to catch.
    cash();
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 80_00 });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "nothing_left" });
    expect(prisma.__tx.orders.updateMany).not.toHaveBeenCalled();
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
    expect(onlyNoticeStampClaims()).toBe(true);
  });

  it("answers a refused cash decision with the cap's own sentence, not a write conflict", async () => {
    // The admin sees this. "written by another caller" is about a race that did not
    // happen, and it reads as "try again" for money that is simply not there.
    cash();
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 80_00 });

    const full = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(full.message).toContain("already been refunded in full");
    expect(full.message).not.toContain("another caller");

    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 70_00 });
    const partial = await decideCase({
      caseId: "case-1",
      actorId: "admin-1",
      outcome: "partial_refund",
      amountMinor: 20_00,
      lineIds: ["line-1"],
    } as any);
    expect(partial).toMatchObject({ ok: false, code: 409, reason: "amount_above_total" });
    expect(partial.message).toContain("10.00 EGP left to refund");
    expect(partial.message).not.toContain("another caller");
  });
});

describe("what a failed transaction tells the admin", () => {
  it("says a refund was issued when the outcome refunded, because it may have been", async () => {
    prisma.$transaction.mockRejectedValueOnce(new Error("connection reset by peer"));
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(result.message).toContain("The refund was issued, but the decision could not be recorded");
    expect(result.message).toContain("Retrying is safe");
  });

  it("says a cash decision that failed to record paid nothing out", async () => {
    // A cash refund moves when an admin settles it, so there is no provider to
    // check and nothing has left the platform.
    provider(async () => ({ provider: "cod", refunded: false, pending: false, manual: true, manualReason: "no-provider", message: "by hand" }));
    prisma.$transaction.mockRejectedValueOnce(new Error("connection reset by peer"));
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(result.message).toContain("No money has been paid out");
    expect(result.message).not.toContain("Check the provider");
  });

  it("says nothing changed when the outcome moved no money", async () => {
    prisma.$transaction.mockRejectedValueOnce(new Error("connection reset by peer"));
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "no_refund" });
    expect(result.message).toContain("Nothing changed and no money moved");
    expect(result.message).not.toContain("refund was issued");
  });
});

describe("what the buyer is told about a refund", () => {
  it("does not say the refund landed when the provider only accepted it", async () => {
    provider(async () => ({ provider: "stripe", refunded: false, pending: true, message: "accepted" }));
    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    const notice = prisma.notifications.create.mock.calls[0][0].data;
    // Nothing watches a case refund after the decision, so the message says what
    // the provider did and never that a confirmation is on its way - and the
    // title matches: accepted, not "we are still confirming".
    // This order is cash on delivery: no provider accepted this refund and no
    // statement will ever show it, so the provider sentence was false here. The
    // money is still owed and a person hands it over, which is what the buyer is
    // told - and nothing watches a case refund, so no confirmation is promised.
    expect(notice.title).toBe("Your refund is still owed");
    expect(notice.message).toBe(
      "A refund of 80.00 EGP was agreed for this order. You will still be refunded; our team has been told and will review it. Our team pays these back by hand rather than through your payment method.",
    );
    expect(notice.message).not.toMatch(/still confirming|will tell you|We refunded/i);
  });

  it("says the refund was handed back, for the amount the case agreed", async () => {
    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    const notice = prisma.notifications.create.mock.calls[0][0].data;
    expect(notice.title).toBe(refundedCashTitle());
    // This order is cash on delivery, so there is no payment method to issue a
    // refund to and no statement it would appear on: the sentence the provider
    // path uses was a false one here, and the hand-payout path is where this money
    // actually moves.
    expect(notice.message).toBe(
      "A refund of 80.00 EGP was agreed for this order. Our team has paid this refund back to you, rather than through your payment method.",
    );
    // A case can agree less than the payment: saying "its payment was refunded"
    // would tell the buyer of a larger order that all of it came back.
    expect(notice.message).not.toContain("Its payment was refunded");
  });
});

describe("a provider failure leaves the case recoverable", () => {
  it("records the failure and does not decide the case", async () => {
    provider(async () => {
      throw new Error("stripe is down");
    });
    const result = await decideCase({
      caseId: "case-1",
      actorId: "admin-1",
      outcome: "full_refund",
      reasonCode: "not_received",
    });
    expect(result).toMatchObject({ ok: false, code: 502, reason: "refund_unverified" });
    expect(result.message).toMatch(/could not confirm the refund/i);
    expect(result.message).toMatch(/still open and can be decided again/);
    // The case and its log land together, in one transaction: this was the only mover of the
    // case's refund status outside one, and a crash between the two writes left a case reading
    // "failed" with no refund_failed event and nothing to repair it. Both go through the
    // transaction client now, and nothing goes through the bare one.
    // The provider call threw, so nothing proves the money did not move: the case records
    // "unverified", the vocabulary's word for a provider that could not be read, and not
    // "failed".
    expect(prisma.__tx.order_cases.update).toHaveBeenCalledWith({
      where: { id: "case-1" },
      data: expect.objectContaining({ refundStatus: "unverified" }),
    });
    expect(prisma.__tx.case_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        // The unknown case has its own kind: the admin timeline prints the kind, and
        // "refund_failed" would tell an admin the provider refused when it never answered.
        kind: "refund_unverified",
        toStatus: "awaiting_seller",
        note: expect.stringMatching(/could not be read, so whether the money moved is unknown/),
      }),
    });
    expect(prisma.order_cases.update).not.toHaveBeenCalled();
    expect(prisma.case_events.create).not.toHaveBeenCalled();
    expect(onlyNoticeStampClaims()).toBe(true);
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
    expectClaimReleased();
  });
});

// The failure record claims the case's notice stamp, so "no case write at all" is no longer true on
// those arms. What must stay true is that nothing here moves the case's status a second time - and,
// on an arm where the record ran, that the claim actually happened: an `every` over an empty set is
// true, so a helper that only quantified over the writes would stay green with the stamp removed.
const onlyNoticeStampClaims = () => {
  const writes = prisma.__tx.order_cases.updateMany.mock.calls;
  const recordRan = prisma.__tx.case_events.create.mock.calls.length > 0;
  if (!recordRan) return writes.length === 0;
  return (
    writes.length > 0 &&
    writes.every((call: any[]) => Object.keys(call[0]?.data ?? {}).join(",") === "refundOutcomeNotifiedAt")
  );
};

describe("an admin is told when a refund attempt ends without a confirmed payout", () => {
  // The gate is the case's own stamp, claimed inside the transaction that records the outcome. The
  // send hangs off that claim's count and nothing else, so these two cases are the two answers the
  // claim can give: one run of one attempt is told, and a run whose claim misses says nothing.
  const claimAnswer = (count: number) =>
    prisma.__tx.order_cases.updateMany.mockImplementation(async (args: any) =>
      Object.keys(args?.data ?? {}).join(",") === "refundOutcomeNotifiedAt" ? { count } : { count: 1 },
    );

  it("tells one admin, once, when this run is the one that claimed the case's stamp", async () => {
    claimAnswer(1);
    // The row carries its type, because the notice names the case the way the queue does and an
    // order can carry two cases. Without the type on this fixture the wiring is unpinned: the call
    // site could pass null and every case here would still pass.
    prisma.order_cases.findUnique.mockResolvedValue({ ...openCase, type: "not_received" });
    provider(async () => {
      throw new Error("socket hang up");
    });

    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    const notices = prisma.notifications.create.mock.calls.map((call: any[]) => call[0]?.data);
    const mine = notices.filter((data: any) => data?.title === REFUND_OUTCOME_TITLES.unverified);
    expect(mine).toHaveLength(1);
    // Whose problem it is, and what can be done: the case can be decided again, and nothing counts
    // as refunded until the provider confirms.
    expect(mine[0].message).toContain(`not received case for order ${ORDER_ID}`);
    expect(mine[0].message).toContain("could not be confirmed");
    expect(mine[0].message).toContain("can be decided again");
    expect(mine[0].redirect_link).toBe("/dashboard/cases");
    // The claim's where carries the once-per-case refusal. Without this line the suite is green
    // with the unset arm deleted, because the two cases answer the claim rather than running it.
    const claimCall = prisma.__tx.order_cases.updateMany.mock.calls.find(
      (call: any[]) => Object.keys(call[0]?.data ?? {}).join(",") === "refundOutcomeNotifiedAt",
    );
    expect(claimCall?.[0]?.where).toMatchObject({ id: "case-1", refundStatus: "unverified" });
    expect(claimCall?.[0]?.where?.AND).toEqual([
      { OR: [{ refundOutcomeNotifiedAt: null }, { refundOutcomeNotifiedAt: { isSet: false } }] },
    ]);
    // The sentence names the order, so the row is findable in the queue the link lands on.
    expect(mine[0].message).toContain(`order ${ORDER_ID}`);
  });

  it("says nothing when the claim finds the stamp already set", async () => {
    // A retry, a replay, or a second run of the same attempt: the stamp is set, the claim misses,
    // and the admin is not told twice. Removing the stamp write makes this case see a notice.
    claimAnswer(0);
    provider(async () => {
      throw new Error("socket hang up");
    });

    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    const titles = prisma.notifications.create.mock.calls.map((call: any[]) => call[0]?.data?.title);
    expect(titles).not.toContain(REFUND_OUTCOME_TITLES.unverified);
    expect(titles).not.toContain(REFUND_OUTCOME_TITLES.failed);
  });

  it("gives the two arms two titles, and they are not the same string", async () => {
    // Pinned as strings and as different, because the failure this guards is someone tidying a
    // switch and collapsing them: "the provider could not be read" printed over a provider that
    // answered no is a false record, and "the provider refused" printed over a call that threw is
    // the same lie the other way round.
    expect(REFUND_OUTCOME_TITLES.unverified).toBe("The provider could not be read");
    expect(REFUND_OUTCOME_TITLES.failed).toBe("The provider refused the refund");
    expect(REFUND_OUTCOME_TITLES.unverified).not.toBe(REFUND_OUTCOME_TITLES.failed);
    // And each body says what the next step is, which differs by arm.
    expect(refundOutcomeBody("unverified", "x", "o1")).toContain("can be decided again");
    // The case names itself the way the queue does: order and type, because an order can carry two
    // cases and two notices naming only the order cannot be told apart.
    expect(refundOutcomeBody("unverified", "x", "o1", "not_received")).toContain("the not received case for order o1");
    expect(refundOutcomeBody("failed", "x", "o1")).toContain("a person has to send it");
    // Neither title nor body is written for a buyer: both name the provider as the party that could
    // not be read or refused, and the next step is an admin action.
    expect(refundOutcomeBody("unverified", "x", "o1")).toContain("order o1");
  });
});

describe("a provider answer and a provider call that threw are recorded differently", () => {
  // A Paymob order reaching the refund path: the provider is registered as a refusal rather than
  // omitted, so the call throws rather than falling through to Stripe. What it throws says something
  // specific - nothing was sent and nothing can be - and the three cases below are the three surfaces
  // a person reads, each pinned separately so a failure names the surface that broke.
  //
  // The provider is the real one, not a double: both halves of the contract are under test, the
  // marker on the throw and the reading of it here.
  const decidePaymobRefund = async () => {
    const actualProvider = jest.requireActual("../../apps/order-service/src/utils/payment-provider");
    resolveProvider.mockImplementation(actualProvider.resolveProvider);
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      status: "Paid",
      paymentMethod: "paymob",
      paymentIntentId: null,
    });
    return decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
  };

  it("records a provider that was never asked as failed, not as an unreadable answer", async () => {
    // The state answers one question: did the money move. It did not, and the provider was never
    // asked, so this is a definite no rather than the unknown a throw used to record. Recording it
    // as unverified told an admin to reconcile with a provider nobody had called.
    const result = await decidePaymobRefund();

    expect(result).toMatchObject({ ok: false, code: 502, reason: "refund_failed" });
    expect(prisma.__tx.order_cases.update).toHaveBeenCalledWith({
      where: { id: "case-1" },
      data: expect.objectContaining({ refundStatus: "failed" }),
    });
    // And the log says which kind of failure it was, in words, without opening anything else: a
    // configuration fault is fixed by setting Paymob up, a refusal by asking them.
    expect(prisma.__tx.case_events.create.mock.calls[0][0].data.kind).toBe("refund_failed");
    expect(prisma.__tx.case_events.create.mock.calls[0][0].data.note).toMatch(
      /The provider was never asked, because it is not set up, so no refund was sent/,
    );
  });

  // The queue reads orders, and `failed` is not a word it reads: a paymob refund recorded only on
  // the case was invisible to the queue that exists to put a hand refund in front of a person. The
  // cancel door records this rail as `manual` on the order, priced by `refundCapThisCancelQueues`,
  // and this door now records the same shape - one rail, one vocabulary, whichever door the buyer
  // came through.
  it("records the order as a hand refund, the way the cancel door records this rail", async () => {
    // A base that is not zero, so the field is load-bearing: with a zero base a write that dropped
    // the marker entirely would still assert the same number.
    const actualProvider = jest.requireActual("../../apps/order-service/src/utils/payment-provider");
    resolveProvider.mockImplementation(actualProvider.resolveProvider);
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      status: "Paid",
      paymentMethod: "paymob",
      paymentIntentId: null,
      refundSettledMinor: 5000,
    });

    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(prisma.__tx.orders.updateMany).toHaveBeenCalledWith({
      // Guarded on an order whose refund status is unset or absent: the order's record is what the
      // queue and the buyer both read, and a later decision must not replace one another path
      // already set. A row that carries a settled marker and no status is one this write lands on,
      // which is the shape the stronger sentence used to deny.
      // The door's own where, asserted as a document rather than rebuilt from the helpers the code
      // calls. The status arm is the two-branch absence filter - a bare null matches neither shape
      // on this client - and the two figure pins are separate AND entries, so the one that is unset
      // here asks for its absence instead of being overwritten by the one that is a number.
      where: {
        id: ORDER_ID,
        AND: [
          { OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }] },
          { OR: [{ refundedMinor: null }, { refundedMinor: { isSet: false } }] },
          { refundSettledMinor: 5000 },
        ],
      },
      // The whole data object, not objectContaining: every field this status implies is named, so a
      // write that drops one of them - the base a cap is measured from above all - reds here rather
      // than passing on the fields that happen to be present.
      data: {
        refundStatus: "manual",
        // The manual obligation this write records is the case's own, and no provider refused it:
        // the stamp goes with the state it described, or it pairs with this one and the buyer is
        // told the provider refused the refund the page is describing. The kind goes with it: it is
        // read before the stamp, so a kind left behind here would name a refusal this write erased.
        refundProviderRefusedAt: null,
        refundRefusalKind: null,
        // The cap is the door's own function, not a second derivation of the same figure.
        refundOwedMinor: 8000,
        refundOwedSource: "cap",
        // The marker the cap is measured from, from the row it was read from: a cap with the wrong
        // base prices as though the whole history settled against it.
        refundSettledBaseMinor: 5000,
        refundNote: "The refund needs a person: this order's payment method has no provider that can send it.",
      },
    });
  });

  // The log entry beside that write. The cap is money the shop owes and has not sent, which is what
  // `refund_committed` means, and the fold's `committedMinor` only hears about a commitment from this
  // event: without it a surface reading the fold reports nothing owed on a row that carries a figure.
  it("appends the commitment the queue cap records, so the fold can see it", async () => {
    const actualProvider = jest.requireActual("../../apps/order-service/src/utils/payment-provider");
    resolveProvider.mockImplementation(actualProvider.resolveProvider);
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      status: "Paid",
      paymentMethod: "paymob",
      paymentIntentId: null,
      refundSettledMinor: 5000,
    });

    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    const committed = prisma.__tx.order_events.create.mock.calls
      .map(([arg]: any) => arg.data)
      .filter((data: any) => data?.kind === "refund_committed");
    expect(committed).toHaveLength(1);
    // The figure is the cap, and the window is the state the write beside it recorded: a commitment
    // with no window folds to `refund_pending`, which on a hand obligation says nobody owes it.
    expect(committed[0].data).toMatchObject({ amountMinor: 8000, window: "manual" });
  });

  // The third arm of the same append, and the one the decision did without: a manual answer that
  // needed the provider read first lands the row on `unverified` and reserves money on the column,
  // and no append carried it - the commitment arm admits two statuses and the settled arm one, so
  // every reader folding the log said the money had not moved. `refund_unverified` is the kind the
  // sweep already enters for the same fact.
  it("appends the money an unverified decision reserved, at what the column moved", async () => {
    provider(async () => ({
      provider: "stripe",
      answer: "manual",
      refunded: false,
      pending: false,
      manual: true,
      manualReason: "provider-unreadable-permanent",
      message: "The payment provider refused the refund-state check.",
    }));
    // A partly settled row: the column carries 10000, the marker reads 10000, and the decision's base
    // was taken at 5000 - so 5000 of the 8000 it decides is money that arrived inside this commitment
    // and the column already counts. The column moves 3000, and that is the figure the log carries.
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      total: 180,
      status: "Paid",
      refundedMinor: 10000,
      refundSettledMinor: 10000,
      refundSettledBaseMinor: 5000,
      refundOwedMinor: null,
    });
    // And the same row on the read the writer makes INSIDE the transaction, which is the one the
    // movement is priced from. Both reads are set before the decision runs: a case that set this one
    // afterwards would price the reservation against the fixture's default row - no marker, no base -
    // and the column would move the whole amount for a reason that has nothing to do with the code.
    prisma.__tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 10000,
      refundSettledMinor: 10000,
      refundSettledBaseMinor: 5000,
      refundOwedMinor: null,
      refundStatus: "Paid",
    });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: true, refundStatus: "unverified" });
    // The column moved 3000, and that is what the writer was given to record.
    const increment = prisma.__tx.orders.updateMany.mock.calls
      .map(([arg]: any) => arg?.data?.refundedMinor)
      .find((value: any) => value && typeof value === "object" && "increment" in value);
    expect(increment).toMatchObject({ increment: 3000 });
    const unverified = prisma.__tx.order_events.create.mock.calls
      .map(([arg]: any) => arg.data)
      .filter((data: any) => data?.kind === "refund_unverified");
    // One event, and its own key: the decision's key with `:unverified`, so a retry of this decision
    // dedupes against it rather than appending a second movement.
    expect(unverified).toHaveLength(1);
    expect(String(unverified[0].idempotencyKey ?? "")).toContain(":unverified");
    // 3000 and not 8000. The event states the column's movement: an append that carried the decision's
    // amount would put 5000 of money this row never took into the log, and the fold would count it.
    expect(unverified[0].data).toMatchObject({ amountMinor: 3000 });
  });

  // The gate on that append, and the fixture it took three attempts to find. A row whose money is
  // already counted against the settled base still lands on `unverified` and still matches its mark,
  // but the writer's increment is 0 - so `refundMovementAfterDecision` is 0 with the append otherwise
  // reachable. An event saying "reserved 0" is truthful to the fold and a lie to a person reading the
  // log: it says something happened when nothing did. Nothing is appended.
  //
  // `count: 0` on the reservation does NOT reach this: it drops `released?.count` with it, so the
  // append is skipped for a different reason and the case would pass whatever the gate did.
  it("appends nothing when the decision reserved no new money, because the row already carried it", async () => {
    provider(async () => ({
      provider: "stripe",
      answer: "manual",
      refunded: false,
      pending: false,
      manual: true,
      manualReason: "provider-unreadable-permanent",
      message: "The payment provider refused the refund-state check.",
    }));
    // 13000 on the column and 13000 settled against a base of 5000: the 8000 this decision decides is
    // already inside the commitment, so the reservation's increment is 0.
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      total: 180,
      status: "Paid",
      refundedMinor: 13000,
      refundSettledMinor: 13000,
      refundSettledBaseMinor: 5000,
      refundOwedMinor: null,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 13000,
      refundSettledMinor: 13000,
      refundSettledBaseMinor: 5000,
      refundOwedMinor: null,
      refundStatus: "Paid",
    });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: true, refundStatus: "unverified" });
    const unverified = prisma.__tx.order_events.create.mock.calls
      .map(([arg]: any) => arg.data)
      .filter((data: any) => data?.kind === "refund_unverified");
    expect(unverified).toHaveLength(0);
  });

  // The failure arm, and the one this row was opened for. The writer answers `count: 0` without
  // raising when its claim matches no row, so a caller that only awaits it commits the cap and
  // drops the log entry: the order carries money the shop owes and the fold never hears of it.
  it("rolls back rather than committing a cap whose log entry matched no row", async () => {
    const actualProvider = jest.requireActual("../../apps/order-service/src/utils/payment-provider");
    resolveProvider.mockImplementation(actualProvider.resolveProvider);
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      status: "Paid",
      paymentMethod: "paymob",
      paymentIntentId: null,
      refundSettledMinor: 5000,
    });
    // The cap write lands and the append's own claim does not. The two are told apart by the data:
    // the claim is the write that carries the projection, and nothing else in this path does.
    prisma.__tx.orders.updateMany.mockImplementation(async (args: any) =>
      args?.data?.stateProjection ? { count: 0 } : { count: 1 },
    );

    await expect(
      decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" }),
    ).rejects.toThrow(/log entry matched no row/);
    const committed = prisma.__tx.order_events.create.mock.calls
      .map(([arg]: any) => arg.data)
      .filter((data: any) => data?.kind === "refund_committed");
    expect(committed).toHaveLength(0);
  });

  // The other zero, which must NOT be refused: a redelivery is a key the log already holds, and a
  // caller that read every zero as a fault would turn a retried decision into a failure. The two
  // are one return value, which is why the guard reads `seq` and not `count` alone.
  it("does not refuse a redelivery: a key the log already holds appends nothing", async () => {
    const actualProvider = jest.requireActual("../../apps/order-service/src/utils/payment-provider");
    resolveProvider.mockImplementation(actualProvider.resolveProvider);
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      status: "Paid",
      paymentMethod: "paymob",
      paymentIntentId: null,
      refundSettledMinor: 5000,
    });
    // `position: "rowVersion"` puts the row's version in the discriminator, so the same fact
    // delivered twice is the same key. The row this fixture models carries no version, which the
    // writer keys as v0.
    await prisma.__tx.order_events.create({
      data: { idempotencyKey: `refund_committed:${ORDER_ID}:case-not-sent-queued:v0` },
    });
    const before = prisma.__tx.order_events.create.mock.calls.length;

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    // The not-sent arm answers 502 by design - a person has to send this refund - so what this
    // pins is that the decision resolved at all: a dedupe is not a fault, and a caller that read
    // every zero as one would refuse a retried decision.
    expect(result).toMatchObject({ ok: false, reason: "refund_failed" });
    const committed = prisma.__tx.order_events.create.mock.calls
      .slice(before)
      .map(([arg]: any) => arg.data)
      .filter((data: any) => data?.kind === "refund_committed");
    expect(committed).toHaveLength(0);
  });

  // And the other direction: a cap that prices nothing appends nothing. A commitment of zero would
  // tell the fold the shop owes money it never priced.
  it("appends no commitment when the total prices no cap", async () => {
    const actualProvider = jest.requireActual("../../apps/order-service/src/utils/payment-provider");
    resolveProvider.mockImplementation(actualProvider.resolveProvider);
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      status: "Paid",
      paymentMethod: "paymob",
      paymentIntentId: null,
      total: 1e308,
    });

    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    const committed = prisma.__tx.order_events.create.mock.calls
      .map(([arg]: any) => arg.data)
      .filter((data: any) => data?.kind === "refund_committed");
    expect(committed).toHaveLength(0);
  });

  // The other half of the same write: a total that cannot be priced leaves no cap, and the three
  // fields the status implies are written as nulls rather than dropped. Without this the data could
  // be a spread that omits them on this row and every case would still pass.
  it("writes the implied fields as nulls when the total prices no cap", async () => {
    const actualProvider = jest.requireActual("../../apps/order-service/src/utils/payment-provider");
    resolveProvider.mockImplementation(actualProvider.resolveProvider);
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      status: "Paid",
      paymentMethod: "paymob",
      paymentIntentId: null,
      // A hundredfold overflow: `orderTotalMinor` multiplies by a hundred, so this is Infinity.
      total: 1e308,
    });

    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(prisma.__tx.orders.updateMany).toHaveBeenCalledWith({
      // Both figures unset at once: the ordinary order that was never refunded, which is most of the
      // rows this write meets. All three clauses have to survive into the where. Two ORs spread into
      // one object leave only the second, and on this row the write would then be pinned to nothing
      // but its id - so this asserts three separate AND entries, not a rebuild of the same spreads.
      where: {
        id: ORDER_ID,
        AND: [
          { OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }] },
          { OR: [{ refundedMinor: null }, { refundedMinor: { isSet: false } }] },
          { OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] },
        ],
      },
      data: {
        refundStatus: "manual",
        refundProviderRefusedAt: null,
        refundRefusalKind: null,
        refundOwedMinor: null,
        refundOwedSource: null,
        refundSettledBaseMinor: null,
        refundNote: "The refund needs a person: this order's payment method has no provider that can send it.",
      },
    });
  });

  it("says nothing was sent, rather than that the provider answered", async () => {
    // The assertion this cut exists for. Mapping the throw onto the refusal arm gets the state right
    // and prints "The provider answered, so no money moved" about a provider that was never called,
    // so a status assertion alone would pass on a fix that trades one false record for another.
    const result = await decidePaymobRefund();

    expect(result.message).not.toMatch(/The provider answered/);
    expect(result.message).toMatch(/Nothing was asked of the payment provider/);
    expect(result.message).toMatch(/not set up for this order/);
    expect(result.message).toMatch(/a person has to send this refund/);
  });

  it("tells the admin the refund was never sent, not that the provider refused it", async () => {
    // The queue row is where an admin acts on this, and its refusal title is a false one here.
    await decidePaymobRefund();

    const notices = prisma.notifications.create.mock.calls.map((call: any[]) => call[0]?.data);
    const mine = notices.filter((data: any) => data?.title === REFUND_OUTCOME_TITLES.not_sent);
    expect(mine).toHaveLength(1);
    expect(mine[0].message).toMatch(/Nothing was asked of the payment provider/);
    expect(notices.map((data: any) => data?.title)).not.toContain(REFUND_OUTCOME_TITLES.failed);
  });

  it("records an answered no-refund as failed, and says the provider answered", async () => {
    provider(async () => ({
      provider: "stripe",
      answer: "refused",
      refusal: "failed",
      refunded: false,
      pending: false,
      message: "the card was declined",
    }));

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, code: 502, reason: "refund_failed" });
    expect(result.message).toMatch(/The refund did not go through/);
    expect(prisma.__tx.order_cases.update).toHaveBeenCalledWith({
      where: { id: "case-1" },
      data: expect.objectContaining({ refundStatus: "failed" }),
    });
    expect(prisma.__tx.case_events.create.mock.calls[0][0].data.note).toMatch(
      /The provider answered that no refund was made/,
    );
    // And an answered refusal keeps the kind the timeline already has words for.
    expect(prisma.__tx.case_events.create.mock.calls[0][0].data.kind).toBe("refund_failed");
  });

  it("records a Stripe refund answered failed as a refusal, not as an unreadable provider", async () => {
    // The seam the reviewer found: processRefund throws for a refund Stripe answered failed, and a
    // wrapper that let that throw through made the case record "the provider could not be read"
    // about a provider that had just said no. This drives the real wrapper, so both halves are
    // under test - the marker on processRefund's throw and its conversion in stripeProvider.
    const actualProvider = jest.requireActual("../../apps/order-service/src/utils/payment-provider");
    resolveProvider.mockImplementation(actualProvider.resolveProvider);
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      status: "Paid",
      paymentMethod: stripeWebhookOrderPaymentMethod(),
      paymentIntentId: "pi_checkout_fixture",
    });
    mockStripeRefundList.mockResolvedValueOnce({ data: [] });
    mockStripeRefundCreate.mockResolvedValueOnce({ id: "re_refused_fixture", status: "failed" });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, code: 502, reason: "refund_failed" });
    expect(prisma.__tx.order_cases.update).toHaveBeenCalledWith({
      where: { id: "case-1" },
      data: expect.objectContaining({ refundStatus: "failed" }),
    });
    expect(prisma.__tx.case_events.create.mock.calls[0][0].data.kind).toBe("refund_failed");
    // A retry with the same key returns the same failed refund, so the sentence has to be the
    // provider's answer rather than "decide it again".
    expect(result.message).toMatch(/The refund did not go through/);
    expect(result.message).toMatch(/a person has to send it/);
    expect(result.message).not.toMatch(/can be decided again/);
  });

  it("keeps the provider's own word when the refund came back canceled", async () => {
    // A canceled refund is a refusal like a failed one, but it is a different row: the note has to
    // carry which answer the provider gave, or the two read the same in the case log.
    const actualProvider = jest.requireActual("../../apps/order-service/src/utils/payment-provider");
    resolveProvider.mockImplementation(actualProvider.resolveProvider);
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      status: "Paid",
      paymentMethod: stripeWebhookOrderPaymentMethod(),
      paymentIntentId: "pi_checkout_fixture",
    });
    mockStripeRefundList.mockResolvedValueOnce({ data: [] });
    mockStripeRefundCreate.mockResolvedValueOnce({ id: "re_cancelled_fixture", status: "canceled" });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, code: 502, reason: "refund_failed" });
    expect(prisma.__tx.order_cases.update).toHaveBeenCalledWith({
      where: { id: "case-1" },
      data: expect.objectContaining({ refundStatus: "failed" }),
    });
    expect(prisma.__tx.case_events.create.mock.calls[0][0].data.note).toMatch(/canceled/);
  });

  it("releases the claim after the record settles, so a fault does not lock the case out", async () => {
    provider(async () => {
      throw new Error("ETIMEDOUT");
    });

    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    // The lease is extended to two minutes before the provider call, so a failure that skipped
    // the release would answer "already being processed" long after nothing was running.
    expectClaimReleased();
  });
});

describe("a decision that refunds writes one ledger row and unfreezes the order", () => {
  it("appends the refund to the order's log, with the amount and the full-or-partial fact", async () => {
    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund", reasonCode: "not_received" });
    // The columns and the ledger row were never enough: every reader that folds the log -
    // the buyer's page among them - reads money that moved from this event, so a decision
    // that wrote the columns and appended nothing left the page saying nothing came back.
    expect(prisma.__tx.order_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        orderId: ORDER_ID,
        kind: "refund_settled",
        idempotencyKey: `refund_settled:${ORDER_ID}:case-decision:case-1`,
        data: expect.objectContaining({ amountMinor: 80_00, full: true, caseId: "case-1" }),
      }),
    });
  });

  it("records a partial refund as partial in the order's log", async () => {
    // The other half of the fact the append carries. `full` decides whether the fold prints the
    // whole-order sentence or the pair of figures, so an append that hardcoded `full: true` would
    // tell a buyer their 50.00 refund was the whole 80.00 order. Nothing pinned that side: this
    // case is the one that reddens when the append stops reading the running total.
    const actualProvider = jest.requireActual("../../apps/order-service/src/utils/payment-provider");
    resolveProvider.mockImplementation(actualProvider.resolveProvider);
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      status: "Paid",
      paymentMethod: stripeWebhookOrderPaymentMethod(),
      paymentIntentId: "pi_checkout_fixture",
    });
    mockStripeRefundList.mockResolvedValueOnce({ data: [] });
    mockStripeRefundCreate.mockResolvedValueOnce({ id: "re_partial_fixture", status: "succeeded" });

    const result = await decideCase({
      caseId: "case-1",
      actorId: "admin-1",
      outcome: "partial_refund",
      amountMinor: 30_00,
      lineIds: ["line-1"],
    } as any);

    expect(result).toMatchObject({ ok: true, amountMinor: 30_00, refundStatus: "refunded" });
    expect(prisma.__tx.order_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        orderId: ORDER_ID,
        kind: "refund_settled",
        data: expect.objectContaining({ amountMinor: 30_00, full: false, caseId: "case-1" }),
      }),
    });
  });

  it("calls a decision that pays off the rest of a partly refunded order the whole order", async () => {
    // Why `full` is read off the running total and not off this decision's amount: 30.00 was
    // refunded before, this decision pays the remaining 50.00 of an 80.00 order, so the money that
    // moved is less than the order and the order is nevertheless refunded in full. An append
    // comparing its own amount with the total would call this partial and print "50.00 EGP of
    // 80.00 EGP has been refunded" over an order with nothing left to refund.
    const actualProvider = jest.requireActual("../../apps/order-service/src/utils/payment-provider");
    resolveProvider.mockImplementation(actualProvider.resolveProvider);
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      status: "Paid",
      paymentMethod: stripeWebhookOrderPaymentMethod(),
      paymentIntentId: "pi_checkout_fixture",
      refundedMinor: 30_00,
    });
    // The increment is guarded inside the transaction and reads the order there, so the running
    // total the append sees is the in-transaction figure, not the one the decision started from.
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 30_00 });
    mockStripeRefundList.mockResolvedValueOnce({ data: [] });
    mockStripeRefundCreate.mockResolvedValueOnce({ id: "re_remainder_fixture", status: "succeeded" });

    const result = await decideCase({
      caseId: "case-1",
      actorId: "admin-1",
      outcome: "partial_refund",
      amountMinor: 50_00,
      lineIds: ["line-1"],
    } as any);

    expect(result).toMatchObject({ ok: true, amountMinor: 50_00, refundStatus: "refunded" });
    expect(prisma.__tx.order_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        kind: "refund_settled",
        data: expect.objectContaining({ amountMinor: 50_00, full: true }),
      }),
    });
  });

  it("appends the refund through the transaction's own client", async () => {
    // The columns, the ledger row and the event commit together or not at all, which is what the
    // append takes the transaction handle for. Handing it the plain client would write the event
    // outside the rollback: money recorded with no case decision to answer for it.
    const orderEvents = jest.requireMock("../../apps/order-service/src/utils/order-events");
    orderEvents.recordOrderEventIn.mockClear();

    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund", reasonCode: "not_received" });

    expect(orderEvents.recordOrderEventIn).toHaveBeenCalledTimes(1);
    expect(orderEvents.recordOrderEventIn.mock.calls[0][0]).toBe(prisma.__tx);
  });

  it("fails the decision when the refund event cannot be appended, rather than recording money without it", async () => {
    // The append's claim is the order row, and a claim that matches nothing must fail the
    // decision: committing the refund with no event is the defect this append closes, one
    // layer quieter. The transaction's own writes are answered 1 here; only the event's
    // claim - the one write that carries a projection - misses.
    prisma.__tx.orders.updateMany.mockImplementation(async (args: any) =>
      args?.data?.stateProjection ? { count: 0 } : { count: 1 },
    );
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(result).toMatchObject({ ok: false, code: 409, reason: "decision_not_recorded" });
    expect(prisma.__tx.order_events.create).not.toHaveBeenCalled();
  });

  it("records the refund, the event and the release in one transaction", async () => {
    const result = await decideCase({
      caseId: "case-1",
      actorId: "admin-1",
      outcome: "full_refund",
      reasonCode: "not_received",
    });
    expect(result).toMatchObject({ ok: true, alreadyDecided: false, amountMinor: 80_00, refundStatus: "refunded" });
    // Two transactions: the decision's own, and the release attempt it asks for after that
    // one commits. The second is what makes a pair of simultaneous closes release exactly
    // once instead of none. The seller-ledger sync adds none; it bounds its chargeback
    // debits with a conditional write on one document (rows 1434, 1437).
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(prisma.__tx.case_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ kind: "decision", fromStatus: "awaiting_seller", toStatus: "decided" }),
    });
    expect(prisma.__tx.ledger_entries.create).toHaveBeenCalledTimes(1);
    expect(prisma.__tx.ledger_entries.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        orderId: ORDER_ID,
        caseId: "case-1",
        amountMinor: 80_00,
        idempotencyKey: "case-refund-case-1",
      }),
    });
    expect(prisma.__tx.orders.updateMany).toHaveBeenCalledWith({
      where: orderMarkClearWhere(ORDER_ID, "case-1"),
      data: expect.objectContaining({
        fundsFrozenAt: null,
        openCaseId: null,
        refundStatus: "refunded",
      }),
    });
    // the amount is added by the one writer, never assigned here
    expect(prisma.__tx.orders.updateMany).toHaveBeenCalledWith({
      // This pass writes the marker - the data below sets `refundSettledMinor` - and carries the
      // pin, for the reason the production comment gives: the figure it commits is priced from the
      // marker its own read took, so a marker that moved in the window makes that figure stale
      // whether or not the marker itself is written.
      where: {
        id: ORDER_ID,
        OR: [{ refundedMinor: null }, { refundedMinor: { isSet: false } }],
        // The census write pins the settled marker to the figure its own read took; this fixture's
        // row carries none, so the pin is the unset pair.
        AND: [{ OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] }],
      },
      data: { refundedMinor: 80_00, refundSettledMinor: 80_00, refundSettledAt: expect.any(Date), updatedAt: expect.any(Date)      },
    });
    // The marker is written under the decision's own claim, in one step, and the TTL arrives in
    // MILLISECONDS: 86400 seconds is 86400000 here, and that multiplication is the only thing that
    // turns the marker's day into a day. Asserted as the argument rather than as a stored value
    // because this file's redis double keeps no store.
    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining('redis.call("set", KEYS[1], ARGV[2], "PX", ARGV[3])'),
      1,
      "case-decision:case-1",
      expect.any(String),
      "decided",
      "86400000",
    );
  });

  it("tells the buyer what was refunded, so the case does not close silently", async () => {
    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(prisma.notifications.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        title: refundedCashTitle(),
        message: expect.stringContaining("A refund of 80.00 EGP was agreed for this order"),
        receiverId: "buyer-1",
        redirect_link: `/order/${ORDER_ID}`,
      }),
    });
  });

  it("writes no ledger row when the outcome moves no money", async () => {
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "no_refund" });
    expect(result).toMatchObject({ ok: true, amountMinor: 0, refundStatus: "none" });
    expect(resolveProvider).not.toHaveBeenCalled();
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
    expect(prisma.__tx.order_cases.updateMany).toHaveBeenCalledWith({
      where: decidedWriteWhere(),
      data: expect.objectContaining({ status: "decided", refundStatus: "none" }),
    });
  });

  it("refunds a reopened case under a new key, so the second decision can pay again", async () => {
    const reopenedAt = new Date("2026-03-09T10:00:00Z");
    prisma.order_cases.findUnique.mockResolvedValue({ ...openCase, status: "open", reopenedAt });
    const refunds: any[] = [];
    provider(async (request: any) => {
      refunds.push(request);
      return { provider: "stripe", refunded: true, pending: false, message: "refunded" };
    });
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(result.ok).toBe(true);
    expect(refunds[0].idempotencyKey).toBe(`case-refund-case-1-${reopenedAt.getTime()}`);
    // The write pins the generation it read as well as the status and the stamp: a
    // second reopen in the window moves reopenedAt, and this decision is not the
    // one that should land on the row it produced.
    expect(prisma.__tx.order_cases.updateMany).toHaveBeenCalledWith({
      where: decidedWriteWhere({ status: "open", reopenedAt }),
      data: expect.objectContaining({ status: "decided" }),
    });
    expect(prisma.__tx.ledger_entries.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ idempotencyKey: `case-refund-case-1-${reopenedAt.getTime()}` }),
    });
  });

  it("marks a sweep's decision as automatic and leaves the admin's name off it", async () => {
    await decideCase({
      caseId: "case-1",
      actorId: "system",
      actorType: "system",
      outcome: "full_refund",
      reasonCode: "seller_silent",
      auto: true,
    });
    expect(prisma.__tx.case_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ kind: "auto_decision", actorType: "system" }),
    });
    expect(prisma.__tx.order_cases.updateMany).toHaveBeenCalledWith({
      where: decidedWriteWhere(),
      data: expect.objectContaining({ decidedBy: null, autoDecidedAt: expect.any(Date) }),
    });
  });
});

describe("a refunding decision refuses money that already moved outside the case", () => {
  it("refuses when the order is under a bank dispute, and says why", async () => {
    // A dispute takes the money back without raising charge.amount_refunded, so
    // the amount ceiling cannot catch this: the order's own state has to.
    prisma.orders.findUnique.mockResolvedValue({ ...order, refundStatus: "disputed" });
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "order_refund_blocked" });
    expect(result.message).toContain("bank dispute");
    expect(result.message).toContain("still open");
    expect(onlyNoticeStampClaims()).toBe(true);
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("says the chargeback was lost when the loss is recorded, instead of that a bank is deciding", async () => {
    // The status still says "disputed" on a row the loss is recorded on, which is the shape the
    // close leaves when it reached the row carrying a status it does not clear. The refusal is
    // the same and the reason is the same; what was false is the sentence, and it was false on a
    // row this decision had already read as lost two branches above.
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      refundStatus: "disputed",
      chargebackLostAt: new Date("2026-12-09T10:00:00Z"),
      chargebackLostMinor: 80_00,
    });
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "order_refund_blocked" });
    expect(result.message).toContain("the loss is recorded on this order");
    expect(result.message).toContain("decide it as no refund");
    expect(result.message).not.toContain("bank dispute");
    // The one exit the suffix offers on every other blocked row is the one the hand-payout guard
    // refuses here, so this sentence does not offer it.
    expect(result.message).not.toContain("settle the payment by hand");
    expect(onlyNoticeStampClaims()).toBe(true);
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();

    // The exit the sentence names has to work, or the sentence is the second dead end in the
    // same breath. no_refund moves no money, so the refund-state block above is not reached at
    // all, and the case closes on the row shape the refusal just described.
    const closed = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "no_refund" });
    expect(closed).toMatchObject({ ok: true, alreadyDecided: false, amountMinor: 0 });
    expect(prisma.__tx.order_cases.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "decided" }) }),
    );
  });

  it("refuses a row already past the order total before any release, and logs no movement", async () => {
    // Row 3562's last clause, tested against the decideCase site (case-decision.ts:2862) and
    // finding that the premise does not reproduce there: a row whose committed figure is past the
    // total is refused by the decision gate above the release ("nothing_left"), so the release
    // arm cannot be reached with that shape through this door. What is worth pinning is the
    // boundary itself - the refusal, and no movement written on the way to it - because a case
    // that drove the arm here would have had to go around the gate to do it.
    prisma.order_cases.findUnique.mockResolvedValue({ ...openCase, decisionAmountMinor: 80_00 });
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      total: 800,
      refundedMinor: 900_00,
      refundStatus: "manual_pending",
      chargebackLostAt: new Date("2026-12-09T10:00:00Z"),
      chargebackLostMinor: 80_00,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 900_00,
      refundStatus: "manual_pending",
      refundSettledMinor: 890_00,
      chargebackLostAt: new Date("2026-12-09T10:00:00Z"),
      chargebackLostMinor: 80_00,
      stateVersion: 0,
    });
    prisma.__tx.orders.updateMany.mockResolvedValue({ count: 1 });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, code: 400, reason: "nothing_left" });
    // Nothing was released on the way to the refusal: the row's figure was not written, and the
    // log carries no movement for a decision that never happened.
    const figureWrites = prisma.__tx.orders.updateMany.mock.calls
      .map(([arg]: any) => arg?.data)
      .filter((data: any) => data && typeof data.refundedMinor === "number");
    expect(figureWrites).toHaveLength(0);
    const movements = prisma.__tx.order_events.create.mock.calls
      .map(([arg]: any) => arg.data)
      .filter((row: any) => row.kind === "refund_released" || row.kind === "refund_committed");
    expect(movements).toHaveLength(0);
  });

  it("releases the reservation a lost chargeback made pointless, and says so on the log", async () => {
    // The shape: a decision reserved 80.00 on the order and left it manual_pending, then the bank
    // returned the buyer's money and the loss was recorded. A refunding decision now closes the
    // case without a payout, so the reservation it was holding has to come back off - and the
    // order's log has to say so, or the fold goes on reporting a commitment the row no longer
    // carries. `manual_pending` is deliberately not in the guard's blocked list: it is the
    // reservation this lane writes, which is why the release arm is reachable here at all.
    // The case still carries the amount an earlier decision reserved: that figure is what the arm
    // releases, and it is the reason the arm exists - the reservation is the earlier decision's,
    // and this decision is the one that finds it pointless.
    prisma.order_cases.findUnique.mockResolvedValue({ ...openCase, decisionAmountMinor: 80_00 });
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      total: 800,
      refundedMinor: 80_00,
      refundStatus: "manual_pending",
      chargebackLostAt: new Date("2026-12-09T10:00:00Z"),
      chargebackLostMinor: 80_00,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 80_00,
      refundStatus: "manual_pending",
      chargebackLostAt: new Date("2026-12-09T10:00:00Z"),
      chargebackLostMinor: 80_00,
      stateVersion: 0,
    });
    prisma.__tx.orders.updateMany.mockResolvedValue({ count: 1 });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: true });
    // The column came off by this case's decision amount.
    const release = prisma.__tx.orders.updateMany.mock.calls
      .map(([arg]: any) => arg)
      .find((arg: any) => "refundedMinor" in (arg?.data ?? {}) && arg.data.refundedMinor === 0);
    expect(release).toBeTruthy();
    // And the movement is a fact on the log, under the decision's key, so a retried transaction
    // finds its row rather than appending a second release.
    const released = prisma.__tx.order_events.create.mock.calls
      .map(([arg]: any) => arg.data)
      .filter((row: any) => row.kind === "refund_released");
    expect(released).toHaveLength(1);
    expect(released[0]).toMatchObject({ actorType: "admin", actorId: "admin-1", data: { amountMinor: 80_00 } });
    expect(String(released[0].idempotencyKey)).toContain(":released:lost");
  });

  it("refuses a lost-chargeback close while the provider may still be holding the refund", async () => {
    // The row the settle sweep leaves when it could not read the provider: `unverified`. That is a
    // reservation state, and it is not one of the statuses the gate above refuses - so before this
    // arm the case could close on the loss, null the status, and let the refund the provider was
    // already holding settle afterwards. That settlement writes "refunded" on a row whose status the
    // close cleared, and the ledger's reversal is priced against the whole earning: one payment, two
    // debits, and the buyer paid twice as well. The reconciliation close asks the provider before it
    // records a loss; this route records the same loss, so it asks the same question in the same words.
    prisma.order_cases.findUnique.mockResolvedValue({ ...openCase, decisionAmountMinor: 80_00 });
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_live_refund",
      total: 800,
      refundedMinor: 80_00,
      refundStatus: "unverified",
      chargebackLostAt: new Date("2026-12-09T10:00:00Z"),
      chargebackLostMinor: 80_00,
    });
    mockStripeRefundList.mockResolvedValueOnce({
      data: [{ id: "re_live", status: "pending", amount: 80000 }],
    });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "provider_refund_unsettled" });
    expect(String(result.message)).toContain("still in flight at the payment provider");
    // Nothing was decided and nothing moved: the refusal is before the transaction.
    expect(prisma.__tx.order_cases.updateMany).not.toHaveBeenCalled();
    expect(prisma.__tx.order_cases.update).not.toHaveBeenCalled();
  });

  it("refuses the same close when the provider has already refunded it, and says the buyer has it twice", async () => {
    // The same state after the fact. The sentence is the reconciliation close's, because it is the
    // same situation and two vocabularies for one situation is how a person learns the wrong lesson
    // on one of the two screens.
    prisma.order_cases.findUnique.mockResolvedValue({ ...openCase, decisionAmountMinor: 80_00 });
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_settled_refund",
      total: 800,
      refundedMinor: 80_00,
      refundStatus: "unverified",
      chargebackLostAt: new Date("2026-12-09T10:00:00Z"),
      chargebackLostMinor: 80_00,
    });
    mockStripeRefundList.mockResolvedValueOnce({
      data: [{ id: "re_settled", status: "succeeded", amount: 80000 }],
    });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "provider_refund_unsettled" });
    expect(String(result.message)).toContain("the buyer has the money twice");
    expect(prisma.__tx.order_cases.updateMany).not.toHaveBeenCalled();
  });

  it("closes a hand reservation on a lost chargeback even when the provider cannot be read", async () => {
    // The state the arm above is deliberately scoped away from: `manual_pending` is the reservation
    // this lane writes, and the money never left this platform, so the provider has nothing to say
    // about it. Asking there would refuse a close over a question with no answer to give - which is
    // what an unscoped arm did, and this case is what holds the scope.
    prisma.order_cases.findUnique.mockResolvedValue({ ...openCase, decisionAmountMinor: 80_00 });
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_hand_refund",
      total: 800,
      refundedMinor: 80_00,
      refundStatus: "manual_pending",
      chargebackLostAt: new Date("2026-12-09T10:00:00Z"),
      chargebackLostMinor: 80_00,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 80_00,
      refundStatus: "manual_pending",
      chargebackLostAt: new Date("2026-12-09T10:00:00Z"),
      chargebackLostMinor: 80_00,
      stateVersion: 0,
    });
    prisma.__tx.orders.updateMany.mockResolvedValue({ count: 1 });
    // Unreadable, not absent: the arm this row must not reach.
    mockStripeRefundList.mockRejectedValue(
      Object.assign(new Error("rate limited"), { type: "StripeRateLimitError" }),
    );

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: true });
    const release = prisma.__tx.orders.updateMany.mock.calls
      .map(([arg]: any) => arg)
      .find((arg: any) => "refundedMinor" in (arg?.data ?? {}) && arg.data.refundedMinor === 0);
    expect(release).toBeTruthy();
  });

  it("refuses when a refund on the order's payment could not be attributed to an order", async () => {
    // A partial refund at the provider on a payment covering several orders moves
    // money without saying whose. Deciding a refund on top would pay twice.
    prisma.orders.findUnique.mockResolvedValue({ ...order, refundUnattributedAt: new Date() });
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "partial_refund", amountMinor: 10_00 });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "order_refund_blocked" });
    expect(result.message).toContain("could not be attributed");
  });

  it("speaks one sentence for one situation, whichever route the person arrived on", async () => {
    // One row, two doors. The row is the one both routes are written about: a cash
    // decision's reservation on the books, a marker that never counted the refund the
    // webhook could not place, and the mark set. The case row differs between the calls
    // because the two doors are reached at different moments in a case's life, which is
    // the point - the sentence must not depend on which door the person came through.
    //
    // Three order statuses, because the disagreement this replaces was not only the copy:
    // the decision path used to describe a marked row as "in a person's hands" or "already
    // being processed" whenever the status said so, and the payout route has no such ladder.
    for (const refundStatus of ["manual_pending", "manual", "pending"]) {
      const marked = {
        ...order,
        refundedMinor: 2000,
        refundSettledMinor: 0,
        refundSettledBaseMinor: 0,
        refundStatus,
        refundUnattributedAt: new Date("2026-12-09T07:00:00.000Z"),
      };
      prisma.orders.findUnique.mockResolvedValue({ ...marked });
      prisma.__tx.orders.findUnique.mockResolvedValue({ ...marked });

      prisma.order_cases.findUnique.mockResolvedValue({ ...openCase });
      const decision = await decideCase({
        caseId: "case-1",
        actorId: "admin-1",
        outcome: "partial_refund",
        amountMinor: 1000,
      });

      prisma.order_cases.findUnique.mockResolvedValue({
        ...openCase,
        refundStatus: "manual_pending",
        decisionAmountMinor: 1000,
      });
      const payout = await settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1" });

      expect(decision.ok).toBe(false);
      expect(payout.ok).toBe(false);
      // One assertion over both, not one each: two assertions is how two sentences live.
      expect((payout as any).message).toBe((decision as any).message);
    }
  });

  it("still lets an admin close a disputed case as no refund or a replacement", async () => {
    // Those move no money, so refusing them would leave the case stuck forever.
    prisma.orders.findUnique.mockResolvedValue({ ...order, refundStatus: "disputed" });

    const closed = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "no_refund" });
    expect(closed).toMatchObject({ ok: true, alreadyDecided: false, amountMinor: 0 });
    expect(prisma.__tx.orders.updateMany).toHaveBeenCalledWith({
      where: orderMarkClearWhere(ORDER_ID, "case-1"),
      data: { fundsFrozenAt: null, openCaseId: null      },
    });
  });

  it("refuses a full refund on an order a charge.refunded webhook already refunded", async () => {
    // The webhook records the amount now, so the cap refuses before any provider
    // call: the old shape asked Stripe for a refund of an exhausted charge and
    // left the order frozen behind a failed decision.
    prisma.orders.findUnique.mockResolvedValue({ ...order, refundStatus: "refunded", refundedMinor: 80_00 });
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, reason: "nothing_left" });
    expect(resolveProvider).not.toHaveBeenCalled();
  });

  it("refuses when the order says refunded and no amount was ever recorded", async () => {
    // Every refund path that records an amount also records the status, so this
    // is a full refund from a path that did not. Asking a provider to refund an
    // exhausted charge would fail the decision and strand the order behind it.
    prisma.orders.findUnique.mockResolvedValue({ ...order, refundStatus: "refunded" });
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "order_refund_blocked" });
    expect(resolveProvider).not.toHaveBeenCalled();
  });

  it("names what is left when a partial refund asks for more than that", async () => {
    // An admin who types 400 against an order with 300 left is told the number to
    // type instead. Refusing without it leaves them guessing at the cap.
    prisma.orders.findUnique.mockResolvedValue({ ...order, refundStatus: "paid", refundedMinor: 50_00 });
    const result = await decideCase({
      caseId: "case-1",
      actorId: "admin-1",
      outcome: "partial_refund",
      amountMinor: 40_00,
    });

    expect(result).toMatchObject({ ok: false, reason: "amount_above_total" });
    expect((result as any).message).toContain("30.00 EGP left");
    expect(resolveProvider).not.toHaveBeenCalled();
  });

  it("pays the rest of an order a webhook partly refunded, and refuses past the total", async () => {
    // The whole point of recording the amount: a case refunds 30 of an 80 order,
    // the charge.refunded webhook comes back for that refund and writes 30 on the
    // order, and a later decision still has 50 to pay - but no more than 50.
    prisma.orders.findUnique.mockResolvedValue({ ...order, refundStatus: "paid", refundedMinor: 30_00 });

    const rest = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(rest).toMatchObject({ ok: true, amountMinor: 50_00 });

    prisma.order_cases.findUnique.mockResolvedValue({ ...openCase });
    const beyond = await decideCase({
      caseId: "case-1",
      actorId: "admin-1",
      outcome: "partial_refund",
      amountMinor: 60_00,
    });
    expect(beyond).toMatchObject({ ok: false, reason: "amount_above_total" });
    expect(resolveProvider).toHaveBeenCalledTimes(1);
  });

  it("retries the transaction without refunding twice or writing two ledger rows", async () => {
    // The provider call sits outside the transaction, so a write conflict must
    // re-run the writes only. The refundKey is what makes a replay safe; this pins
    // that the retry neither calls the provider again nor leaves a second row.
    prisma.orders.findUnique.mockResolvedValue({ ...order, total: 800, refundStatus: "paid", refundedMinor: null });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: null });
    prisma.__tx.orders.updateMany
      .mockRejectedValueOnce(Object.assign(new Error("write conflict or a deadlock"), { code: "P2034" }))
      .mockResolvedValueOnce({ count: 1 });

    const result = await decideCase({
      caseId: "case-1",
      actorId: "admin-1",
      outcome: "partial_refund",
      amountMinor: 300_00,
      lineIds: ["line-1"],
    });

    expect(result).toMatchObject({ ok: true, amountMinor: 300_00 });
    expect(resolveProvider).toHaveBeenCalledTimes(1);
    // The retried decision transaction and the post-commit release attempt that follows the
    // one that won. The seller-ledger sync adds none; it bounds its chargeback debits with a
    // conditional write on one document (rows 1434, 1437).
    expect(prisma.$transaction).toHaveBeenCalledTimes(3);
    expect(prisma.__tx.ledger_entries.create).toHaveBeenCalledTimes(1);
    expect(prisma.__tx.ledger_entries.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ idempotencyKey: "case-refund-case-1", amountMinor: 300_00 }),
    });
  });

  it("adds to what a clear recorded while the refund was in flight, instead of erasing it", async () => {
    // The reviewer's reproduction: the decision reads 200.00 before the provider
    // call, a manual clear commits 100.00 during the card refund, and the decision
    // must record 200 + 100 + 300. Assigning what it computed from the stale read
    // recorded 500.00 when 600.00 had gone back, and the missing 100.00 became
    // payable again.
    prisma.orders.findUnique.mockResolvedValue({ ...order, total: 800, refundStatus: "paid", refundedMinor: 200_00 });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 300_00 });

    const result = await decideCase({
      caseId: "case-1",
      actorId: "admin-1",
      outcome: "partial_refund",
      amountMinor: 300_00,
      lineIds: ["line-1"],
    });

    expect(result).toMatchObject({ ok: true, amountMinor: 300_00 });
    expect(prisma.__tx.orders.updateMany).toHaveBeenCalledWith({
      where: {
        id: ORDER_ID,
        refundedMinor: 300_00,
        // The census write also pins the settled marker to the figure its own read took; this
        // fixture's row carries none, so the pin is the unset pair.
        AND: [{ OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] }],
      },
      data: { refundedMinor: { increment: 300_00 }, refundSettledMinor: 300_00, refundSettledAt: expect.any(Date), updatedAt: expect.any(Date)      },
    });
    // and the number it computed before the provider call was never assigned
    const assigned = prisma.__tx.orders.update.mock.calls.map((c: any) => c[0].data);
    expect(assigned.some((d: any) => "refundedMinor" in d)).toBe(false);
  });

  it("records both of two decisions racing on one order, each guarded on what it read", async () => {
    prisma.orders.findUnique.mockResolvedValue({ ...order, total: 800, refundStatus: "paid", refundedMinor: null });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: null });
    const first = await decideCase({
      caseId: "case-1",
      actorId: "admin-1",
      outcome: "partial_refund",
      amountMinor: 300_00,
      lineIds: ["line-1"],
    });
    expect(first).toMatchObject({ ok: true });

    // the second case read the order's money before the first one's write landed - the lag this
    // case is about. The version is not lagged with it: the row it reads is the row the first
    // append moved, so its own append takes the next number rather than duplicating the first's.
    prisma.order_cases.findUnique.mockResolvedValue({ ...openCase, id: "case-2" });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 300_00, stateVersion: 1 });
    const second = await decideCase({
      caseId: "case-2",
      actorId: "admin-1",
      outcome: "partial_refund",
      amountMinor: 300_00,
      lineIds: ["line-1"],
    });

    expect(second).toMatchObject({ ok: true });
    const lastReservation = [...prisma.__tx.orders.updateMany.mock.calls]
      .filter(([arg]: any) => "refundedMinor" in (arg?.data ?? {}))
      .pop();
    expect(lastReservation?.[0]).toEqual({
      where: {
        id: ORDER_ID,
        refundedMinor: 300_00,
        // The census write also pins the settled marker to the figure its own read took; this
        // fixture's row carries none, so the pin is the unset pair.
        AND: [{ OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] }],
      },
      data: { refundedMinor: { increment: 300_00 }, refundSettledMinor: 300_00, refundSettledAt: expect.any(Date), updatedAt: expect.any(Date) },
    });
  });

  it("records a refund that lands past the total, and stops the column at the total", async () => {
    // A race can let a decision past the pre-provider check. Refusing to record it
    // would leave real money off the books and payable again, so it is recorded - but
    // the column stops at the total: `refundedMinor` means money returned against this
    // order's value, and money past the total is not that. The excess is real and is
    // named where a person reads it, the warning and the `refund_over_total` case event
    // asserted below. A column above the total is also the one state the raise cannot
    // reconcile, because its append is bounded by the total and the column is not.
    // the pre-provider read still showed room; the clear that landed during the
    // refund is what takes the order past its total
    prisma.orders.findUnique.mockResolvedValue({ ...order, total: 800, refundStatus: "paid", refundedMinor: 200_00 });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 600_00 });

    const result = await decideCase({
      caseId: "case-1",
      actorId: "admin-1",
      outcome: "partial_refund",
      amountMinor: 300_00,
      lineIds: ["line-1"],
    });

    expect(result).toMatchObject({ ok: true, amountMinor: 300_00 });
    expect(prisma.__tx.orders.updateMany).toHaveBeenCalledWith({
      where: {
        id: ORDER_ID,
        refundedMinor: 600_00,
        // The census write also pins the settled marker to the figure its own read took; this
        // fixture's row carries none, so the pin is the unset pair.
        AND: [{ OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] }],
      },
      // 600.00 already on the column, 800.00 order, 300.00 refund: the room is 200.00.
      data: { refundedMinor: { increment: 200_00 }, refundSettledMinor: 300_00, refundSettledAt: expect.any(Date), updatedAt: expect.any(Date) },
    });

    // The event a person reads has to demonstrate the claim it makes. It printed the column, which
    // on a capped write IS the order's total - "80000 minor units is recorded against an order worth
    // 80000" - so the sentence said the order went past its total and the figure beside it said it
    // did not. The figures that do are the commitment the decision called for and how much of it is
    // past the order's value.
    const overTotalNote = prisma.__tx.case_events.create.mock.calls
      .map(([args]: any[]) => args?.data)
      .find((data: any) => data?.kind === "refund_over_total");
    expect(overTotalNote).toBeTruthy();
    // The money that moved, not the excess: the amount is the refund this decision made.
    expect(overTotalNote.amountMinor).toBe(300_00);
    expect(String(overTotalNote.note)).toContain("called for 30000 minor units");
    expect(String(overTotalNote.note)).toContain("10000 of it is money that went back past the order's value");

    // The excess is not lost: it is the overshoot the main path names for a person, carrying the
    // figure that moved rather than the figure the column could take.
    const overTotal = prisma.__tx.case_events.create.mock.calls
      .map(([args]: any[]) => args?.data)
      .find((data: any) => data?.kind === "refund_over_total");
    expect(overTotal).toBeTruthy();
    expect(overTotal.amountMinor).toBe(300_00);
  });

  it("lets a reopened case refund what is left of a partly refunded order", async () => {
    // The case refunded 30 of 80 and left refundStatus "refunded". Reopening it
    // must be able to pay the remaining 50: the guard must not steal the cap's job.
    prisma.orders.findUnique.mockResolvedValue({ ...order, refundStatus: "refunded", refundedMinor: 30_00 });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 30_00 });
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: true, amountMinor: 50_00, refundStatus: "refunded" });
    // the amount is an increment guarded on what the transaction read
    expect(prisma.__tx.orders.updateMany).toHaveBeenCalledWith({
      where: {
        id: ORDER_ID,
        refundedMinor: 30_00,
        // The census write also pins the settled marker to the figure its own read took; this
        // fixture's row carries none, so the pin is the unset pair.
        AND: [{ OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] }],
      },
      data: { refundedMinor: { increment: 50_00 }, refundSettledMinor: 50_00, refundSettledAt: expect.any(Date), updatedAt: expect.any(Date)      },
    });
    expect(prisma.__tx.orders.updateMany).toHaveBeenCalledWith({
      where: orderMarkClearWhere(ORDER_ID, "case-1"),
      data: expect.objectContaining({ refundStatus: "refunded" }),
    });
  });
});

describe("the freeze has one writer", () => {
  it("writes the order and the case together", async () => {
    prisma.__tx.orders.updateMany.mockImplementation(orderWriteCount(1));
    await setFundsFrozen({ orderId: ORDER_ID, caseId: "case-1", frozen: true });
    expect(prisma.__tx.order_cases.update).toHaveBeenCalledWith({
      where: { id: "case-1" },
      data: expect.objectContaining({ fundsFrozenAt: expect.any(Date), fundsReleasedAt: null }),
    });
    // The order's mark is taken through the claim: only while unset or this case's,
    // and only on an order that can still carry a case (row 1470) - a cancel that
    // landed first leaves an order no case may take the money of.
    expect(prisma.__tx.orders.updateMany).toHaveBeenCalledWith({
      where: {
        ...orderMarkClearWhere(ORDER_ID, "case-1"),
        AND: [
          { status: { not: "Cancelled" } },
          {
            OR: [
              { refundStatus: null },
              { refundStatus: { isSet: false } },
              { refundStatus: { not: "pending" } },
            ],
          },
        ],
      },
      data: expect.objectContaining({ fundsFrozenAt: expect.any(Date), openCaseId: "case-1" }),
    });
  });

  it("refuses to take a mark that another case holds", async () => {
    // The unguarded write this replaces overwrote openCaseId, leaving two open
    // cases on one order (row B, found reviewing 573). The throw is what rolls the
    // case write back inside the caller's transaction; this mock does not model that.
    prisma.__tx.orders.updateMany.mockImplementation(orderWriteCount(0));
    await expect(setFundsFrozen({ orderId: ORDER_ID, caseId: "case-1", frozen: true })).rejects.toMatchObject({
      code: "CASE_ORDER_HELD",
    });
  });

  it("clears both when the freeze is released, each write guarded on what it clears", async () => {
    // The release is pinned on the case being past its open life and on the order's
    // mark still being this case's. The unguarded pair this replaces cleared an
    // order's mark after a reopen had landed (row A, found reviewing 573).
    prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 1 });
    prisma.__tx.orders.updateMany.mockImplementation(orderWriteCount(1));
    await expect(setFundsFrozen({ orderId: ORDER_ID, caseId: "case-1", frozen: false })).resolves.toBe(true);
    expect(prisma.__tx.order_cases.updateMany).toHaveBeenCalledWith({
      where: {
        id: "case-1",
        OR: [{ status: { notIn: ["open", "awaiting_seller"] } }, { decidedAt: { not: null } }],
      },
      data: { fundsReleasedAt: expect.any(Date) },
    });
    expect(prisma.__tx.orders.updateMany).toHaveBeenCalledWith({
      where: orderMarkClearWhere(ORDER_ID, "case-1"),
      data: { fundsFrozenAt: null, openCaseId: null      },
    });
  });

  it("leaves the order's mark alone when the case is open again", async () => {
    prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 0 });
    await expect(setFundsFrozen({ orderId: ORDER_ID, caseId: "case-1", frozen: false })).resolves.toBe(false);
    // The order is untouched, not merely untouched by the clearing write.
    expect(prisma.__tx.orders.updateMany).not.toHaveBeenCalled();
    expect(prisma.__tx.orders.update).not.toHaveBeenCalled();
  });
});

// The case is between the buyer and the seller, so both hear the decision. The
// seller used to learn about a refund on their order by finding it in their
// balance, with no sentence saying why.
describe("the seller hears the decision too", () => {
  it("tells the buyer and the seller, each in their own words", async () => {
    prisma.order_cases.findUnique.mockResolvedValue({ ...openCase, shopId: "shop-1" });
    prisma.shops.findUnique.mockResolvedValue({ sellerId: "seller-1" });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: true });
    const notices = prisma.notifications.create.mock.calls.map((call: any[]) => call[0].data);
    expect(notices.map((notice: any) => notice.receiverId)).toEqual(["buyer-1", "seller-1"]);
    // The seller is not told to watch their statement: the money is the buyer's.
    expect(notices[1].message).toContain("A refund of 80.00 EGP was agreed for order");
    expect(notices[1].message).toContain("No action is needed from you");
    expect(notices[1].redirect_link).toBe("/dashboard/orders");
  });

  it("records the decision even when the shop cannot be read", async () => {
    prisma.order_cases.findUnique.mockResolvedValue({ ...openCase, shopId: "shop-1" });
    prisma.shops.findUnique.mockRejectedValue(new Error("mongo is down"));

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    // A notice that cannot be written must not turn a recorded decision into an
    // error an admin would retry.
    expect(result).toMatchObject({ ok: true });
    expect(prisma.notifications.create.mock.calls.map((call: any[]) => call[0].data.receiverId)).toEqual(["buyer-1"]);
  });
});

describe("the claim is re-checked and extended before the provider is called", () => {
  // The TTL is the hole this closes: a claim that expires during the provider call
  // lets a second decision take it, and both refund under the same key - one ledger
  // row, two payments, and nothing in the ledger to show it.

  it("extends the claim for the provider call, from the constant coupled to the timeout", async () => {
    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    const extendCall = redis.eval.mock.calls.find(([script]: any[]) => String(script).includes("pexpire"));
    expect(extendCall).toBeTruthy();
    // Two minutes, and the value is asserted rather than the symbol so a change to
    // the constant has to be a deliberate one.
    expect(extendCall![4]).toBe("120000");
  });

  it("stops before the provider when the claim is no longer ours", async () => {
    const refund = jest.fn(async () => ({ provider: "stripe", refunded: true, pending: false, message: "refunded" }));
    provider(refund);
    redis.eval.mockResolvedValue(0);

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, reason: "decision_in_progress" });
    // Resolving the provider is not calling it: no money moved.
    expect(refund).not.toHaveBeenCalled();
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
    expect(onlyNoticeStampClaims()).toBe(true);
  });

  it("stops before the provider when the claim cannot be extended", async () => {
    // Ours now, but the expiry would not move - the same risk as losing it.
    const refund = jest.fn(async () => ({ provider: "stripe", refunded: true, pending: false, message: "refunded" }));
    provider(refund);
    redis.eval.mockImplementation(async (script: string) =>
      String(script).includes("pexpire") ? 0 : 1,
    );

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, reason: "decision_in_progress" });
    expect(refund).not.toHaveBeenCalled();
  });

  it("stops before the provider when Redis cannot answer", async () => {
    const refund = jest.fn(async () => ({ provider: "stripe", refunded: true, pending: false, message: "refunded" }));
    provider(refund);
    redis.eval.mockRejectedValue(new Error("redis down"));

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, reason: "decision_in_progress" });
    expect(refund).not.toHaveBeenCalled();
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
  });
});

describe("the decision clears the order's mark only while it is still this case's", () => {
  // The order's row, answered by the where it is given. A stub that returns count 1
  // regardless would pass for an unguarded write as readily as for a pinned one,
  // which is how the first version of this test passed while pinning a field the
  // case row does not have.
  const orderStore = (row: Record<string, any>) => {
    prisma.__tx.orders.updateMany.mockImplementation(async (arg: any) => {
      if (arg?.where?.id !== row.id) return { count: 0 };
      // The decision's own touch of the row carries the id alone: it is the write a cancel
      // collides with, so it matches any row that is there and writes what it was given.
      if (!arg?.where?.OR) {
        Object.assign(row, arg.data);
        return { count: 1 };
      }
      const arms: any[] = arg?.where?.OR ?? [];
      const marked = arms.some((arm: any) => {
        if ("openCaseId" in arm) return arm.openCaseId === row.openCaseId;
        // unset("openCaseId"): null, or absent.
        return (arm?.OR ?? []).some((inner: any) => {
          if (inner?.openCaseId === null) return row.openCaseId === null || row.openCaseId === undefined;
          if (inner?.openCaseId?.isSet === false) return row.openCaseId === undefined;
          return false;
        });
      });
      if (!marked) return { count: 0 };
      Object.assign(row, arg.data);
      return { count: 1 };
    });
    return row;
  };
  const frozen = new Date("2026-03-01T00:00:00Z");

  it("pins the order's own mark, and clears it while it still holds this case", async () => {
    const row = orderStore({ id: ORDER_ID, openCaseId: "case-1", fundsFrozenAt: frozen });

    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "no_refund" });

    // orders.openCaseId, written by setFundsFrozen as the case's id - not a field on
    // the case row, which is where an empty guard came from once already.
    expect(prisma.__tx.orders.updateMany).toHaveBeenCalledWith({
      where: orderMarkClearWhere(ORDER_ID, "case-1"),
      data: { fundsFrozenAt: null, openCaseId: null      },
    });
    expect(row.openCaseId).toBeNull();
    expect(row.fundsFrozenAt).toBeNull();

    // And nothing on this path writes a refund field. The block this change
    // removes cleared refundStatus, refundOwedMinor and refundNote here, and a
    // broad clear that comes back must fail on this, not pass because the mark
    // write it is hiding behind looks right.
    const refundFieldWrites = prisma.__tx.orders.updateMany.mock.calls.filter(
      (call: any[]) => {
        const data = call?.[0]?.data ?? {};
        return (
          "refundStatus" in data ||
          "refundOwedMinor" in data ||
          "refundNote" in data
        );
      },
    );
    expect(refundFieldWrites).toEqual([]);
  });

  it("leaves a mark that belongs to another case alone", async () => {
    // The order's mark moved to another case between the decision's read and this
    // write, which is the interleaving the pin is for.
    const row = orderStore({ id: ORDER_ID, openCaseId: "case-2", fundsFrozenAt: frozen });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "no_refund" });

    expect(result).toMatchObject({ ok: true });
    expect(row.openCaseId).toBe("case-2");
    expect(row.fundsFrozenAt).toEqual(frozen);
  });

  it("still clears an order that carries no mark, so an older case does not leave it frozen", async () => {
    // A case opened before the order claim existed: fundsFrozenAt set, no openCaseId.
    const row = orderStore({ id: ORDER_ID, fundsFrozenAt: frozen });

    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "no_refund" });

    expect(row.fundsFrozenAt).toBeNull();
  });
});

// What a transaction leaves behind when one of its writes cannot find its row.
//
// Both case transactions write the money first and the order last, and both were
// reachable with the order write matching nothing: the settle's guarded updateMany
// discarded its count, and the decide's id-only update relies on Prisma's P2025 to
// abort. These cases run the transaction against a double that only hands back the
// writes the callback resolved with - a real transaction discards them when it
// throws, so a double that recorded them unconditionally would pass on the broken
// code and prove nothing.
const rolledBackTransaction = () => {
  const committed: string[] = [];
  prisma.$transaction.mockImplementation(async (fn: any) => {
    const staged: string[] = [];
    const stage = (name: string, call: any) =>
      jest.fn(async (...args: any[]) => {
        staged.push(name);
        return call(...args);
      });
    const inner: any = {
      order_cases: {
        update: stage("order_cases.update", prisma.__tx.order_cases.update),
        // The settle asks whether another case still holds money on this order, through the
        // both-types reader. No other case here, which is the shape every one of these
        // fixtures is in - an empty store, answered by the same double the rest of the file uses.
        aggregateRaw: prisma.__tx.order_cases.aggregateRaw,
      },
      orders: {
        findUnique: (...args: any[]) => prisma.__tx.orders.findUnique(...args),
        update: stage("orders.update", prisma.__tx.orders.update),
        updateMany: jest.fn(async (args: any) => {
          const result = await prisma.__tx.orders.updateMany(args);
          if (result?.count === 1) staged.push("orders.updateMany");
          return result;
        }),
      },
      case_events: { create: stage("case_events.create", prisma.__tx.case_events.create) },
      // The settle appends its `refund_settled` to the ORDER's log too (row 2657), so the staged
      // transaction has to carry the writer's models and the version mover.
      order_events: {
        findMany: (...args: any[]) => prisma.__tx.order_events.findMany(...args),
        findUnique: (...args: any[]) => prisma.__tx.order_events.findUnique(...args),
        create: stage("order_events.create", prisma.__tx.order_events.create),
      },
      $runCommandRaw: (...args: any[]) => prisma.__tx.$runCommandRaw(...args),
      ledger_entries: { create: stage("ledger_entries.create", prisma.__tx.ledger_entries.create) },
    };
    const result = await fn(asTransactionHandle(inner));
    committed.push(...staged);
    return result;
  });
  return committed;
};

describe("a transaction whose order write matches nothing", () => {
  it("rolls the settlement back with the order write, ledger row and case status included", async () => {
    // The case and the order were both read and answered for; the order row is then
    // gone by the time the transaction runs. Without the count read the ledger row
    // and the case status are written anyway: a hand payout recorded with no order
    // carrying it, and a case that reads as settled.
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "decided",
      decidedAt: new Date(),
      refundStatus: "manual_pending",
      decisionAmountMinor: 80_00,
      refundKey: "case-refund-case-1",
      reopenedAt: null,
    });
    prisma.orders.findUnique.mockResolvedValue({ ...order, total: 800, refundedMinor: 80_00 });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 80_00 });
    prisma.__tx.orders.updateMany.mockImplementation(orderWriteCount(0));
    const committed = rolledBackTransaction();

    await expect(
      settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1" }),
    ).rejects.toThrow(/no longer in the state the case recorded/i);

    // The writes were attempted, in order, and none of them survived the abort.
    expect(prisma.__tx.ledger_entries.create).toHaveBeenCalled();
    expect(prisma.__tx.order_cases.update).toHaveBeenCalled();
    expect(committed).toEqual([]);
  });

  it("records no decision around an order that is not there", async () => {
    // The decide transaction's order write is guarded on its count on this base. A
    // zero match means the row moved or was deleted out of band, and by then the
    // provider has already refunded, so a decision recorded around a missing order
    // is money gone with nothing to attach it to. The write is identified by the
    // field only it sets, so the refundedMinor increment beside it still succeeds.
    prisma.__tx.orders.updateMany.mockImplementation(async (args: any) =>
      args?.data && "openCaseId" in args.data ? { count: 0 } : { count: 1 },
    );
    const committed = rolledBackTransaction();

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "decision_not_recorded" });
    // Nothing survived the abort: no case write, no case event, no ledger row.
    expect(committed).toEqual([]);
  });

  it("commits every write when the count comes back 1", async () => {
    // The control. The same double, the same transaction, one row matched: the
    // rollback case above is only evidence if this one passes with it, and a
    // double pinned to a single answer could not tell the two apart - which is how
    // the discarded count stayed invisible in the first place.
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "decided",
      decidedAt: new Date(),
      refundStatus: "manual_pending",
      decisionAmountMinor: 80_00,
      refundKey: "case-refund-case-1",
      reopenedAt: null,
    });
    prisma.orders.findUnique.mockResolvedValue({ ...order, total: 800, refundedMinor: 80_00 });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 80_00 });
    prisma.__tx.orders.updateMany.mockImplementation(orderWriteCount(1));
    const committed = rolledBackTransaction();

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1" });

    expect(result).toEqual({ ok: true });
    expect(committed).toEqual([
      "ledger_entries.create",
      "order_cases.update",
      // The stamp clear, then the status write it gates: the clear is its own
      // compare-and-set so a settle cannot re-arm the notice for the next entry.
      "orders.updateMany",
      "orders.updateMany",
      "case_events.create",
      // And the order's own log, in the same transaction (row 2657): the projection write the
      // event's seq is taken from, then the append itself.
      "orders.updateMany",
      "order_events.create",
    ]);
  });
});

describe("a case whose refund the provider paid first", () => {
  const settledCase = {
    ...openCase,
    status: "decided",
    decidedAt: new Date(),
    refundStatus: "manual_pending",
    decisionAmountMinor: 80_00,
    refundKey: "case-refund-case-1",
    reopenedAt: null,
  };

  it("closes as the provider's refund on a card order, without asking the provider again", async () => {
    // The settle route now reads the provider before it records a payout. On a row that already
    // reads `refunded` the provider has paid, and this file's arm closes the case on that. A read
    // placed above that arm would answer "a refund exists" and refuse the very close it exists to
    // perform - and its sentence would send the person to the close it had just blocked.
    prisma.order_cases.findUnique.mockResolvedValue({ ...settledCase });
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      total: 800,
      refundedMinor: 80_00,
      refundStatus: "refunded",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_provider_paid",
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 80_00, refundStatus: "refunded" });

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });

    expect(result).toMatchObject({ ok: true, closedWithoutPayout: "provider_refund" });
    // Not read at all: the row's own status already answered the question the read asks.
    expect(mockStripeRefundList).not.toHaveBeenCalled();
  });

  it("reads the dispute before the provider on a disputed order that also has a refund", async () => {
    // Both facts are true and they are not equal: the dispute is the cause and it has a next step
    // the person can take (the bank decides, and a won dispute makes the refund payable again),
    // while "the provider holds a refund" is the effect. The dispute sentence speaks first.
    prisma.order_cases.findUnique.mockResolvedValue({ ...settledCase, refundStatus: "manual_pending" });
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      total: 800,
      refundedMinor: 0,
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_disputed_with_refund",
      needsReconciliationAt: new Date(),
      reconciliationKind: "dispute",
      reconciliationReason: "charge.dispute.created",
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 0, refundStatus: "disputed" });

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "chargeback_dispute" });
  });

  it("closes the case as settled by the provider instead of leaving it unsettleable", async () => {
    // The sequence this exists for. A case decides a hand refund and the provider
    // call errors after Stripe accepted it, so the order is manual_pending with the
    // agreed amount. That refund then succeeds, and charge.refunded closes the order
    // as refunded over the case - which is right, the money is back. A person
    // opening the case afterwards finds the row moved: without this branch the
    // guarded write matches nothing, the throw rolls the settlement back, and the
    // case can never be settled, because the order will not be manual_pending again.
    //
    // Two of the steps are driven where they live rather than here: the decision is
    // decideCase's own case below this file's provider tests, and the webhook's write
    // over a case's row is pinned in tests/unit/stripe-refund-event.spec.ts ("does
    // take a case's row once the provider has actually settled the refund"). This
    // case starts from the row state those two leave behind.
    prisma.order_cases.findUnique.mockResolvedValue({ ...settledCase });
    prisma.orders.findUnique.mockResolvedValue({ ...order, total: 800, refundedMinor: 80_00 });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 80_00, refundStatus: "refunded" });

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });

    expect(result).toEqual({ ok: true, closedWithoutPayout: "provider_refund" });
    const caseWrite = prisma.__tx.order_cases.update.mock.calls[0][0];
    expect(caseWrite.data.refundStatus).toBe("manual_settled");
    expect(String(caseWrite.data.refundReference)).toMatch(/paid by the payment provider/i);
    // A provider-paid close is not the chargeback close: no reason is recorded, so the card
    // keeps its no-amount sentence instead of explaining a chargeback that did not happen.
    expect(caseWrite.data.refundCloseReason).toBeNull();
    // Nothing was paid by hand, so there is no payout to record and no guarded
    // write to make.
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
    expect(prisma.__tx.orders.updateMany).not.toHaveBeenCalled();
    const event = prisma.__tx.case_events.create.mock.calls[0][0];
    expect(event.data.kind).toBe("refund_settled");
    expect(String(event.data.note)).toMatch(/provider had already paid/i);
  });

  it.each([
    [false, "provider_refund"],
    [true, "hand_payout_recorded"],
  ])("returns the recorded close reason on reload (earlier hand payout: %s)", async (paidByHand, reason) => {
    const { getCase, settleRefund } = require("../../apps/order-service/src/controllers/order/cases");
    let storedCase = { ...settledCase, status: "closed" };
    const storedEvents: Array<{ caseId: string; kind: string; reasonCode?: string }> = [];
    prisma.order_cases.findUnique.mockImplementationOnce(async () => storedCase);
    prisma.order_cases.aggregateRaw.mockResolvedValueOnce([{ _id: { $oid: storedCase.id } }]);
    prisma.order_cases.findFirst.mockImplementationOnce(async () => storedCase);
    prisma.orders.findUnique.mockResolvedValue({ ...order, refundedMinor: 80_00, refundStatus: "refunded" });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 80_00, refundStatus: "refunded" });
    prisma.__tx.ledger_entries.findFirst.mockResolvedValueOnce(paidByHand ? { id: "ledger-earlier" } : null);
    prisma.__tx.order_cases.update.mockImplementationOnce(async ({ data }: any) => {
      storedCase = { ...storedCase, ...data };
      return storedCase;
    });
    prisma.__tx.case_events.create.mockImplementationOnce(async ({ data }: any) => {
      storedEvents.push({ ...data });
      return data;
    });
    prisma.case_events.findMany.mockImplementationOnce(async ({ where }: any) =>
      storedEvents.filter((event) => event.caseId === where.caseId),
    );
    const newResponse = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() });
    const user = { id: "admin-1", role: "admin" };
    const close = newResponse();
    await settleRefund({ params: { id: storedCase.id }, user }, close);
    expect(close.status).toHaveBeenCalledWith(200);
    expect(close.json).toHaveBeenCalledWith({ settled: true, closedWithoutPayout: reason });
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
    expect(prisma.__tx.orders.updateMany).not.toHaveBeenCalled();

    const read = newResponse();
    const next = jest.fn();
    await getCase({ params: { orderId: storedCase.orderId }, user }, read, next);
    expect(next).not.toHaveBeenCalled();
    expect(read.status).toHaveBeenCalledWith(200);
    expect(read.json).toHaveBeenCalledWith(expect.objectContaining({
      case: expect.objectContaining({ refundStatus: "manual_settled" }),
      events: [expect.objectContaining({ kind: "refund_settled", reasonCode: reason })],
    }));
  });

  it("keys the reference rule on the money, not on reaching the payout branch (row 1442)", () => {
    // The guard is only correct today because every close above it returns, and because
    // caseHandRefundPrice answers "owed" only with a positive owedMinor. That is an
    // invariant of the code above the line, not a condition stated at it: a fifth kind of
    // price, or a close that starts falling through, would make an unconditional guard
    // refuse a row that pays nobody - the made-up-reference failure the shared module
    // exists to prevent. So the condition names the money.
    const source = require("fs").readFileSync(
      require("path").join(__dirname, "../../apps/order-service/src/utils/case-decision.ts"),
      "utf8",
    );
    expect(source).toContain("if (payoutMinor > 0 && !reference) {");
    expect(source).not.toContain("if (!reference) {");
  });

  it("prints the reference trimmed in the close that pays nobody, and never prints empty brackets", async () => {
    // Row 1442, review round. These closes wrote the raw input into their sentence, so a
    // field of spaces printed as "()" in the note a person reads months later - a note
    // that says a reference exists and then shows nothing.
    const closeWith = async (reference: string) => {
      prisma.__tx.order_cases.update.mockClear();
      prisma.order_cases.findUnique.mockResolvedValue({ ...settledCase });
      prisma.orders.findUnique.mockResolvedValue({ ...order, total: 800, refundedMinor: 80_00 });
      prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 80_00, refundStatus: "refunded" });
      const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference });
      expect(result).toEqual({ ok: true, closedWithoutPayout: "provider_refund" });
      return String(prisma.__tx.order_cases.update.mock.calls[0][0].data.refundReference);
    };

    expect(await closeWith("   ")).toBe("paid by the payment provider, not by hand");
    expect(await closeWith("  VC-1  ")).toBe("paid by the payment provider, not by hand (VC-1)");
  });

  it("still refuses when the order moved to any other state", async () => {
    // The branch is narrow on purpose: only "refunded" closes the case without a
    // settlement. Anything else keeps the throw, so a row that vanished or was moved
    // by another writer is still an error and still rolls back.
    prisma.order_cases.findUnique.mockResolvedValue({ ...settledCase });
    prisma.orders.findUnique.mockResolvedValue({ ...order, total: 800, refundedMinor: 80_00 });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 80_00, refundStatus: "pending" });
    prisma.__tx.orders.updateMany.mockImplementation(orderWriteCount(0));

    await expect(
      settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1" }),
    ).rejects.toThrow(/no longer in the state the case recorded/i);

    expect(prisma.__tx.order_cases.update).toHaveBeenCalled();
    expect(prisma.__tx.ledger_entries.create).toHaveBeenCalled();
  });

  it("refuses a second case as already paid when another case on the order was settled by hand", async () => {
    // The ledger row names the order, not the case it paid, so with a settled case
    // already on this order it cannot say which case that transfer paid. Closing this
    // one as "already paid" would record one transfer against two cases; a person is
    // asked instead. No amount comparison: a guess that balances is worse than none.
    prisma.order_cases.findUnique.mockResolvedValue({ ...settledCase });
    prisma.orders.findUnique.mockResolvedValue({ ...order, total: 800, refundedMinor: 80_00 });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 80_00, refundStatus: "refunded" });
    prisma.__tx.ledger_entries.findFirst.mockResolvedValue({ id: "ledger-earlier" });
    // A case on this order already carries the hand-settled marker, which is the only thing
    // this refusal asks about.
    prisma.__tx.order_cases.aggregateRaw.mockImplementationOnce(
      caseRowsAggregateRaw([{ id: "case-2", orderId: ORDER_ID, status: "decided", refundStatus: "manual_settled" }])
    );

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "hand_payout_second_case" });
    expect(String((result as any).message)).toMatch(/already has a case settled with a hand payout/i);
    expect(prisma.__tx.order_cases.update).not.toHaveBeenCalled();
    expect(prisma.__tx.case_events.create).not.toHaveBeenCalled();
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
    prisma.__tx.order_cases.aggregateRaw.mockImplementation(caseRowsAggregateRaw([]));
    prisma.__tx.ledger_entries.findFirst.mockResolvedValue(null);
  });

  it("says a hand payout had already been recorded when the ledger shows one", async () => {
    // "refunded" alone does not say who paid. A hand payout writes its ledger row and
    // moves the order to "refunded" in the same transaction, so the row is what
    // separates "a person paid this once" from "the provider paid it". Reading the
    // status alone told a seller the provider had paid a refund that a person paid.
    prisma.order_cases.findUnique.mockResolvedValue({ ...settledCase });
    prisma.orders.findUnique.mockResolvedValue({ ...order, total: 800, refundedMinor: 80_00 });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 80_00, refundStatus: "refunded" });
    prisma.__tx.ledger_entries.findFirst.mockResolvedValue({ id: "ledger-earlier" });

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });

    expect(result).toEqual({ ok: true, closedWithoutPayout: "hand_payout_recorded" });
    // The seller's own COD settlement is on the seller account, so the read has to be
    // the platform one or every cash order would read as paid by hand.
    expect(prisma.__tx.ledger_entries.findFirst).toHaveBeenCalledWith({
      where: { orderId: ORDER_ID, account: "platform", entryType: "cod_settlement", direction: "debit" },
      select: { id: true },
    });
    const caseWrite = prisma.__tx.order_cases.update.mock.calls[0][0];
    expect(caseWrite.data.refundStatus).toBe("manual_settled");
    expect(String(caseWrite.data.refundReference)).toMatch(/hand payout had already been recorded/i);
    expect(caseWrite.data.refundCloseReason).toBeNull();
    expect(String(caseWrite.data.refundReference)).not.toMatch(/payment provider/i);
    // No second payout row: this settlement paid nothing.
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
    const event = prisma.__tx.case_events.create.mock.calls[0][0];
    expect(String(event.data.note)).toMatch(/not paid twice/i);
    expect(String(event.data.note)).not.toMatch(/provider had already paid/i);
    prisma.__tx.ledger_entries.findFirst.mockResolvedValue(null);
  });
});

describe("a case whose payment a chargeback took back", () => {
  const disputedCase = {
    ...openCase,
    status: "decided",
    decidedAt: new Date(),
    refundStatus: "manual_pending",
    decisionAmountMinor: 80_00,
    refundKey: "case-refund-case-1",
    reopenedAt: null,
  };

  it("refuses instead of closing, and names the dispute rather than a remainder", async () => {
    // "disputed" is written when the dispute OPENS, not when it is lost, so at that
    // point nobody knows whether the money is gone. Closing the case on it recorded a
    // closure over a payment that may still be owed; this refuses instead. A won
    // dispute clears the stamp and the refund is payable again on this path.
    //
    // The refusal is ordered ahead of the reservation check below it on purpose: an
    // order in a dispute that also lost its reservation has to read the dispute,
    // because that is the cause and the 0.00 remainder is only the effect. This case
    // carries refundedMinor 0 for exactly that reason.
    prisma.order_cases.findUnique.mockResolvedValue({ ...disputedCase });
    prisma.orders.findUnique.mockResolvedValue({ ...order, total: 800, refundedMinor: 0 });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 0, refundStatus: "disputed" });

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "chargeback_dispute" });
    expect(String((result as any).message)).toMatch(/chargeback dispute/i);
    expect(String((result as any).message)).not.toMatch(/reservation/i);
    // Nothing was written and nothing was closed: the case waits for the bank.
    expect(prisma.__tx.order_cases.update).not.toHaveBeenCalled();
    expect(prisma.__tx.case_events.create).not.toHaveBeenCalled();
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
    expect(prisma.__tx.orders.updateMany).not.toHaveBeenCalled();
  });
});

describe("a case whose dispute the bank decided against the shop", () => {
  const lostCase = {
    ...openCase,
    status: "decided",
    decidedAt: new Date(),
    refundStatus: "manual_pending",
    decisionAmountMinor: 80_00,
    refundKey: "case-refund-case-1",
    reopenedAt: null,
  };

  it("closes as settled and releases the reservation the decision recorded", async () => {
    // The dead end this exists for. A decision records its amount on the order as a
    // reservation (refundedMinor) before anything is paid, and the dispute handler
    // leaves manual_pending alone. The lost close used to refuse that order as "a
    // refund is already recorded", so the loss was never stamped, this arm never
    // fired, and the case sat at manual_pending with the reservation on the order for
    // good. A lost dispute means the bank returned the buyer's money: the refund did
    // happen, the case closes on that, and the reservation - money nobody paid out -
    // is released rather than left claiming a payout.
    const lostAt = new Date("2026-12-07T09:00:00Z");
    prisma.order_cases.findUnique.mockResolvedValue({ ...lostCase });
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      total: 800,
      refundedMinor: 80_00,
      refundStatus: "manual_pending",
      chargebackLostAt: lostAt,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 80_00,
      refundStatus: "manual_pending",
      chargebackLostAt: lostAt,
    });
    prisma.__tx.orders.updateMany.mockImplementation(orderWriteCount(1));

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });

    expect(result).toEqual({ ok: true, closedWithoutPayout: "chargeback" });
    const caseWrite = prisma.__tx.order_cases.update.mock.calls[0][0];
    expect(caseWrite.data.refundStatus).toBe("manual_settled");
    expect(String(caseWrite.data.refundReference)).toMatch(/bank returned this payment/i);
    // The structured fact, not the prose beside it: this is the only thing the seller's card
    // classifies on, and the reference in the same write is the admin's own operator text.
    expect(caseWrite.data.refundCloseReason).toBe("chargeback_closed_without_payout");
    // Render the seller side from the actual case fields this operator-side close writes.
    const reason = caseRefundCloseReasonOf(caseWrite.data);
    expect(reason).toBe("chargeback_closed_without_payout");
    expect(caseWrite.data.refundReference).toBe(
      "not paid by hand: the bank returned this payment to the buyer through a chargeback, so the case was closed as settled without a hand payout",
    );
    expect(orderPaymentSummary({ status: "Paid", total: 800, refundStatus: null, refundedMinor: null, refundSettledMinor: null, refundUnattributedAt: null, refundCaseCloseReason: reason }, true).note).toBe(
      "This refund case was recorded as closed after a chargeback. No separate payout is recorded for this case.",
    );
    // The reservation is gone from the order, by the amount the decision reserved.
    const release = prisma.__tx.orders.updateMany.mock.calls[0][0];
    expect(release.data.refundedMinor).toBe(0);
    expect(release.where).toMatchObject({ id: ORDER_ID, refundedMinor: 80_00 });
    // Nothing was paid by hand, so no payout row.
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();

    // And the reservation coming off is a fact on the order's log, in this same transaction: the
    // fold's committed figure is the sum of the commitments less every release, so a release the
    // log never hears about leaves every reader of the fold reporting money the row no longer holds.
    const releasedEvents = prisma.__tx.order_events.create.mock.calls
      .map(([arg]: any) => arg.data)
      .filter((row: any) => row.kind === "refund_released");
    expect(releasedEvents).toHaveLength(1);
    expect(releasedEvents[0]).toMatchObject({
      kind: "refund_released",
      actorType: "admin",
      actorId: "admin-1",
      data: { amountMinor: 80_00 },
    });
    // Keyed on the decision being closed, so a retried transaction finds its row.
    expect(String(releasedEvents[0].idempotencyKey)).toContain(":released:lost");
  });

  it("refuses rather than releasing a pooled figure when another case on the order still holds money", async () => {
    // The reviewer's example: one case holds a reservation and another case's lost
    // chargeback is larger, so releasing "this case's amount" out of the order's
    // running total wipes the first case's money - the field its own settle route
    // guards on. No arithmetic can say which part of a pooled figure belongs to this
    // case, so it refuses to a person.
    const lostAt = new Date("2026-12-07T09:00:00Z");
    prisma.order_cases.findUnique.mockResolvedValue({ ...lostCase });
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      total: 800,
      refundedMinor: 80_00,
      chargebackLostAt: lostAt,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 80_00,
      refundStatus: "manual_pending",
      chargebackLostAt: lostAt,
    });
    // A closed case that still carries a reservation: the arm the OR exists for, since its
    // status alone would not count it.
    prisma.__tx.order_cases.aggregateRaw.mockImplementationOnce(
      caseRowsAggregateRaw([{ id: "case-2", orderId: ORDER_ID, status: "closed", refundStatus: "manual_pending" }])
    );

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "reservation_not_attributable" });
    // The count asks for a case that is open OR still holding a reserved refund, so a
    // closed case with a reservation counts. The sentence has to say what it counts:
    // "more than one case open" was narrower than the guard behind it.
    expect(String((result as any).message)).toMatch(/a closed case with a reservation counts/i);
    // The fixture is the question now: a closed case with a reservation. Drop the reservation
    // half of the predicate and it stops counting, so this refusal disappears; the status half
    // is pinned by the same predicate reading an open case elsewhere in this file.
    expect(prisma.__tx.order_cases.update).not.toHaveBeenCalled();
    expect(prisma.__tx.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses to settle when another case on the order is still open, with no reservation on it", async () => {
    // The status arm of the OR predicate, in the arm that actually reads it: a lost chargeback
    // on the order, so the settle takes the close path rather than the settle path. Every other
    // fixture here gives the other case a reservation, so deleting HOLDING_CASE_STATUSES from
    // the predicate red nothing - and an open case with no refund status would then stop
    // counting as holding while it still holds the order.
    const lostAt = new Date("2026-12-07T09:00:00Z");
    prisma.order_cases.findUnique.mockResolvedValue({ ...lostCase });
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      total: 800,
      refundedMinor: 80_00,
      chargebackLostAt: lostAt,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 80_00,
      refundStatus: "manual_pending",
      chargebackLostAt: lostAt,
    });
    prisma.__tx.order_cases.aggregateRaw.mockImplementationOnce(
      caseRowsAggregateRaw([{ id: "case-2", orderId: ORDER_ID, status: "open" }])
    );

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "reservation_not_attributable" });
  });


  it("rolls the closure back when the order moved before the reservation could be released", async () => {
    const lostAt = new Date("2026-12-07T09:00:00Z");
    prisma.order_cases.findUnique.mockResolvedValue({ ...lostCase });
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      total: 800,
      refundedMinor: 80_00,
      chargebackLostAt: lostAt,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 80_00,
      refundStatus: "manual_pending",
      chargebackLostAt: lostAt,
    });
    prisma.__tx.orders.updateMany.mockImplementation(orderWriteCount(0));

    await expect(settleManualRefund({ caseId: "case-1", adminId: "admin-1" })).rejects.toThrow(
      /no longer in the state the case recorded/i,
    );
  });
});

describe("row 729: a case decided with the money kept completes the order it leaves standing", () => {
  const buyer = { id: "buyer-1", name: "Buyer", email: "buyer@example.com" };
  const freshOrder = (over: Record<string, any> = {}) => ({
    ...order,
    status: "pending_payment",
    userId: "buyer-1",
    items: [{ productId: "p1", quantity: 1 }],
    ...over,
  });
  // Two reads of the order: the one the decision makes, and the one completion
  // works from. Told apart by the include, so a test cannot pass by handing the
  // same row to both.
  const orderReads = (fresh: any) => {
    prisma.orders.findUnique.mockReset();
    prisma.orders.findUnique.mockImplementation(async (args: any) =>
      args?.include?.items ? fresh : { ...order },
    );
  };

  it("completes it, so the sale stands and the seller is paid", async () => {
    orderReads(freshOrder({ paymentMethod: "Credit Card", paymentIntentId: "pi_1" }));
    prisma.users.findUnique.mockResolvedValue(buyer);
    completeOrders.mockResolvedValue([{ id: ORDER_ID }]);

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "no_refund" });

    expect(result).toMatchObject({ ok: true, alreadyDecided: false });
    expect(completeOrders).toHaveBeenCalledTimes(1);
    const [orders, user, update] = completeOrders.mock.calls[0];
    expect(orders.map((o: any) => o.id)).toEqual([ORDER_ID]);
    expect(user).toEqual(buyer);
    // Completion's own claim: it takes the stock, increments totalSales and
    // writes Paid. A bare status write from the decision would mark a sale whose
    // stock never left.
    expect(update).toMatchObject({ status: "Paid", paymentMethod: "Credit Card" });
    expect(prisma.case_events.create).not.toHaveBeenCalled();
  });

  it("does not complete an order the decision refunds", async () => {
    orderReads(freshOrder());

    const result = await decideCase({
      caseId: "case-1",
      actorId: "admin-1",
      outcome: "full_refund",
      reasonCode: "not_received",
    });

    expect(result).toMatchObject({ ok: true });
    expect(completeOrders).not.toHaveBeenCalled();
  });

  it("leaves a replacement alone: a replacement is owed, so neither terminal state says what happened", async () => {
    orderReads(freshOrder());

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "replacement" });

    expect(result).toMatchObject({ ok: true });
    expect(completeOrders).not.toHaveBeenCalled();
  });

  it("records why completion refused, and leaves the order where it is", async () => {
    orderReads(freshOrder({ paymentMethod: "Credit Card", paymentIntentId: "pi_1" }));
    prisma.users.findUnique.mockResolvedValue(buyer);
    completeOrders.mockRejectedValue(new Error("product p1 no longer has 1 unit in stock to take"));

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "no_refund" });

    // The decision stands. What failed is the completion, and the case says so.
    expect(result).toMatchObject({ ok: true });
    expect(prisma.case_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        caseId: "case-1",
        actorType: "system",
        kind: "completion_refused",
        note: expect.stringContaining("no longer has 1 unit in stock"),
      }),
    });
    // And it is not flattened into a cancellation, which would say no sale
    // happened while the money stayed.
    const cancelled = prisma.__tx.orders.updateMany.mock.calls.some(
      ([args]: any[]) => args?.data?.status === "Cancelled",
    );
    expect(cancelled).toBe(false);
  });

  it("records an order that is not waiting for payment instead of forcing it", async () => {
    orderReads(freshOrder({ status: "Cancelled" }));

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "no_refund" });

    expect(result).toMatchObject({ ok: true });
    expect(completeOrders).not.toHaveBeenCalled();
    expect(prisma.case_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ kind: "completion_refused", note: expect.stringContaining("Cancelled") }),
    });
  });

  // A sale needs a payment behind it. A card order is created in pending_payment
  // and has its intent stamped in the same request (payment.ts:1276, :753-756), so
  // a pending_payment card order with no intent is a checkout that broke between
  // the two, not a sale. Completing it wrote Paid with no payment reference and
  // paid the seller for money nobody took. Cash on delivery never reaches here:
  // those orders are Pending, and this path refuses anything that is not
  // pending_payment above.
  it("refuses to complete an order that carries no payment intent", async () => {
    orderReads(freshOrder({ paymentMethod: "Credit Card", paymentIntentId: null }));
    prisma.users.findUnique.mockResolvedValue(buyer);
    // Completion's own shape: it answers with the orders its claim took.
    completeOrders.mockResolvedValue([{ id: ORDER_ID }]);

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "no_refund" });

    // The decision stands; only the completion is refused, and the case says why.
    expect(result).toMatchObject({ ok: true });
    expect(completeOrders).not.toHaveBeenCalled();
    expect(prisma.case_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        kind: "completion_refused",
        note: expect.stringContaining("no payment intent"),
      }),
    });
  });
});

describe("the seller's reversal rides the decision's transaction", () => {
  const writer = require("../../apps/order-service/src/utils/seller-ledger-write");
  const decide = () =>
    decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" } as any);

  it("hands the writer the decision's own transaction", async () => {
    writer.syncSellerLedgerInTransaction.mockClear();

    const result = await decide();

    expect(result.ok).toBe(true);
    expect(result.refundStatus).toBe("refunded");
    expect(writer.syncSellerLedgerInTransaction).toHaveBeenCalled();
    // (orderId, client, options): the second argument is what the reversal is written
    // through. The plain client here would put the status and the reversal in two commits,
    // which is the defect this site is pinned against.
    expect(writer.syncSellerLedgerInTransaction.mock.calls[0][1]).toBe(prisma.__tx);
  });

  it("leaves the order where it was when the ledger write throws, and keeps Prisma's text off the screen", async () => {
    // The order row, and a transaction that reverts it when the callback throws - which is
    // what the database does. The control runs first, without the failure, so "not marked
    // refunded" cannot pass on a fake that never applied the status write at all.
    const orderRow: Record<string, any> = {};
    prisma.$transaction.mockImplementation(async (fn: any) => {
      const before = { ...orderRow };
      prisma.__tx.orders.updateMany.mockImplementation(async (args: any) => {
        Object.assign(orderRow, args?.data ?? {});
        return { count: 1 };
      });
      try {
        return await fn(asTransactionHandle(prisma.__tx));
      } catch (error) {
        for (const key of Object.keys(orderRow)) delete orderRow[key];
        Object.assign(orderRow, before);
        throw error;
      }
    });

    const control = await decide();
    expect(control.ok).toBe(true);
    expect(orderRow.refundStatus).toBe("refunded");

    delete orderRow.refundStatus;
    writer.syncSellerLedgerInTransaction.mockImplementationOnce(async () => {
      throw new Error(
        "ledger_entries: unique index shopId_key_1 at /app/packages/utils/seller-ledger.ts:88",
      );
    });
    const result = await decide();

    expect(result).toMatchObject({ ok: false, code: 409, reason: "decision_not_recorded" });
    // The admin's sentence, and Prisma's text only in the log.
    expect(result.message).not.toContain("ledger_entries");
    expect(result.message).not.toContain("seller-ledger.ts");
    expect(prisma.__tx.orders.updateMany).toHaveBeenCalled();
    // The status write was inside the transaction the ledger failure aborted, so the order
    // is not left marked refunded.
    expect(orderRow.refundStatus).toBeUndefined();
  });
});

describe("a chargeback outranks a hand payout", () => {
  const { DISPUTE_RECONCILIATION_REASON, LOST_CLAIM_RECONCILIATION_REASON } = require("@packages/utils/reconciliation-reason");
  const manualPending = () =>
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "decided",
      decidedAt: new Date(),
      refundStatus: "manual_pending",
      decisionAmountMinor: 30_00,
      refundKey: "case-refund-case-1",
    });

  beforeEach(() => {
    // This file's later cases install their own transaction double; this describe
    // wants the plain one so "reached the ledger" is readable.
    prisma.$transaction.mockImplementation(async (fn: any) => fn(asTransactionHandle(prisma.__tx)));
    prisma.__tx.orders.updateMany.mockImplementation(orderWriteCount(1));
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 30_00, refundStatus: "manual_pending" });
    prisma.__tx.order_cases.update.mockResolvedValue({});
    prisma.__tx.case_events.create.mockResolvedValue({});
    prisma.__tx.ledger_entries.create.mockResolvedValue({});
  });

  it("refuses to settle a cash refund while the payment is in a chargeback dispute", async () => {
    // The dispute handler keeps a queued refund's status on purpose, so this case
    // still reads manual_pending while the bank may have taken the money back. Paying
    // it by hand here pays the buyer twice and the seller's wallet once.
    manualPending();
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      total: 800,
      refundedMinor: 30_00,
      needsReconciliationAt: new Date(),
      reconciliationReason: DISPUTE_RECONCILIATION_REASON,
    });

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "chargeback_dispute" });
    expect((result as any).message).toMatch(/chargeback dispute/);
    // Nothing was written and the provider was not asked: a refusal, not a guess.
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
    expect(prisma.__tx.order_cases.update).not.toHaveBeenCalled();
  });

  it("closes the case and releases the reservation when the chargeback was already lost", async () => {
    // A lost dispute means the bank returned the buyer's money, so refusing here was a
    // dead end: the reservation on the order kept the loss from being stamped, the case
    // could not be settled by hand, and nothing else could close it. The case closes on
    // what the bank did, and the reservation - money nobody paid out - is released.
    manualPending();
    const lostAt = new Date();
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      total: 800,
      refundedMinor: 30_00,
      chargebackLostAt: lostAt,
      chargebackLostMinor: 80_000,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 30_00,
      refundStatus: "manual_pending",
      chargebackLostAt: lostAt,
    });
    prisma.__tx.orders.updateMany.mockImplementation(orderWriteCount(1));

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });

    expect(result).toEqual({ ok: true, closedWithoutPayout: "chargeback" });
    // No payout row: the money went back through the bank, so nothing is settled by
    // hand. The seller's loss is a different movement and is pinned in "the seller's
    // loss on a lost chargeback" below - it is not visible here because this fixture's
    // order carries no shop, so the writer has nothing to write against either way.
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
    expect(prisma.__tx.orders.updateMany.mock.calls[0][0].data.refundedMinor).toBe(0);
  });

  it("releases at the marker when a lost-chargeback row is already past the order total", async () => {
    // Row 3562's last clause at the settle door's lost arm (case-decision.ts:1018). The value is
    // `max(reserved - release, movedMinor)`, and on a row past the total in both figures the marker
    // floor decides: 800.00 order, 900.00 committed, 890.00 already moved, a 30.00 decision. The
    // release takes the 10.00 it can and the row keeps the marker it arrived on.
    manualPending();
    const lostAt = new Date();
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      total: 800,
      refundedMinor: 900_00,
      chargebackLostAt: lostAt,
      chargebackLostMinor: 80_000,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 900_00,
      refundStatus: "manual_pending",
      refundSettledMinor: 890_00,
      chargebackLostAt: lostAt,
    });
    prisma.__tx.orders.updateMany.mockImplementation(orderWriteCount(1));

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });

    expect(result).toEqual({ ok: true, closedWithoutPayout: "chargeback" });
    // 890.00, the marker - not the 870.00 the subtraction gives. A release that dropped to the
    // subtraction would take the committed figure below money that has moved.
    expect(prisma.__tx.orders.updateMany.mock.calls[0][0].data.refundedMinor).toBe(890_00);
    const movements = prisma.__tx.order_events.create.mock.calls
      .map(([arg]: any) => arg.data)
      .filter((row: any) => row.kind === "refund_released" || row.kind === "refund_committed");
    expect(movements).toHaveLength(1);
    expect(movements[0].kind).toBe("refund_released");
    expect(movements[0].data.amountMinor).toBe(10_00);
  });

  it("clears the order's stale refund status and notice stamp on a lost-chargeback close", async () => {
    // The defect this pins: the close settled the case and cleared the cap, but left the
    // order reading `manual_pending`. That token is stale, and it misdescribes the order to
    // every reader of the column: on a loss recognised by amount alone, the seller's card
    // reads a held row with no cap as unpriced and says a person is needed on a case that is
    // now settled (a row carrying `chargebackLostAt` takes the card's lost-chargeback arm
    // first, so the narrower shape is the one this describes), while settle
    // refuses a case that is no longer `manual_pending` and reopen refuses once money has
    // settled. It is not a queue leak: the order-side queue arm excludes a recorded loss,
    // and the case arm drops the row when this transaction writes the case settled.
    //
    // This case asserts the write payload, not a queue read: the queue's own exclusion is
    // pinned in its own spec. The status and the notice stamp both move in the same guarded
    // write as the figures, and the count check throws if it did not land.
    manualPending();
    const lostAt = new Date();
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      total: 800,
      refundedMinor: 30_00,
      chargebackLostAt: lostAt,
      chargebackLostMinor: 80_000,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 30_00,
      refundStatus: "manual_pending",
      chargebackLostAt: lostAt,
    });
    prisma.__tx.orders.updateMany.mockImplementation(orderWriteCount(1));

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });

    expect(result).toEqual({ ok: true, closedWithoutPayout: "chargeback" });
    const write = prisma.__tx.orders.updateMany.mock.calls[0][0];
    expect(write.data.refundStatus).toBeNull();
    // The notice stamp is per entry into "manual_pending", and this write ends that entry:
    // left set, the next entry would not notify anyone, because the claim only matches an
    // unset stamp.
    expect(write.data.refundNotifiedAt).toBeNull();
    // The status is not "refunded": we paid nothing, the bank returned the money, and a
    // refunded row is priced from its refundedMinor by readers using netRevenueOf.
    expect(write.data.refundStatus).not.toBe("refunded");
    // The write stays guarded on the state it read, so a row that moved underneath it
    // throws instead of clearing a status it never saw.
    expect(write.where.refundStatus).toBeDefined();
  });

  it("asks the row inside the transaction for the bank's loss record, so a lost chargeback closes instead of being refused as open", async () => {
    // The read inside the transaction is the one that decides this row: the guard outside
    // lets a lost chargeback through, and this read is what tells the close apart from a
    // dispute still open. It is a projection, so a column it does not ask for reads
    // undefined and the close refuses with "the bank may have taken the money back" on a row
    // where the bank already had. That is why the read is asserted and not only the outcome:
    // a fake row supplies the column whether or not the query asked for it, so the outcome
    // alone stayed green while the projection could lose it.
    manualPending();
    const lostAt = new Date();
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      total: 800,
      refundedMinor: 30_00,
      chargebackLostAt: lostAt,
      chargebackLostMinor: 80_000,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 30_00,
      refundStatus: "manual_pending",
      chargebackLostAt: lostAt,
    });
    prisma.__tx.orders.updateMany.mockImplementation(orderWriteCount(1));

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });

    expect(result).toEqual({ ok: true, closedWithoutPayout: "chargeback" });
    // The settle read itself, not any read in the transaction: the ledger writer's own
    // projection asks for the loss too, so a looser assertion stayed green while this
    // one lost the column.
    const settleRead = prisma.__tx.orders.findUnique.mock.calls
      .map((call: any[]) => call[0]?.select ?? {})
      .filter((select: any) => select.reconciliationKind === true);
    expect(settleRead).toHaveLength(1);
    expect(settleRead[0]).toMatchObject({ chargebackLostAt: true, chargebackLostMinor: true });
  });

  it("refuses when a chargeback lands between the guard and the payout", async () => {
    // The guard is a read outside the transaction. The transaction asks the same
    // question on the row it is about to write, because the one row that matters
    // here is the one where the bank has just taken the money.
    manualPending();
    prisma.orders.findUnique.mockResolvedValue({ ...order, total: 800, refundedMinor: 30_00 });
    prisma.__tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 30_00,
      refundStatus: "manual_pending",
      needsReconciliationAt: new Date(),
      reconciliationReason: DISPUTE_RECONCILIATION_REASON,
    });

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "chargeback_dispute" });
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
    expect(prisma.__tx.orders.updateMany).not.toHaveBeenCalled();
  });

  it("still settles when the stamp was written for another reason, so the guard is narrow", async () => {
    manualPending();
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      total: 800,
      refundedMinor: 30_00,
      needsReconciliationAt: new Date(),
      reconciliationReason: LOST_CLAIM_RECONCILIATION_REASON,
    });

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1" });

    expect(result).toMatchObject({ ok: true });
    expect(prisma.__tx.ledger_entries.create).toHaveBeenCalled();
  });
});

// The seller's side of a lost chargeback, on the path a case reservation creates.
//
// The dispute handler is the only thing that marks an order "disputed", and it
// refuses to do that on an order carrying a refund state - a case reservation is one
// of those, on purpose, so a won dispute can resume the refund. So on this path no
// sync derives a chargeback movement from the status, and the loss was carried zero
// times: the bank's money left, the seller kept the earning, and the order sat in the
// refund queue for good. The writer now derives the debit from the loss the close
// records on the order, and its key is one per order, so a dispute handler that got
// there first still leaves exactly one row.
// These three pin the arm for an order with no dispute record: the debit is written
// under the per-order key the rows carried before the record existed, which is why the
// fixture's chargeback_disputes read answers empty. The per-dispute arm - two disputes on
// one payment, and a win that gives back only its own - is pinned in
// chargeback-per-dispute.spec.ts.
describe("the seller's loss on a lost chargeback", () => {
  const ORDER = {
    ...order,
    id: ORDER_ID,
    total: 800,
    paymentMethod: "Credit Card",
    shopId: "shop-1",
    status: "Paid",
    deliveryStatus: "Delivered",
    deliveredAt: new Date("2026-12-01T10:00:00Z"),
    fundsHeldBy: "platform",
    platformFeeMinor: 20_000,
    platformFeeRecordedAt: new Date("2026-12-01T10:00:00Z"),
    refundStatus: "manual_pending",
    refundedMinor: 30_00,
    chargebackLostAt: new Date("2026-12-05T09:00:00Z"),
    chargebackLostMinor: 80_000,
  };

  // An in-memory ledger with the unique index the real one has. The writer's
  // idempotency is the database's, so a fake that answered every insert would let a
  // second debit through and prove nothing about the second run.
  let rows: any[];
  const chargebacks = () => rows.filter((row) => row.entryType === "chargeback_loss");
  const wonCredits = () => rows.filter((row) => row.entryType === "chargeback_won");
  // Every credit counts, not only the earning. The helper used to sum sale_earning
  // credits alone while subtracting every debit, which is asymmetric: a credit that
  // undoes a debit was invisible to it, so a chargeback_won row cancelling a
  // chargeback_loss row read as zero movement and passed. Summing what is there is the
  // only shape that cannot answer a narrower question than the one asked.
  // The production rule, not a second copy of it: the balance these cases assert is what
  // the wallet reports, so a change to how a debit is netted shows up here instead of
  // leaving this file agreeing with the arithmetic it wrote itself. `grossEarnedMinor` is
  // the net-movement figure - every credit less the reversals and chargebacks that took
  // part of it back - which is the question these four assertions ask.
  const balance = () =>
    walletBalanceOf(rows, {
      now: new Date("2026-12-15T12:00:00Z"),
      heldMinor: 0,
      pendingRequestMinor: 0,
      refundReservedMinor: 0,
    }).grossEarnedMinor;
  const installLedger = (client: any) => {
    client.ledger_entries.findMany = jest.fn(async (args: any) =>
      rows.filter(
        (row) => row.orderId === args?.where?.orderId && row.account === args?.where?.account,
      ),
    );
    client.ledger_entries.create = jest.fn(async (args: any) => {
      if (rows.some((row) => row.idempotencyKey === args.data.idempotencyKey)) {
        throw Object.assign(new Error("E11000 duplicate key"), { code: "P2002" });
      }
      rows.push(args.data);
      return args.data;
    });
    // The writer inserts with `findAndModify` on the key and reads which arm it took, so this
    // fixture's ledger has to answer that command against the same `rows` the reads above answer
    // from. A canned reply here would make every duplicate read as a fresh write.
    // Everything the client already answered stays answered: this fixture adds the ledger's arm to
    // the shared raw double rather than replacing it, because the same client moves order versions
    // and reads counters through the same call.
    const otherRawCommands = client.$runCommandRaw;
    client.$runCommandRaw = jest.fn(async (command: any) => {
      if (command?.findAndModify !== "ledger_entries") {
        if (typeof otherRawCommands !== "function") {
          throw new Error(`this double has no answer for ${JSON.stringify(Object.keys(command ?? {}))}`);
        }
        return otherRawCommands(command);
      }
      const key = command?.query?.idempotencyKey;
      if (typeof key !== "string" || !key) {
        throw new Error("ledger_entries.findAndModify was called without a query on idempotencyKey");
      }
      const existing = rows.find((row) => row.idempotencyKey === key);
      if (existing) return { value: existing, lastErrorObject: { updatedExisting: true, n: 1 }, ok: 1 };
      const set = command.update.$setOnInsert;
      // Fail closed on the document, not open: a bare Date where the writer sends `{ $date }` is a
      // string by the time the server sees it, and every later read of that column fails on it. A double
      // that accepted both shapes would let the regression back in with every unit case green, which is
      // the one thing this arm exists to prevent.
      if (set?.availableAt !== null && set?.availableAt !== undefined && typeof set.availableAt?.$date !== "string") {
        throw new Error(
          `ledger_entries.findAndModify sent availableAt as ${JSON.stringify(set.availableAt)}; a real write sends { $date: <iso> } because the raw command serialises a Date to a string`,
        );
      }
            if (typeof set?.createdAt?.$date !== "string") {
        throw new Error(`ledger_entries.findAndModify sent createdAt as ${JSON.stringify(set?.createdAt)}; the model defaults it, so a raw insert has to write { $date: <iso> }`);
      }
      if (typeof set?.currency !== "string") {
        throw new Error(`ledger_entries.findAndModify sent currency as ${JSON.stringify(set?.currency)}; the model defaults it to "EGP" and a raw insert has to write it`);
      }
if (set?.orderId !== undefined && typeof set.orderId?.$oid !== "string") {
        throw new Error(`ledger_entries.findAndModify sent orderId as ${JSON.stringify(set.orderId)}; a real write sends { $oid: <id> }`);
      }
      const row = {
        ...set,
        orderId: set?.orderId?.$oid ?? set?.orderId,
        // The raw command carries dates as extended JSON; the rest of the double, and the
        // writer's own reads, want a Date. A string here is a column Prisma cannot convert back.
        availableAt: set?.availableAt?.$date ? new Date(set.availableAt.$date) : set?.availableAt,
        shopId: set?.shopId?.$oid ?? set?.shopId,
      };
      rows.push(row);
      return { value: row, lastErrorObject: { updatedExisting: false, upserted: "le_new", n: 1 }, ok: 1 };
    });
  };

  beforeEach(() => {
    rows = [
      // The order earned at delivery, before anything went wrong: 800 charged, 200 of
      // commission recorded, 600 the seller's.
      {
        orderId: ORDER_ID,
        account: "seller",
        entryType: "sale_earning",
        direction: "credit",
        amountMinor: 60_000,
        idempotencyKey: `order:${ORDER_ID}:earning`,
      },
    ];
    installLedger(prisma.__tx);
    // The belt that runs after the commit writes through the plain client, so it has
    // to see the same rows: a second debit from there would be as wrong as one from
    // inside the transaction.
    installLedger(prisma);
    prisma.$transaction.mockImplementation(async (fn: any) => fn(asTransactionHandle(prisma.__tx)));
    prisma.__tx.orders.updateMany.mockImplementation(orderWriteCount(1));
    prisma.__tx.order_cases.update.mockResolvedValue({});
    prisma.__tx.case_events.create.mockResolvedValue({});
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "decided",
      decidedAt: new Date(),
      refundStatus: "manual_pending",
      decisionAmountMinor: 30_00,
      refundKey: "case-refund-case-1",
    });
    prisma.orders.findUnique.mockResolvedValue({ ...ORDER });
    prisma.__tx.orders.findUnique.mockResolvedValue({ ...ORDER });
  });

  const close = () => settleManualRefund({ caseId: "case-1", adminId: "admin-1" });

  it("takes the seller's earning when the bank took the payment", async () => {
    expect(balance()).toBe(60_000);

    const result = await close();

    expect(result).toEqual({ ok: true, closedWithoutPayout: "chargeback" });
    // One debit, of the whole earning: what the platform lost on this order is what
    // the seller was credited for it.
    expect(chargebacks()).toHaveLength(1);
    expect(chargebacks()[0]).toMatchObject({
      direction: "debit",
      amountMinor: 60_000,
      idempotencyKey: `order:${ORDER_ID}:chargeback`,
    });
    expect(balance()).toBe(0);
    // No won-dispute credit on this path: the marker says the dispute was lost, and a
    // credit here would cancel the debit above and leave the seller holding an earning
    // the bank took back.
    expect(wonCredits()).toHaveLength(0);
  });

  it("still carries it once when the dispute handler wrote the debit first", async () => {
    // The other order of events: the bank pulled the payment before the case decided,
    // so the handler marked the order "disputed" and synced it. The close has to find
    // that row and add nothing.
    rows.push({
      orderId: ORDER_ID,
      account: "seller",
      entryType: "chargeback_loss",
      direction: "debit",
      amountMinor: 60_000,
      idempotencyKey: `order:${ORDER_ID}:chargeback`,
    });

    const result = await close();

    expect(result).toEqual({ ok: true, closedWithoutPayout: "chargeback" });
    expect(chargebacks()).toHaveLength(1);
    // The row it found is the one the handler wrote, under the same key this arm would
    // write: that is what makes it "once". It is the per-order key, the shape the writer uses
    // whenever the order has no dispute row yet, so the two writers agree on it.
    expect(chargebacks()[0].idempotencyKey).toBe(`order:${ORDER_ID}:chargeback`);
    expect(balance()).toBe(0);
  });

  it("adds no second debit when the same close runs again", async () => {
    await close();
    await close();

    expect(chargebacks()).toHaveLength(1);
    expect(chargebacks()[0].idempotencyKey).toBe(`order:${ORDER_ID}:chargeback`);
    expect(balance()).toBe(0);
  });
});

// Row 1102: a chargeback outranks a refunding decision.
//
// The dispute handler leaves a queued refund's status alone so a won dispute can
// resume it, and a cash decision's "manual_pending" is deliberately not in the
// refund-state block list - it is the reservation this lane writes. So a case
// reopened on a chargeback the shop lost could still refund at the provider on a
// payment the bank had already returned to the buyer.
describe("a chargeback outranks a refunding decision", () => {
  const { DISPUTE_RECONCILIATION_REASON } = require("@packages/utils/reconciliation-reason");
  const { syncSellerLedgerInTransaction } = require("../../apps/order-service/src/utils/seller-ledger-write");

  const disputed = () => ({
    ...order,
    needsReconciliationAt: new Date(),
    reconciliationReason: DISPUTE_RECONCILIATION_REASON,
  });

  it("refuses a refunding decision while the payment is in an open dispute, and calls no provider", async () => {
    prisma.orders.findUnique.mockResolvedValue(disputed());
    const refund = jest.fn();
    provider(refund);

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "chargeback_dispute" });
    expect(refund).not.toHaveBeenCalled();
    expect(onlyNoticeStampClaims()).toBe(true);
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
    expectClaimReleased();
  });

  it("closes without a payout when the chargeback was lost, releases the reservation, and sends nothing", async () => {
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "open",
      refundStatus: "manual_pending",
      decisionAmountMinor: 30_00,
    });
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      refundedMinor: 30_00,
      chargebackLostAt: new Date(),
      chargebackLostMinor: 80_00,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 30_00,
      refundStatus: "manual_pending",
    });
    const refund = jest.fn();
    provider(refund);

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({
      ok: true,
      closedWithoutPayout: "chargeback",
      amountMinor: 0,
      refundStatus: "manual_settled",
    });
    // Nothing was sent, so there is no provider refund and no platform refund row.
    expect(refund).not.toHaveBeenCalled();
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
    // The reservation this case held is released, and the order stops asking for a
    // refund that will never be sent.
    const writes = prisma.__tx.orders.updateMany.mock.calls.map((c: any[]) => c[0]);
    expect(writes.some((w: any) => w.data?.refundedMinor === 0)).toBe(true);
    // The release takes the row to zero, so this close clears the status - and it has to price that
    // from what the release LEFT, not from the read above it. Pricing from the read wrote "refunded"
    // with 30.00 settled beside a column the same close had just emptied: a refund recorded on a row
    // where nothing went back, which is the inversion `writeRefundedMinor`'s floor exists to prevent
    // and the shape the nightly replay reports as drift. Both halves are asserted here on purpose -
    // the column at zero and the status that agrees with it.
    // The re-arm above this write carries the same clause and only the notice stamp, so the finder
    // takes the write that names the status.
    const statusWrite = writes.find(
      (w: any) => w.where?.refundStatus === "manual_pending" && "refundStatus" in (w.data ?? {}),
    );
    expect(statusWrite?.data?.refundStatus).toBeNull();
    expect(statusWrite?.data?.refundSettledMinor).toBeUndefined();
    expect(statusWrite?.data?.refundProviderSaidNoneAt).toBeUndefined();
    const caseWrite = prisma.__tx.order_cases.updateMany.mock.calls[0][0];
    expect(caseWrite.data.refundStatus).toBe("manual_settled");
    expect(String(caseWrite.data.refundReference)).toContain("not paid by hand");
    // The decision's close records the same structured reason as the operator's, so the two
    // paths that close a case without a payout cannot be told apart by the seller's card.
    expect(caseWrite.data.refundCloseReason).toBe("chargeback_closed_without_payout");
    // The seller's debit is asked for in the transaction that closed the case.
    expect(syncSellerLedgerInTransaction).toHaveBeenCalledWith(ORDER_ID, prisma.__tx, {
      refundEventId: "chargeback-lost",
    });
  });

  it("refuses to release the pooled figure while another case holds money, and says what it counts", async () => {
    // The third copy of the sentence, and the only one nothing asserted: this arm returns
    // lostBlock.message, so reverting the wording here left every decideCase spec green.
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "open",
      refundStatus: "manual_pending",
      decisionAmountMinor: 30_00,
    });
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      refundedMinor: 30_00,
      chargebackLostAt: new Date(),
      chargebackLostMinor: 80_00,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 30_00,
      refundStatus: "manual_pending",
    });
    // Another case on the order is still holding money in the same pooled figure: closed, with
    // a reservation on it.
    prisma.__tx.order_cases.aggregateRaw.mockImplementationOnce(
      caseRowsAggregateRaw([{ id: "case-2", orderId: ORDER_ID, status: "closed", refundStatus: "manual_pending" }])
    );
    const refund = jest.fn();
    provider(refund);

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "reservation_not_attributable" });
    // The count asks for a case that is open OR still holding a reserved refund, so a closed
    // case with a reservation counts and the sentence cannot say "open".
    expect(String(result.message)).toMatch(/a closed case with a reservation counts/i);
    expect(String(result.message)).not.toMatch(/more than one case open/i);
    // The refusal is a refusal: nothing was written and nothing was sent.
    expect(prisma.__tx.orders.updateMany).not.toHaveBeenCalled();
    expect(prisma.__tx.order_cases.update).not.toHaveBeenCalled();
    expect(refund).not.toHaveBeenCalled();
  });

  it("refuses the decision when another case on the order is open with no reservation", async () => {
    // The status arm at the decision path's own OR. Every other fixture here gives the other
    // case a reservation, so deleting HOLDING_CASE_STATUSES from this predicate red nothing,
    // and an open case would stop counting as holding the order's pooled figure.
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "open",
      refundStatus: "manual_pending",
      decisionAmountMinor: 30_00,
    });
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      refundedMinor: 30_00,
      chargebackLostAt: new Date(),
      chargebackLostMinor: 80_00,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 30_00,
      refundStatus: "manual_pending",
    });
    prisma.__tx.order_cases.aggregateRaw.mockImplementationOnce(
      caseRowsAggregateRaw([{ id: "case-2", orderId: ORDER_ID, status: "open" }])
    );
    const refund = jest.fn();
    provider(refund);

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "reservation_not_attributable" });
    expect(refund).not.toHaveBeenCalled();
  });

  it("asks the guard again immediately before the provider call, and sends nothing when it landed", async () => {
    prisma.orders.findUnique
      .mockResolvedValueOnce({ ...order })
      .mockResolvedValueOnce({ ...order, chargebackLostAt: new Date(), chargebackLostMinor: 80_00 });
    const refund = jest.fn();
    provider(refund);

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "chargeback_dispute" });
    // What the transaction did, not that it threw: nothing.
    expect(refund).not.toHaveBeenCalled();
    expect(onlyNoticeStampClaims()).toBe(true);
    expect(prisma.__tx.orders.updateMany).not.toHaveBeenCalled();
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
    expectClaimReleased();
  });
});

describe("the lost-chargeback close reads the count of every write it guards", () => {
  const { syncSellerLedgerInTransaction } = require("../../apps/order-service/src/utils/seller-ledger-write");

  // The order's status clear is a compare-and-set on the value the transaction read,
  // so the double answers the way a database would: a write scoped to a refundStatus
  // lands only on a row whose stored status is that exact string. Keying the answer on
  // the clause and not on one particular literal is the point - a double that counted 1
  // for "manual_pending" would supply the match the code is supposed to supply, and the
  // case would stay green on a clause that never matched the row.
  // Row 2035 added a second clause shape on the same column: the release writes an `in` list
  // (the holding states, plus the stored string when it trims to one of them). The double
  // answers both - a scalar clause is a compare-and-set on the stored string, an `in` clause
  // matches only when the stored string is in it - so a write either shape lands only on the
  // row it names.
  const matchesStored = (stored: string | null) => async (args: any) => {
    const clause = args?.where?.refundStatus;
    if (clause === undefined) return { count: 1 };
    if (typeof clause === "string") return { count: clause === stored ? 1 : 0 };
    const values = Array.isArray(clause?.in) ? clause.in : null;
    return { count: values && values.includes(stored) ? 1 : 0 };
  };

  // The state both cases start from: a lost chargeback on a decided case whose refund
  // is still queued at the order, which is the arm this close exists for.
  const lostCase = () => {
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "open",
      refundStatus: "manual_pending",
      decisionAmountMinor: 30_00,
    });
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      refundedMinor: 30_00,
      chargebackLostAt: new Date(),
      chargebackLostMinor: 80_00,
    });
  };

  it("keeps a refund priced when the release leaves part of it on the row", async () => {
    // The other side of the same rule: the row records 50.00, this case decided 30.00, so the
    // release leaves 20.00 behind - money that really went back. The close keeps it priced and
    // stamps that the provider reported none, and the settled figure it writes is the 20.00 the
    // release left, not the 30.00 it took off.
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "open",
      refundStatus: "manual_pending",
      decisionAmountMinor: 30_00,
    });
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      refundedMinor: 50_00,
      chargebackLostAt: new Date(),
      chargebackLostMinor: 80_00,
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 50_00,
      refundStatus: "manual_pending",
      refundSettledMinor: null,
    });
    prisma.__tx.orders.updateMany.mockImplementation(async (args: any) => ({ count: 1 }));

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(result).toMatchObject({ ok: true, closedWithoutPayout: "chargeback" });

    const writes = prisma.__tx.orders.updateMany.mock.calls.map((c: any[]) => c[0]);
    // The release leaves the difference, floored at the money that moved.
    expect(writes.some((w: any) => w.data?.refundedMinor === 20_00)).toBe(true);
    const statusWrite = writes.find(
      (w: any) => w.where?.refundStatus === "manual_pending" && "refundStatus" in (w.data ?? {}),
    );
    expect(statusWrite?.data?.refundStatus).toBe("refunded");
    expect(statusWrite?.data?.refundSettledMinor).toBe(20_00);
    expect(statusWrite?.data?.refundProviderSaidNoneAt).toBeInstanceOf(Date);
  });

  it("rolls the whole close back when the status clear matches no row", async () => {
    // A zero count there means the row is not the one this decision read, and carrying
    // on would record the loss and the debit over an order still asking for a refund
    // that is never sent. The write matches nothing here whatever clause it carries:
    // this case is about the count being read at all.
    lostCase();
    prisma.__tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 30_00,
      refundStatus: "manual_pending",
    });
    prisma.__tx.orders.updateMany.mockImplementation(async (args: any) =>
      args?.data && Object.keys(args.data).length === 1 && "refundNotifiedAt" in args.data
        ? { count: 1 }
        : args?.where && "refundStatus" in args.where
          ? { count: 0 }
          : { count: 1 },
    );

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "decision_not_recorded" });
    expect(String((result as any).message)).toContain("No refund was sent");
    expect(onlyNoticeStampClaims()).toBe(true);
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
    expectClaimReleased();
  });

  it("clears the status on the value the transaction read, not the literal the gate trims to", async () => {
    // The gate trims and the clause must not. A stored "manual_pending " passes
    // String(x).trim() === "manual_pending" and misses a clause written as the literal,
    // and the close would then go on to record the loss and the debit over an order
    // still sitting in the refund queue asking for money that is never sent. The double
    // here counts 1 only for a clause carrying that exact stored string, so the literal
    // clause clears nothing and the close refuses instead of finishing.
    const stored = "manual_pending ";
    lostCase();
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 30_00, refundStatus: stored });
    prisma.__tx.orders.updateMany.mockImplementation(matchesStored(stored));

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({
      ok: true,
      closedWithoutPayout: "chargeback",
      amountMinor: 0,
      refundStatus: "manual_settled",
    });
    // The clause carried what the transaction read, and that is why the write landed. Found by the
    // clause rather than by a null status: on a row that records 30.00 the close keeps the refund
    // priced now (row 4,439), so the value it writes is not the one this case is about - the where
    // is.
    const clearWrite = prisma.__tx.orders.updateMany.mock.calls
      .map((c: any[]) => c[0])
      .find((w: any) => w.where?.refundStatus === stored && "refundStatus" in (w.data ?? {}));
    expect(clearWrite?.where).toEqual({ id: ORDER_ID, refundStatus: stored });
    // The release emptied the row, so the status that agrees with it is the clear. Found by the
    // where rather than by the value, because the value is what this case is not about.
    expect(clearWrite?.data?.refundStatus).toBeNull();
    // And the rest of the close ran on the back of it: a clear that refused would have
    // rolled the transaction back before either of these.
    expect(prisma.__tx.order_cases.updateMany).toHaveBeenCalledTimes(1);
    expect(syncSellerLedgerInTransaction).toHaveBeenCalledWith(ORDER_ID, prisma.__tx, {
      refundEventId: "chargeback-lost",
    });
  });
});

// A hand refund is the one refund no queue works: the sweep scans "pending" and this
// row is "manual_pending". The buyer and the seller are told by the decision itself; the
// admins are not, and the buyer's sentence says the team has been told ("You will still
// be refunded; our team has been told and will review it."), which is a promise the
// decision keeps here or breaks.
describe("a hand refund tells both sides at the decision", () => {
  beforeEach(() => {
    prisma.orders.updateMany.mockResolvedValue({ count: 1 });
  });

  it("tells the admin and the buyer after the commit, and leaves the row owing", async () => {
    provider(async () => ({ provider: "cod", refunded: false, pending: false, manual: true, manualReason: "no-provider", message: "by hand" }));
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(result).toMatchObject({ ok: true, refundStatus: "manual_pending" });

    const notices = prisma.notifications.create.mock.calls.map((call: any[]) => call[0].data);
    const admin = notices.find((notice: any) => notice.receiverId === "admin-1");
    expect(admin).toBeTruthy();
    expect(admin.title).toBe("Cancelled order refund needs manual settling");
    expect(admin.message).toContain(ORDER_ID);
    // Nothing in it claims the money moved: the decision recorded what is owed and sent
    // nothing to the provider, so the admin is asked to pay it, not told it was paid.
    expect(`${admin.title} ${admin.message}`).not.toMatch(/was refunded|has been refunded|issued to your payment method/i);
    // The buyer is told by the decision itself (its own manual sentence), not twice:
    // one "We still owe you this refund", from tellBuyerAboutTheDecision.
    expect(notices.filter((notice: any) => notice.receiverId === "buyer-1").map((n: any) => n.title)).toEqual([
      "We still owe you this refund",
    ]);
    // The obligation is untouched: the claim writes the stamp, never the status.
    // Found by the write it is, not by its position: the decision also touches the order row
    // for the conflict a cancel needs, and an index would point at whichever write ran last.
    const claim = prisma.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .find((args: any) => JSON.stringify(args?.where) === JSON.stringify(manualRefundNoticeClaimWhere(ORDER_ID)));
    expect(claim).toBeTruthy();
    expect(claim.data).toHaveProperty("refundNotifiedAt");
    expect(claim.data).not.toHaveProperty("refundStatus");
  });

  it("cannot notify twice: the claim is one conditional write, and a second run finds it taken", async () => {
    provider(async () => ({ provider: "cod", refunded: false, pending: false, manual: true, manualReason: "no-provider", message: "by hand" }));
    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    const afterFirst = prisma.notifications.create.mock.calls.length;

    // The row is committed as manual_pending and stamped. Anything that reaches the
    // same order again - a replay, a retry after the process died, the sweep - is
    // answered "already stamped" by the same conditional write, so nothing is sent.
    prisma.orders.updateMany.mockResolvedValue({ count: 0 });
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "decided",
      decidedAt: new Date(),
      decisionAmountMinor: 80_00,
      refundStatus: "manual_pending",
    });
    const second = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(second).toMatchObject({ ok: true, alreadyDecided: true });
    expect(prisma.notifications.create.mock.calls.length).toBe(afterFirst);
  });

  it("sends no manual notice for a refund the provider sent", async () => {
    provider(async () => ({ provider: "stripe", refunded: true, pending: false, message: "refunded" }));
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(result).toMatchObject({ ok: true, refundStatus: "refunded" });
    // No notice claim was written. The decision still touches the order row for the conflict a
    // cancel needs, so the assertion is about that write's shape, not about the model's silence -
    // and it reads both clients, because the touch runs inside the transaction and the claim
    // outside it, and a stamp on either one is a notice nobody should have had.
    const orderWrites = [...prisma.orders.updateMany.mock.calls, ...prisma.__tx.orders.updateMany.mock.calls];
    expect(orderWrites.map((call: any[]) => call[0]?.data ?? {}).some((data: any) => "refundNotifiedAt" in data)).toBe(
      false,
    );
    expect(prisma.notifications.create.mock.calls.map((call: any[]) => call[0].data.title)).not.toContain(
      "Cancelled order refund needs manual settling",
    );
  });

  it("leaves the row for the settle route: the notice does not settle anything", async () => {
    provider(async () => ({ provider: "cod", refunded: false, pending: false, manual: true, manualReason: "no-provider", message: "by hand" }));
    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    // The settle route finds a hand refund by its status and throws unless exactly one
    // row matches. A stamp that moved the status would make the row unsettleable, and a
    // notice that recorded a payout would settle money nobody sent.
    const writes = prisma.orders.updateMany.mock.calls.map((call: any[]) => call[0]);
    expect(writes.some((args: any) => args.data && args.data.refundStatus === "refunded")).toBe(false);
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
  });
});

describe("a refund that leaves the buyer with nothing gives the coupon use back (row 785)", () => {
  // The describes above install a fake ledger on this same double, keyed by idempotency
  // key, and it keeps the keys their fixtures wrote. A decision here writes the same key
  // and would read that as a duplicate payment.
  beforeEach(() => {
    prisma.__tx.ledger_entries.create.mockReset().mockResolvedValue({});
    prisma.__tx.ledger_entries.findFirst.mockResolvedValue(null);
  });

  // The redemption tables the release reads. Attached per test rather than added to the
  // module's shared double, so the fixtures that never reach this path cannot start
  // answering for it by accident.
  const couponTables = (rows: any[] = []) => {
    const findMany = jest.fn(async () => rows);
    const deleteMany = jest.fn(async () => ({ count: 1 }));
    const codes = { updateMany: jest.fn(async () => ({ count: 1 })) };
    const usage = { updateMany: jest.fn(async () => ({ count: 1 })) };
    (prisma.__tx as any).coupon_redemptions = { findMany, deleteMany };
    (prisma.__tx as any).discount_codes = codes;
    (prisma.__tx as any).coupon_user_usage = usage;
    return { findMany, deleteMany, codes, usage };
  };

  it("hands the rows back on a full refund of a parcel that never arrived", async () => {
    prisma.order_cases.findUnique.mockResolvedValue({ ...openCase, type: "not_received" });
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      status: "Paid",
      userId: "buyer-1",
      couponCode: "SAVE10",
    });
    const tables = couponTables([{ id: "r1", couponId: "coupon-1", createdAt: new Date() }]);

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: true });
    expect(tables.findMany).toHaveBeenCalledWith({
      where: { orderId: ORDER_ID, userId: "buyer-1" },
      select: { id: true, couponId: true, createdAt: true },
    });
    expect(tables.deleteMany).toHaveBeenCalledWith({ where: { id: "r1" } });
    // One row gone, so the code's counter comes down by one and never below zero.
    expect(tables.codes.updateMany).toHaveBeenCalledWith({
      where: { id: "coupon-1", usedCount: { gte: 1 } },
      data: { usedCount: { decrement: 1 } },
    });
    expect(tables.usage.updateMany).toHaveBeenCalled();
  });

  it("hands the rows back on a full refund of an order that was cancelled", async () => {
    // The order itself is the goods coming back, whatever the case was opened for.
    prisma.order_cases.findUnique.mockResolvedValue({ ...openCase, type: "damaged" });
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      status: "Cancelled",
      userId: "buyer-1",
      couponCode: "SAVE10",
    });
    const tables = couponTables([{ id: "r1", couponId: "coupon-1", createdAt: new Date() }]);

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: true });
    expect(tables.deleteMany).toHaveBeenCalledWith({ where: { id: "r1" } });
  });

  it("keeps the use when the refund is full but the buyer kept the goods", async () => {
    // The exploit the condition exists to stop: a one-use code, a full refund, and the
    // product still in the buyer's hands. Nothing on the row says the goods came back.
    prisma.order_cases.findUnique.mockResolvedValue({ ...openCase, type: "damaged" });
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      status: "Paid",
      userId: "buyer-1",
      couponCode: "SAVE10",
    });
    const tables = couponTables([{ id: "r1", couponId: "coupon-1", createdAt: new Date() }]);

    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(tables.findMany).not.toHaveBeenCalled();
    expect(tables.deleteMany).not.toHaveBeenCalled();
  });

  it("keeps the use on a partial refund of a parcel that never arrived", async () => {
    prisma.order_cases.findUnique.mockResolvedValue({ ...openCase, type: "not_received" });
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      status: "Paid",
      userId: "buyer-1",
      couponCode: "SAVE10",
    });
    const tables = couponTables([{ id: "r1", couponId: "coupon-1", createdAt: new Date() }]);

    const result = await decideCase({
      caseId: "case-1",
      actorId: "admin-1",
      outcome: "partial_refund",
      amountMinor: 30_00,
      // A partial refund has to name the lines it gives back, so the money comes off the
      // products that returned rather than every product in the order.
      lineIds: ["line-1"],
    });

    expect(result).toMatchObject({ ok: true });
    expect(tables.findMany).not.toHaveBeenCalled();
  });
});

// Row 2035: the two writes that lower an order's refunded figure carry the status they are
// a reservation in, so a row the provider has refunded cannot be lowered by either.
//
// netRevenueOf prices a "refunded" row from refundedMinor before it looks at the settled
// marker (order-status.ts:214), so a lowering there is a revenue increase on every reader
// that prices through it - dashboardData, sellers, users, analytics - and nothing else in
// either arm asks the order's own status. What holds them today is a guard on the case row
// at :496 and a read outside the transaction at :1353, and neither is at the write.
describe("a release never lowers a refunded row (row 2035)", () => {
  const { releaseRefundedMinor } = require("../../apps/order-service/src/utils/order-refund-record");
  const { netRevenueOf } = require("@packages/utils/order-status");

  // The order as the row is stored, and a write that honours the clause the way the database
  // will: a status outside the set matches nothing, and so does a stale figure.
  const storedOrder = (over: Record<string, any> = {}) => ({
    id: ORDER_ID,
    total: 800,
    refundedMinor: 80_00,
    refundStatus: "manual_pending",
    chargebackLostAt: new Date("2026-12-07T09:00:00Z"),
    ...over,
  });

  // Reads a where the way the engine does, as far as these cases need: the conjuncts of an `AND`
  // list are each honoured, because a write routed through the chokepoint carries its status
  // clause one level in. A mock that read only the top level would let a refunded row through a
  // clause it never saw, which is the failure this helper exists to catch.
  const holdingClauseIn = (where: any): string[] | undefined => {
    if (!where || typeof where !== "object") return undefined;
    if (Array.isArray(where.refundStatus?.in)) return where.refundStatus.in;
    if (Array.isArray(where.AND)) {
      for (const clause of where.AND) {
        const found = holdingClauseIn(clause);
        if (found) return found;
      }
    }
    return undefined;
  };

  // A figure clause as `sameNumberAsRead` builds it, read the way the engine reads it: a scalar for
  // a figure the row holds, `null` for one it explicitly nulled, `{ isSet }` for the absent case,
  // and `{ equals }` for a comparison the client builds itself. The double skipped all but the
  // scalar until this cut, which made the marker pin invisible to every case in this file: the
  // re-decision site reverted to its own write stayed green, because the double let a write land on
  // a row the pin would have refused. A double that ignores a clause is weaker than it reads.
  const holdsField = (row: any, field: string) =>
    Object.prototype.hasOwnProperty.call(row ?? {}, field) && (row as any)[field] !== undefined;
  const heldFigure = (row: any, field: string) => (holdsField(row, field) ? (row as any)[field] : null);
  const honoursFigure = (clause: any, field: string, row: any): boolean => {
    const spec = clause?.[field];
    if (spec === undefined) return true;
    if (spec === null) return heldFigure(row, field) === null;
    if (typeof spec !== "object") return Number(spec) === Number(heldFigure(row, field) ?? 0);
    if ("isSet" in spec) return spec.isSet === false ? !holdsField(row, field) : holdsField(row, field);
    if ("equals" in spec) return Number(spec.equals) === Number(heldFigure(row, field) ?? 0);
    if (Array.isArray(spec.in)) return spec.in.some((value: any) => Number(value) === Number(heldFigure(row, field) ?? 0));
    return true;
  };

  const honoursClause = (clause: any, row: any): boolean => {
    if (!clause || typeof clause !== "object") return true;
    if (Array.isArray(clause.AND) && !clause.AND.every((inner: any) => honoursClause(inner, row))) return false;
    // `sameNumberAsRead` answers an absent figure with `{ OR: [...] }`, and skipping it made every
    // absent-figure pin a no-op, which is the state this double was in until this cut. It is a set
    // of alternatives *among* the clause's other keys, not instead of them: the release's where
    // carries the absent-marker pair and the status list in one object, and returning on the OR
    // alone would skip the status check - the first widening of this double let a refunded row
    // through for exactly that reason, and a case in this file caught it.
    if (Array.isArray(clause.OR) && !clause.OR.some((inner: any) => honoursClause(inner, row))) return false;
    const required = clause?.refundStatus?.in;
    if (Array.isArray(required) && !required.includes(row.refundStatus)) return false;
    if (typeof clause?.refundStatus === "string" && clause.refundStatus !== row.refundStatus) return false;
    if (!honoursFigure(clause, "refundedMinor", row)) return false;
    if (!honoursFigure(clause, "refundSettledMinor", row)) return false;
    return true;
  };

  const honouringWrite = (row: any) => async (args: any) => {
    if (!honoursClause(args?.where ?? {}, row)) return { count: 0 };
    Object.assign(row, args?.data ?? {});
    return { count: 1 };
  };

  const caseAtManualPending = {
    ...openCase,
    status: "decided",
    decidedAt: new Date(),
    refundStatus: "manual_pending",
    decisionAmountMinor: 80_00,
    refundKey: "case-refund-case-1",
    reopenedAt: null,
  };

  const arrange = (row: any) => {
    prisma.order_cases.findUnique.mockResolvedValue({ ...caseAtManualPending });
    prisma.orders.findUnique.mockResolvedValue({ ...order, ...row });
    prisma.__tx.orders.findUnique.mockResolvedValue({ ...row });
    prisma.__tx.orders.updateMany.mockImplementation(honouringWrite(row));
    return row;
  };

  it("writes nothing on a refunded row, and its revenue does not move", async () => {
    const row = arrange(storedOrder({ refundedMinor: 80_000, refundStatus: "refunded" }));
    const before = netRevenueOf(row);

    await expect(settleManualRefund({ caseId: "case-1", adminId: "admin-1" })).rejects.toThrow(
      /no longer in the state the case recorded/,
    );

    // The clause is what refused it, and the figure the readers price is exactly where it was.
    const write = prisma.__tx.orders.updateMany.mock.calls[0][0];
    expect(write.where.refundStatus.in).toEqual(["pending", "manual", "manual_pending", "unverified"]);
    expect(row.refundedMinor).toBe(80_000);
    expect(netRevenueOf(row)).toBe(before);
  });

  it("refuses the release when the row's marker moved under the pin, and leaves the figure where it was", async () => {
    // The proof that this double reads the marker pin at all. The transaction read a row with no
    // marker, so the pin is the unset-or-null pair; the row is at 50.00 when the write reaches it.
    // A double that skipped `refundSettledMinor` and the OR it answers with would let the release
    // land on that row - which is what the double did until this cut, and why the re-decision
    // site reverted to its own write stayed green.
    const row = arrange(storedOrder({ refundedMinor: 80_00, refundStatus: "manual_pending" }));
    const rowAtWrite = { ...row, refundSettledMinor: 50_00 };
    prisma.__tx.orders.findUnique.mockResolvedValue({ ...row });
    prisma.__tx.orders.updateMany.mockImplementation(honouringWrite(rowAtWrite));

    await expect(settleManualRefund({ caseId: "case-1", adminId: "admin-1" })).rejects.toThrow(
      /no longer in the state the case recorded/,
    );

    // The row is the witness: the figure it holds is the one it held, not the one the release
    // would have written.
    expect(rowAtWrite.refundedMinor).toBe(80_00);
    expect(rowAtWrite.refundSettledMinor).toBe(50_00);
  });

  // Each state the code says a reservation can sit in (case-release.ts:68), named one by one:
  // four silent passes would not say which state each case pins.
  //
  // What this block is for: the release still working on every state it is allowed on. It is
  // not the guard against widening and cannot be - adding "refunded" to the list would leave
  // all four of these rows green, because none of them is a refunded row. The three
  // refunded-row cases in this describe (the settle arm, the re-decision release, the helper)
  // are what red if the set grows or the clause goes.
  it.each(["pending", "manual", "manual_pending", "unverified"])(
    "still releases on a row at %s, and no reader's figure moves",
    async (state) => {
      const row = arrange(storedOrder({ refundStatus: state }));
      const before = netRevenueOf(row);

      const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });

      expect(result).toEqual({ ok: true, closedWithoutPayout: "chargeback" });
      // The reservation came off...
      expect(row.refundedMinor).toBe(0);
      // ...and the figure every reader prices is unchanged, because a reservation was never
      // revenue: these four states price from the settled marker or the total, not this field.
      expect(netRevenueOf(row)).toBe(before);
    },
  );

  it("lands the lost-chargeback release on the row it priced from, and the row is what says so", async () => {
    // The claim this site passes is `reserved`, the figure the transaction read. This case proves
    // it is the figure the row carries: `expectMinor: reserved - 1` makes the write match nothing,
    // the close throws, and the row keeps its 80.00. The throw alone cannot tell you which
    // happened - a refused release and a wrong claim throw the same sentence - so the row is the
    // witness, and it is asserted after the drive rather than beside it.
    const lostAt = new Date("2026-12-07T09:00:00Z");
    const row = arrange(
      storedOrder({ refundedMinor: 80_00, refundStatus: "manual_pending", chargebackLostAt: lostAt, chargebackLostMinor: 80_00 }),
    );
    // The case has to be open with its refund still reserved: a decided case answers
    // `alreadyDecided` and never reaches the decision's release at all, which is how the first
    // version of this case stayed green while touching nothing.
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "open",
      refundStatus: "manual_pending",
      decisionAmountMinor: 80_00,
    });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: true });
    expect(row.refundedMinor).toBe(0);
  });

  it("hands the writer the figure the release took off a pooled row, not the zero a whole release gives", async () => {
    // The one figure at this site that nothing pinned: `value`. Setting it to 0 in the source left
    // the whole file green, because every other drive here releases the case's whole reservation -
    // where 0 is the right answer - and the row moves by the writer's own arithmetic rather than by
    // this number. So a site could hand over 0 while the money moved correctly, and the movement it
    // appends to the log would say nothing came off.
    //
    // The shape that tells them apart is a pooled row: 900.00 committed against a case whose last
    // decision was 80.00. `reserved` is the row's figure, `releaseMinor` is capped at the decision,
    // so the release takes 80.00 and the site hands over 820.00. An over-total row cannot do this
    // here: the decision gate refuses it before the release ("nothing_left"), which the case above
    // pins at the boundary, so a drive of this arm with that shape would have to go around the gate.
    const writer = require("../../apps/order-service/src/utils/refunded-minor-write");
    writer.writeRefundedMinor.mockClear();
    const lostAt = new Date("2026-12-07T09:00:00Z");
    const row = arrange(
      storedOrder({
        total: 1000,
        refundedMinor: 900_00,
        refundStatus: "manual_pending",
        chargebackLostAt: lostAt,
        chargebackLostMinor: 80_00,
      }),
    );
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "open",
      refundStatus: "manual_pending",
      decisionAmountMinor: 80_00,
    });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: true });
    // What the site handed over: the pooled figure it priced from, and what actually came off it.
    const handed = writer.writeRefundedMinor.mock.calls[0][0];
    expect(handed.expectMinor).toBe(900_00);
    expect(handed.value).toBe(820_00);
    // What the row carries afterwards: the outcome, rather than the call.
    expect(row.refundedMinor).toBe(820_00);
    expect(row.refundOwedMinor).toBeNull();
    expect(row.refundSettledBaseMinor).toBeNull();
    expect(row.refundNote).toBeNull();
  });

  it("refuses the lost-chargeback release when the row moved under the claim, and leaves it where it is", async () => {
    // The reviewer's drive at this site: the transaction read 80.00 and priced the release from it,
    // the row is at 60.00 when the writer reads it, and the write must match nothing. The weaker
    // site the claim rules out claims the figure it finds instead of the one it priced from - a
    // site passing 60.00 here lands 0 on a row that is not the one the release was priced from.
    // There is no opt-out to express that with any more: the writer requires the claim. The row is
    // the witness again.
    const lostAt = new Date("2026-12-07T09:00:00Z");
    const row = arrange(
      storedOrder({ refundedMinor: 80_00, refundStatus: "manual_pending", chargebackLostAt: lostAt, chargebackLostMinor: 80_00 }),
    );
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "open",
      refundStatus: "manual_pending",
      decisionAmountMinor: 80_00,
    });
    const rowAtWrite = { ...row, refundedMinor: 60_00 };
    prisma.__tx.orders.findUnique.mockResolvedValueOnce({ ...row }).mockResolvedValue(rowAtWrite);
    prisma.__tx.orders.updateMany.mockImplementation(honouringWrite(rowAtWrite));

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    // The refusal, which is the same sentence a status miss and a wrong claim return - and then the
    // row, which is the only thing that tells them apart.
    expect(result).toMatchObject({ ok: false, reason: "decision_not_recorded" });
    expect(rowAtWrite.refundedMinor).toBe(60_00);
  });

  it("refuses the re-decision release when the row became refunded inside the transaction", async () => {
    // Site 2's window: the guards that refuse a "refunded" row read the order outside the
    // transaction (:1353), and this release reads `freshOrder` inside it. A refund landing
    // between the two is exactly the row this clause exists for, and it is the only way a
    // "refunded" row reaches this write at all - there is no user path that does it. The row
    // outside the transaction is still a reservation; only the transaction's own read is the
    // refunded one, which is the window this case drives.
    // The case as the close reads it: open, its refund still queued, nothing decided yet.
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "open",
      refundStatus: "manual_pending",
      decisionAmountMinor: 30_00,
    });
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      refundedMinor: 30_00,
      refundStatus: "manual_pending",
      chargebackLostAt: new Date(),
      chargebackLostMinor: 80_00,
    });
    // The row the transaction itself reads: the provider refunded it in between.
    const refundedInside = { refundedMinor: 30_00, refundStatus: "refunded" };
    prisma.__tx.orders.findUnique.mockResolvedValue(refundedInside);
    prisma.__tx.orders.updateMany.mockImplementation(honouringWrite(refundedInside));

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "decision_not_recorded" });
    // Nothing was lowered: the figure the readers price is where it was.
    expect(refundedInside.refundedMinor).toBe(30_00);
    expect(prisma.__tx.orders.updateMany.mock.calls.every((c: any[]) => holdingClauseIn(c[0]?.where))).toBe(true);
  });

  it("routes both lowering sites through the chokepoint, with the claim and the payload each hands over", async () => {
    // The routing is one-sided in the suite: reverting order-refund-record.ts to its own write reds
    // five cases, and reverting the re-decision site reds none, because the unrouted write leaves
    // the same row for the inputs those cases use. So the call itself has to be the witness. This
    // case drives each site and asserts the writer was reached with the claim that site priced from.
    //
    // What it proves is the call is made, not that the writer does anything with it: the writer is
    // real underneath the spy, but a case cannot tell a writer that honours the claim from one that
    // ignores it. The behavioural cases in this describe are what cover the writer's own arms.
    const writer = require("../../apps/order-service/src/utils/refunded-minor-write");

    // Site 1: the re-decision's release, inside decideCase.
    writer.writeRefundedMinor.mockClear();
    const lostAt = new Date("2026-12-07T09:00:00Z");
    // The store is what the decision reads; nothing in this case asserts on the row itself, so the
    // call is not bound. The claim the site hands the writer is the witness this case needs.
    arrange(
      storedOrder({ refundedMinor: 80_00, refundStatus: "manual_pending", chargebackLostAt: lostAt, chargebackLostMinor: 80_00 }),
    );
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "open",
      refundStatus: "manual_pending",
      decisionAmountMinor: 80_00,
    });

    const decided = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(decided).toMatchObject({ ok: true });
    expect(writer.writeRefundedMinor).toHaveBeenCalledTimes(1);
    const site1 = writer.writeRefundedMinor.mock.calls[0][0];
    // The claim the site's own where made: the figure the release was priced from, and the state a
    // reservation sits in.
    expect(site1.expectMinor).toBe(80_00);
    expect(site1.atLeastMinor).toBe(0);
    expect(site1.value).toBe(0);
    expect(holdingClauseIn(site1.where)).toEqual(["pending", "manual", "manual_pending", "unverified"]);
    // The payload, not only the claim: this release clears the reservation the decision made, and
    // `{}` here is the site routing correctly while leaving all three fields on the row - a state no
    // other case in this file survives, and the one a refactor produces when the call's shape
    // changes and the routing still works.
    expect(site1.data).toEqual({ refundOwedMinor: null, refundSettledBaseMinor: null, refundNote: null });

    // Site 2: the helper both lowering paths share, driven directly. The handle has to be an
    // interactive transaction - the helper appends the movement it made, and the event writer refuses
    // a client that is not one. The raw-command double counts the version moves site 1 made, so it
    // starts this drive where a fresh order would.
    writer.writeRefundedMinor.mockClear();
    resetRawCommandDoubles();
    const helperRow = {
      id: ORDER_ID,
      refundedMinor: 80_000,
      refundStatus: "manual_pending",
      stateVersion: 0,
      stateProjection: null,
      lastEventAt: null,
    };
    prisma.__tx.orders.findUnique.mockResolvedValue({ ...helperRow });
    prisma.__tx.orders.updateMany.mockImplementation(honouringWrite(helperRow));

    const released = await releaseRefundedMinor({
      tx: asTransactionHandle(prisma.__tx),
      orderId: helperRow.id,
      amountMinor: 8_000,
      discriminator: "case-decision:case-1:released",
      actorType: "admin",
    });

    expect(released).toMatchObject({ ok: true });
    expect(writer.writeRefundedMinor).toHaveBeenCalledTimes(1);
    const site2 = writer.writeRefundedMinor.mock.calls[0][0];
    expect(site2.expectMinor).toBe(80_000);
    expect(site2.value).toBe(72_000);
    // The same for the helper's where: the four states a reservation sits in, asserted rather than
    // left to the reader. A helper that routes with a narrower clause takes money off a row it
    // should have refused, and the figures above stay correct while it does.
    expect(holdingClauseIn(site2.where)).toEqual(["pending", "manual", "manual_pending", "unverified"]);
  });

  it("takes only what it was asked from a row already carrying more than the order's total", async () => {
    // The same shape at the helper: a row past the total, released for the amount the caller asked
    // for. The floor is the marker (zero here), so 1200.00 less 80.00 leaves 1120.00 on the row and
    // the movement the caller reports is the 80.00 that actually came off.
    const writer = require("../../apps/order-service/src/utils/refunded-minor-write");
    writer.writeRefundedMinor.mockClear();
    resetRawCommandDoubles();
    const row = {
      id: ORDER_ID,
      refundedMinor: 120_000,
      refundStatus: "manual_pending",
      refundSettledMinor: 0,
      stateVersion: 0,
      stateProjection: null,
      lastEventAt: null,
    };
    prisma.__tx.orders.findUnique.mockResolvedValue({ ...row });
    prisma.__tx.orders.updateMany.mockImplementation(honouringWrite(row));

    const released = await releaseRefundedMinor({
      tx: asTransactionHandle(prisma.__tx),
      orderId: row.id,
      amountMinor: 8_000,
      discriminator: "case-decision:case-1:released",
      actorType: "admin",
    });

    expect(released).toMatchObject({ ok: true, refundedTotal: 112_000, movementMinor: -8_000 });
    expect(row.refundedMinor).toBe(112_000);
  });

  it("refuses the helper's release on a refunded row too, so the helper is not the way round it", async () => {
    const row = { id: ORDER_ID, refundedMinor: 80_000, refundStatus: "refunded" };
    const tx = {
      orders: {
        findUnique: async () => ({ refundedMinor: row.refundedMinor, refundStatus: row.refundStatus }),
        updateMany: honouringWrite(row),
      },
    };

    const released = await releaseRefundedMinor({ tx, orderId: row.id, amountMinor: 8_000, discriminator: "case-decision:case-1:released", actorType: "admin" });

    expect(released).toEqual({ ok: false, reason: "conflict", refundStatus: "refunded" });
    expect(row.refundedMinor).toBe(80_000);
  });
});

describe("a lost chargeback's reservation release", () => {
  it("keeps the committed figure at money that already moved", async () => {
    // The inline release in the settle path: the bank took the payment back, so the
    // reservation an earlier decision wrote is released. A marker-only row records more money
    // moved than committed, and the release is priced from the case's own decision - without a
    // floor it takes the committed figure to zero while 100.00 has moved.
    const row = {
      ...order,
      status: "Paid",
      refundStatus: "manual_pending",
      refundedMinor: 4000,
      refundOwedMinor: 4000,
      refundSettledMinor: 10000,
      refundSettledBaseMinor: 10000,
      chargebackLostAt: new Date("2026-12-02T00:00:00Z"),
      chargebackLostMinor: 8000,
    };
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "decided",
      decidedAt: new Date(),
      decisionAmountMinor: 4000,
      refundStatus: "manual_pending",
      refundKey: "case-refund-case-1",
    });
    prisma.orders.findUnique.mockResolvedValue(row);
    prisma.__tx.orders.findUnique.mockResolvedValue(row);
    prisma.__tx.orders.updateMany.mockResolvedValue({ count: 1 });

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });

    expect(result).toMatchObject({ ok: true, closedWithoutPayout: "chargeback" });
    const release = prisma.__tx.orders.updateMany.mock.calls
      .map((c: any[]) => c[0])
      .find((args: any) => args?.data && "refundedMinor" in args.data && "refundOwedMinor" in args.data);
    expect(release).toBeDefined();
    // The marker, not the marker minus the base and not zero.
    expect(release.data.refundedMinor).toBe(10000);
    expect(JSON.stringify(release.where)).toContain("refundSettledMinor");
  });
});

describe("the effects after the decision is committed", () => {
  it("answers with the committed decision when the decided marker times out", async () => {
    // The shape that lied to an admin twice on the running stack: the decision commits, then
    // the Redis marker past its command timeout throws "Command timed out" and the whole call
    // failed at the caller, who was told the operation did not work while every row said it
    // did. The marker is a breadcrumb - nothing reads it, the facts are in Mongo - so it is
    // the response that has to survive, not the write.
    redis.set.mockImplementation(async (key: string, ...rest: any[]) => {
      if (key === "case-decision:case-1" && rest[0] === "decided") throw new Error("Command timed out");
      return "OK";
    });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    // The decision, as the route returns it to the admin.
    expect(result).toMatchObject({ ok: true, alreadyDecided: false, amountMinor: 80_00, refundStatus: "refunded" });
    // And the rows it wrote are on the record, so the answer and the state agree.
    expect(prisma.__tx.order_cases.updateMany).toHaveBeenCalled();
    expect(prisma.__tx.case_events.create).toHaveBeenCalled();
    expect(prisma.__tx.ledger_entries.create).toHaveBeenCalled();
  });
});

// What refuses a second decision after the claim expires is the provider's idempotency key, not the
// lease: the lease is the performance guard, and the key is the protection. The key is deterministic
// per decision GENERATION - case-refund-<caseId> for a first decision, and the reopen timestamp
// appended after a reopen - so two overlapping decisions on one generation send the same key and the
// provider replays the first rather than paying twice.
describe("two decisions on the same generation send the provider the same key", () => {
  it("carries one idempotency key across both provider calls", async () => {
    const keys: string[] = [];
    provider((args: any) => {
      keys.push(String(args.idempotencyKey));
      return { ok: true, refunded: true, status: "succeeded", refundId: "re_1" };
    });
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_two_decisions",
    });

    const first = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    // The second decision reads the same row - the same generation - because the key is what makes
    // the pair safe, not the row's status: a claim that expired and a reader that has not caught up
    // both arrive here.
    const second = await decideCase({ caseId: "case-1", actorId: "admin-2", outcome: "full_refund" });

    expect(first).toMatchObject({ ok: true });
    expect(keys.length).toBeGreaterThanOrEqual(2);
    // Every call in this generation carries one key: that is the whole of the protection.
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toBe("case-refund-case-1");
    expect(second).toBeTruthy();
  });
});

// The money a decision counts has to carry the provider's own name, or a failure cannot take it
// back. The writer has always had an arm for an id it is handed; no caller passed one, and the
// doc comment claimed the settle caller did. This is the one case that can tell the difference
// between the two strings the decision holds: the provider's handle for the refund it just asked
// for, and the platform's own marker for a lost chargeback, which is not a refund at all.
describe("the identity a decision hands the refund writer", () => {
  it("passes the provider's own refund id and the payment, not the case's marker", async () => {
    const { recordRefundedMinor } = require("../../apps/order-service/src/utils/order-refund-record");
    const { CASE_CHARGEBACK_DECISION_REFERENCE } = require("@packages/utils/case-refund-close-reason");
    recordRefundedMinor.mockClear();
    provider(async () => ({
      provider: "stripe",
      refunded: true,
      pending: false,
      reference: "re_provider_1",
      message: "refunded",
    }));
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_identity",
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: null });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: true, refundStatus: "refunded" });
    const recorded = recordRefundedMinor.mock.calls.map((call: any[]) => call[0]).filter((args: any) => args?.refundId !== undefined);
    expect(recorded).toHaveLength(1);
    // The provider's handle, and the payment it sits on - the two names a failure matches on.
    expect(recorded[0]).toMatchObject({ refundId: "re_provider_1", paymentIntentId: "pi_identity" });
    // Not the platform's lost-chargeback marker, which is the string the case writes when the bank
    // returned the buyer's money: no failure could ever match it, and passing it would have put a
    // name on the row that means nothing.
    expect(recorded[0].refundId).not.toBe(CASE_CHARGEBACK_DECISION_REFERENCE);
    // And the case's own reference is untouched: it still records what the provider answered.
    const caseWrite = prisma.__tx.order_cases.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .find((args: any) => args?.data && "refundReference" in args.data);
    expect(caseWrite.data.refundReference).toBe("re_provider_1");
  });
});

// A hand payout that covers part of a decision (todo-01MA3BWZXHY66PC3F9AYX81BP5).
//
// Before this, the route never read an amount at all: it paid the whole payable remainder by
// construction, so an operator who handed over 30.00 of an 80.00 decision had two choices - settle
// and have the record say 80.00 was paid, or record nothing and let the next person pay it again.
// The cases below drive both halves of the shape: the payment that covers part of the decision
// leaves the case where it is, and the one that covers the rest closes it.
describe("a hand payout that covers part of the decision", () => {
  const decidedCase = () => ({
    ...openCase,
    status: "decided",
    decidedAt: new Date(),
    decisionAmountMinor: 80_00,
    refundStatus: "manual_pending",
    refundKey: "case-refund-case-1",
    reopenedAt: null,
  });
  const orderWaiting = (over: Record<string, any> = {}) => ({
    ...order,
    refundedMinor: 80_00,
    shopId: "shop-1",
    ...over,
  });
  const settleRows = () => prisma.__tx.ledger_entries.create.mock.calls.map(([arg]: any[]) => arg.data);
  const orderWrites = () => prisma.__tx.orders.updateMany.mock.calls.map(([arg]: any[]) => arg);
  const markerWrites = () => orderWrites().filter((arg: any) => arg?.data?.refundSettledMinor !== undefined);
  const caseEvents = () => prisma.__tx.case_events.create.mock.calls.map(([arg]: any[]) => arg.data);

  it("records the amount it was given, raises the marker by it, and leaves the case on the queue", async () => {
    prisma.order_cases.findUnique.mockResolvedValue(decidedCase());
    prisma.__tx.orders.findUnique.mockResolvedValue(orderWaiting());
    // The buyer the notice goes to: without one the notice is skipped, and this case is about
    // what the notice says.
    prisma.orders.findUnique.mockResolvedValue({ ...orderWaiting(), total: 800, userId: "buyer-1" });

    const result = await settleManualRefund({
      caseId: "case-1",
      adminId: "admin-1",
      reference: "vodafone-1",
      amountMinor: 30_00,
    });

    expect(result).toEqual({ ok: true });

    // The ledger row is the movement: what was handed over, keyed per payment so the remainder
    // is not refused as a duplicate of it.
    expect(settleRows()).toEqual([
      expect.objectContaining({
        entryType: "cod_settlement",
        amountMinor: 30_00,
        reference: "vodafone-1",
        idempotencyKey: "case-refund-case-1-settled-vodafone-1",
      }),
    ]);

    // The marker rises by the payment, on the row that was read.
    expect(markerWrites()).toHaveLength(1);
    expect(markerWrites()[0].where).toMatchObject({ id: ORDER_ID, refundStatus: "manual_pending" });
    expect(markerWrites()[0].data).toMatchObject({ refundSettledMinor: 30_00 });

    // And nothing else on the order moves. The three columns the close clears stay, because the
    // remainder still owes them; the committed figure stays, because the reservation is still
    // holding the rest; the status stays manual_pending, because a person still has money to send.
    const data = markerWrites()[0].data;
    expect(data.refundOwedMinor).toBeUndefined();
    expect(data.refundSettledBaseMinor).toBeUndefined();
    expect(data.refundNote).toBeUndefined();
    expect(data.refundedMinor).toBeUndefined();
    expect(data.refundStatus).toBeUndefined();

    // The case is not settled and not closed: no case write at all on this arm.
    expect(prisma.__tx.order_cases.update).not.toHaveBeenCalled();

    // The record says what moved and what is left, because the row stays on the queue and the
    // next person to open it needs the remainder from the event rather than from arithmetic.
    const event = caseEvents().find((row: any) => row.kind === "refund_settled");
    expect(event.amountMinor).toBe(30_00);
    expect(event.note).toContain("30.00 EGP of this 80.00 EGP decision was paid by hand");
    expect(event.note).toContain("50.00 EGP of it is still owed");

    // The order's log carries the part payment, and not as a full refund.
    const logged = (prisma as any).__orderEventRows.filter(
      (row: any) => row?.kind === "refund_settled" && String(row.idempotencyKey).includes("vodafone-1"),
    );
    expect(logged).toHaveLength(1);
    expect(logged[0].data).toMatchObject({ amountMinor: 30_00, full: false });

    // The buyer is told what arrived, not what was decided.
    expect(prisma.notifications.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ message: expect.stringContaining("30.00") }),
    });
  });

  it("closes the case when the payment covers the rest, with no amount given at all", async () => {
    // The control: a fix cannot pass by always going partial. No amount means the whole payable
    // remainder, which is what every caller did before the field existed.
    prisma.order_cases.findUnique.mockResolvedValue(decidedCase());
    prisma.__tx.orders.findUnique.mockResolvedValue(orderWaiting());

    const result = await settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1" });

    expect(result).toEqual({ ok: true });
    expect(settleRows()).toEqual([
      expect.objectContaining({ amountMinor: 80_00, idempotencyKey: "case-refund-case-1-settled-vodafone-1" }),
    ]);
    expect(prisma.__tx.order_cases.update).toHaveBeenCalledWith({
      where: { id: "case-1" },
      // `handPayoutOverdueAt: null` is part of this write: the settle is the answer the mark was
      // waiting for, and a settle that left it would send the operator back to the same refusal
      // on the next reopen (settle-clears-unrecorded-payout-mark.spec.ts).
      data: {
        refundStatus: "manual_settled",
        refundReference: "vodafone-1",
        refundCloseReason: null,
        handPayoutOverdueAt: null,
      },
    });
    // The close is the arm that clears the owed figure and its base, and the one that leaves the
    // order refunded.
    const close = orderWrites().find((arg: any) => arg?.data?.refundStatus === "refunded");
    expect(close).toBeTruthy();
    expect(close.data.refundOwedMinor).toBeNull();
    expect(close.data.refundSettledBaseMinor).toBeNull();
  });

  it("refuses an amount over what the row still owes, and names both figures", async () => {
    prisma.order_cases.findUnique.mockResolvedValue(decidedCase());
    prisma.__tx.orders.findUnique.mockResolvedValue(orderWaiting());

    const result = await settleManualRefund({
      caseId: "case-1",
      adminId: "admin-1",
      reference: "vodafone-1",
      amountMinor: 90_00,
    });

    expect(result).toMatchObject({ ok: false, code: 400, reason: "amount_above_remainder" });
    const message = String((result as any).message);
    expect(message).toContain("90.00 EGP");
    expect(message).toContain("80.00 EGP");
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
    expect(prisma.__tx.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses an amount it cannot read rather than settling the whole decision", async () => {
    // The field is read here and not at the route, so a caller that sends a figure this function
    // cannot use is told so. A route that dropped it would settle the whole remainder on the
    // strength of a field nobody read, which is the defect the row was opened about.
    prisma.order_cases.findUnique.mockResolvedValue(decidedCase());
    prisma.__tx.orders.findUnique.mockResolvedValue(orderWaiting());

    for (const amountMinor of [12.5, 0, -30_00]) {
      const result = await settleManualRefund({
        caseId: "case-1",
        adminId: "admin-1",
        reference: "vodafone-1",
        amountMinor,
      });
      expect(result).toMatchObject({ ok: false, code: 400, reason: "amount_not_payable" });
      expect(String((result as any).message)).toContain("80.00 EGP");
    }
    expect(prisma.__tx.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("records a second payment under its own reference, and keys the seller's reversal on the payment", async () => {
    // The remainder, after a part payment, is a second movement. Two writers key on it: the ledger
    // row (keyed on the decision alone it would be refused as a duplicate of the first before it
    // reached any money code, which is the one-way door this shape keeps open) and the seller's
    // reversal, whose id has to identify the movement rather than the kind of movement - the
    // seller-ledger writer's own comment records what one id for two movements costs, which is the
    // second debit dropped as a repeat of the first.
    //
    // Two payments on one decision differ in exactly one thing, the reference, so an id that
    // carries the reference is what makes them two movements. The assertion below is the id the
    // writer was handed: take the reference off it and this reds, which is the property.
    const { syncSellerLedgerInTransaction } = require("../../apps/order-service/src/utils/seller-ledger-write");
    const reversalIds = () =>
      syncSellerLedgerInTransaction.mock.calls.map((call: any[]) => call[2]?.refundEventId);

    prisma.order_cases.findUnique.mockResolvedValue(decidedCase());
    prisma.orders.findUnique.mockResolvedValue({ ...orderWaiting(), total: 800, userId: "buyer-1" });
    // The marker the first payment left, against the base this decision recorded: the 30.00 landed
    // after the decision, so 50.00 of it is still owed by hand.
    prisma.__tx.orders.findUnique.mockResolvedValue(
      orderWaiting({ refundSettledMinor: 30_00, refundSettledBaseMinor: 0 }),
    );

    const result = await settleManualRefund({
      caseId: "case-1",
      adminId: "admin-1",
      reference: "instapay-2",
      amountMinor: 50_00,
    });

    expect(result).toEqual({ ok: true });
    // The platform's row for the remainder, under its own reference.
    const rows = settleRows();
    expect(rows.filter((row: any) => row.entryType === "cod_settlement")).toEqual([
      expect.objectContaining({ amountMinor: 50_00, idempotencyKey: "case-refund-case-1-settled-instapay-2" }),
    ]);
    // It covers the rest, so the case closes - and the marker moves by the payment that was given,
    // on a row that already carries one.
    expect(prisma.__tx.order_cases.update).toHaveBeenCalled();
    expect(markerWrites()[0].data).toMatchObject({ refundSettledMinor: { increment: 50_00 } });
    // The order's log names the movement, not the kind of movement: the second payment appends its
    // own event rather than being read as a retry of the first.
    const logged = (prisma as any).__orderEventRows.filter(
      (row: any) => row?.kind === "refund_settled" && String(row.idempotencyKey).includes("instapay-2"),
    );
    expect(logged).toHaveLength(1);
    expect(logged[0].data).toMatchObject({ amountMinor: 50_00 });
    // And the seller's reversal was handed this payment's id, not the decision's.
    expect(reversalIds()).toEqual(["case-settled:case-1:0:instapay-2"]);
  });
});

// The loud end of a refund recorded past the order's total.
//
// `case-decision.ts` writes two things when `recordRefundedMinor` answers `overTotal`: a warning for
// whoever reads logs, and a `refund_over_total` case event for the admin who decided the case.
// Neither was pinned by anything. `tests/unit/case-event-words-refund-over-total.spec.ts` pins the
// admin's words for that kind from a hand-built event object and says in its own comment that it
// does not go through the decision path, and nothing else in the tree names the kind. So the block
// could be deleted with every suite green, and the one line telling an admin an order went past its
// total would stop being written.
//
// The warning is pinned below, in both directions. It is the half a reader sees without opening a
// log, and it was unpinned until this: the file had no logger double, so deleting the call stayed
// green.
describe("a decision that records a refund past the order's total", () => {
  it("writes the case event an admin reads, not only the log line", async () => {
    const { recordRefundedMinor } = require("../../apps/order-service/src/utils/order-refund-record");
    recordRefundedMinor.mockClear();
    provider(async () => ({
      provider: "stripe",
      refunded: true,
      pending: false,
      reference: "re_over_total",
      message: "refunded",
    }));
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_over_total",
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: null });
    // The writer's own answer, and the only way this arm is reachable: an order worth 80.00 whose
    // recorded total stands at 125.00 once this decision's 80.00 is counted.
    // The outcome carries the commitment the amount called for and how much of it is past the
    // order's value, because the column's figure no longer demonstrates an overshoot on a capped
    // write: 12500 against an 8000 order is 4500 past it.
    recordRefundedMinor.mockResolvedValueOnce({
      ok: true,
      refundedTotal: 12_500,
      overTotal: true,
      committedRawMinor: 12_500,
      pastTotalMinor: 4_500,
    });

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(result).toMatchObject({ ok: true });
    const events = prisma.__tx.case_events.create.mock.calls.map((call: any[]) => call[0]?.data);
    const overTotal = events.find((data: any) => data?.kind === "refund_over_total");
    expect(overTotal).toBeTruthy();
    expect(overTotal.actorType).toBe("system");
    expect(overTotal.amountMinor).toBe(80_00);
    // Both figures, so the note is checkable against the record rather than only readable: what is
    // now recorded against the order, and what the order is worth.
    expect(overTotal.note).toContain("12500");
    expect(overTotal.note).toContain("8000");
  });

  // The warning and the event are one block, and the block is the whole of this arm: a case that
  // asserted only "a warning happened" would stay green if the call moved one line up into
  // `if (recorded.ok)` and fired on every settled refund. So the pair below asserts the call on the
  // over-total arm AND its absence on the arm beside it - the second is what reds when the call
  // moves, and moving it is the mutation this is written against.
  const loggerDouble = () => require("@packages/libs/logs/structured-logger").__logger;

  const decideWithRefundRecorded = async (answer: Record<string, unknown>) => {
    const { recordRefundedMinor } = require("../../apps/order-service/src/utils/order-refund-record");
    recordRefundedMinor.mockClear();
    provider(async () => ({
      provider: "stripe",
      refunded: true,
      pending: false,
      reference: "re_over_total",
      message: "refunded",
    }));
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_over_total",
    });
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: null });
    recordRefundedMinor.mockResolvedValueOnce(answer);
    loggerDouble().warning.mockClear();
    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    const events = prisma.__tx.case_events.create.mock.calls.map((call: any[]) => call[0]?.data);
    return { result, events, warning: loggerDouble().warning };
  };

  it("warns on the over-total arm, naming the order and both figures", async () => {
    const { result, warning } = await decideWithRefundRecorded({ ok: true, refundedTotal: 12_500, overTotal: true });

    expect(result).toMatchObject({ ok: true });
    // The path writes other warnings, so this picks the one this arm is about rather than counting
    // every line: the phrase is the one a reader acts on, and the two figures are the ones the case
    // event states, so a reader of the log and a reader of the event cannot be told different
    // numbers by the same decision.
    const pastTotal = warning.mock.calls.map((call: any[]) => String(call[0])).filter((line: string) => line.includes("past its total"));
    expect(pastTotal).toHaveLength(1);
    expect(pastTotal[0]).toContain(ORDER_ID);
    expect(pastTotal[0]).toContain("12500");
    expect(pastTotal[0]).toContain("8000");
  });

  it("says nothing when the refund stays inside the order's total", async () => {
    // The arm beside it. This is the case that reds if the call is moved out of the `overTotal`
    // guard: every settled refund would then write a line telling a reader an order went past its
    // total, which is a warning about money that did not happen.
    const { result, events, warning } = await decideWithRefundRecorded({ ok: true, refundedTotal: 4_000, overTotal: false });

    expect(result).toMatchObject({ ok: true });
    const pastTotal = warning.mock.calls.map((call: any[]) => String(call[0])).filter((line: string) => line.includes("past its total"));
    expect(pastTotal).toHaveLength(0);
    expect(events.find((data: any) => data?.kind === "refund_over_total")).toBeFalsy();
  });
});
