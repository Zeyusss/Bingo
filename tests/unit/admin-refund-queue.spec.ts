// The refund queue: the refunds that need a person have to land on a screen.
//
// Nothing in admin-ui read refundStatus, so a refund the provider could not
// settle existed only as a notification that scrolled away. The list behind the
// screen is what these tests cover: which orders it holds, what it returns, and
// that it is paginated rather than unbounded.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => {
  const client: any = {
    // Declared, not defaulted: the drift reads and writes are on the payment, and a double without
    // the member is a TypeError rather than a silent empty answer.
    payment_drifts: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []), upsert: jest.fn(async () => ({})), updateMany: jest.fn(async () => ({ count: 1 })) },
    orders: { findMany: jest.fn(), count: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
    // The queue reads the cases directly: an order a case decided can read
    // "refunded" and still owe the refund, so the order row alone cannot answer.
    order_cases: { findMany: jest.fn() },
    ledger_entries: { create: jest.fn() },
    notifications: { create: jest.fn() },
    // The order's own log: the provider-refund arm of this route raises the settled marker and
    // appends the settlement in the same transaction.
    order_events: {
      findUnique: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    // The write on these fixtures lands on 1: the rows this file hands the read carry no
    // stateVersion, so the writer computes 1 and the pipeline answers 1 for a row with no version.
    // A flat 2 told it the row had moved past the number it computed, which the guard refuses.
    $runCommandRaw: jest.fn(async () => ({ value: { stateVersion: 1 } })),
  };
  // The settle route writes the order and the ledger row in one transaction. The
  // flag is set only after the callback resolves, so a case can assert that the
  // wallet sync ran after the commit rather than inside it - the defect class for
  // that arm is the call being in the wrong place, not being absent.
  client.$transaction = jest.fn(async (fn: any) => {
    const result = await fn(require("../helpers/interactive-transaction-fixture").transactionView(client));
    (globalThis as any).__txDone = true;
    return result;
  });
  return { __esModule: true, default: client };
});
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
// The wallet's writer is stubbed here for the same reason it is in the refund-event
// spec: this file proves the settle route reaches it, and the writer's arithmetic is
// proved against a real database elsewhere. Removing the call fails this case.
const mockSyncQuietly = jest.fn();
const mockSyncInTransaction = jest.fn(
  async (_orderId: string, _client: any, _options?: Record<string, any>) => ({
    written: [],
    skipped: "",
    refusals: [],
  }),
);
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerQuietly: (...args: any[]) => mockSyncQuietly(...args),
  // The reversal now commits inside the route's own transaction, so the route asks the
  // writer by the name that says so and hands it the transaction client.
  syncSellerLedgerInTransaction: (...args: [string, any, any?]) => mockSyncInTransaction(...args),
  syncSellerLedgerForOrder: jest.fn(),
  readShopLedger: jest.fn(),
  heldMinorForShop: jest.fn(),
  paidDirectlyToSellerMinor: jest.fn(),
  unattributedMinorForShop: jest.fn(),
  discountMinorForShop: jest.fn(),
  ledgerStartOf: jest.fn(),
  ORDER_LEDGER_SELECT: {},
}));
jest.mock("../../apps/order-service/src/utils/processRefund", () => {
  const refundStateAtProvider = jest.fn();
  // The sentences the queue prints for a refused or unread row live in the module this file
  // replaces, and the route imports them by name: a factory that lists only the fns hands the route
  // `undefined` and the row goes silent, which is the defect these cases exist to catch. So the real
  // module is loaded and only the calls are replaced.
  const actual = jest.requireActual("../../apps/order-service/src/utils/processRefund");
  return {
    ...actual,
    processRefund: jest.fn(),
    refundAlreadyIssued: jest.fn(),
    refundStateAtProvider,
    // The settle route reads the provider's own refund ids as well as its state now, so the
    // double answers the richer shape from the same fn every case already drives: one
    // mockResolvedValue per case, and the call assertion at the bottom still reads the same.
    refundAtProvider: jest.fn(async (...args: any[]) => ({
      state: await refundStateAtProvider(...args),
      refundIds: [],
    })),
  };
});

import { refundedCashTitle, refundedSettledTitle } from "../../packages/utils/refund-copy";
import prisma from "@packages/libs/prisma";
import { netRevenueOf, refundStillOwedMinor } from "@packages/utils/order-status";
import { refundAlreadyIssued, refundStateAtProvider } from "../../apps/order-service/src/utils/processRefund";
import {
  ORDER_REFUND_UNATTRIBUTED_MESSAGE,
  ORDER_REFUND_UNATTRIBUTED_MESSAGE_SEVERAL_CASES,
  ORDER_REFUND_UNATTRIBUTED_MESSAGE_WITHOUT_CASE,
  orderRefundUnattributedElsewhereCaseMessage,
} from "../../apps/order-service/src/utils/case-decision";
import { PROVIDER_REFUSED_REFUND_OPERATOR_LINE } from "@packages/utils/operator-refund-copy";
import {
  REFUND_PROVIDER_REFUSED_NOTE,
  REFUND_PROVIDER_UNREAD_NOTE,
} from "../../apps/order-service/src/utils/processRefund";
import {
  getRefundsNeedingAttention,
  settleManualOrderRefund,
  REFUND_QUEUE_LISTED_STATUSES,
  REFUND_QUEUE_STATUSES,
  REFUND_QUEUE_STUCK_ATTEMPTS,
  listedAfterLossWhere,
} from "../../apps/order-service/src/controllers/order";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const call = (query: any = {}) => {
  const req: any = { query };
  const res = makeRes();
  return getRefundsNeedingAttention(req, res, jest.fn()).then(() => res);
};

const body = (res: any) => res.json.mock.calls[0][0];

beforeEach(() => {
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
  jest.clearAllMocks();
  db.orders.findMany.mockResolvedValue([]);
  db.orders.count.mockResolvedValue(0);
  db.order_cases.findMany.mockResolvedValue([]);
  // The provider reports no refund on the order unless a test says otherwise.
  (refundStateAtProvider as jest.Mock).mockResolvedValue("none");
});


/**
 * Every field asked for with `isSet: true` in this where, whether or not it is paired with `not: null`.
 *
 * Walks the document rather than its text, because the pairing is a property of one clause object and
 * a regex over the serialised filter cannot tell `{ isSet: true }` from `{ isSet: true, not: null }`
 * in a way that survives a key being reordered.
 */
const isSetFieldsIn = (where: any): string[] => {
  const found: string[] = [];
  const walk = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(walk);
    for (const [field, clause] of Object.entries(node)) {
      if (clause && typeof clause === "object" && !Array.isArray(clause) && "isSet" in (clause as any)) {
        found.push(field);
      }
      walk(clause);
    }
  };
  walk(where);
  return found;
};

/** The fields asked for with `isSet: true` that do not also say `not: null` in the same clause. */
const bareIsSetFields = (where: any): string[] => {
  const found: string[] = [];
  const walk = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(walk);
    for (const [field, clause] of Object.entries(node)) {
      if (clause && typeof clause === "object" && !Array.isArray(clause)) {
        const c = clause as any;
        if (c.isSet === true && c.not !== null) found.push(field);
      }
      walk(clause);
    }
  };
  walk(where);
  return found;
};

describe("getRefundsNeedingAttention", () => {
  // Row 1292. The queue's chargeback exclusion asked the marker alone, while the
  // hand-payout guard asks `chargebackLossRecorded`, which answers true on the amount by
  // itself. So a row carrying the amount with no marker stayed in the queue asking a
  // person to send money the bank had already taken, and the payout of that same money
  // was refused when they tried. Matching the clause here the way the store would is what
  // keeps the case about the filter rather than about the shape of the object literal.
  const clauseMatches = (clause: Record<string, any>, row: Record<string, any>): boolean =>
    Object.entries(clause).every(([key, value]) => {
      if (key === "AND") return (value as any[]).every((part) => clauseMatches(part, row));
      if (key === "OR") return (value as any[]).some((part) => clauseMatches(part, row));
      const cell = row[key];
      if (value && typeof value === "object") {
        if ("isSet" in value) return value.isSet === (cell !== undefined && cell !== null);
        if ("lte" in value) return typeof cell === "number" && cell <= value.lte;
        // The stuck-pending arm asks `gte`: a claimed row comes back to this queue only once the
        // sweep has spent its attempts, and an evaluator that cannot answer the comparison reads
        // that arm as never matching - which would make the case below pass for the wrong reason.
        if ("gte" in value) return typeof cell === "number" && cell >= value.gte;
        // The loss arm asks `gt`: a loss recorded as an amount is a positive figure, and an evaluator
        // that cannot answer the comparison reads that arm as never matching.
        if ("gt" in value) return typeof cell === "number" && cell > value.gt;
        // Row 4317: the drift arm asks `{ refundUnattributedAt: { not: null } }` - the mark is
        // there. On this adapter that is an explicit value, and an absent column and an explicit
        // null both answer false, which is the difference the arm exists for. Only `not: null` is
        // read; a nested operator under `not` falls to the throw below rather than being guessed at.
        if ("not" in value && value.not === null) return cell !== null && cell !== undefined;
        if ("in" in value) return (value.in as unknown[]).includes(cell);
        if ("notIn" in value) return !(value.notIn as unknown[]).includes(cell);
        // Row 4317: any other operator object is one this evaluator cannot read, and the equality
        // below would answer "no match" for a clause it never evaluated - a green tick on a
        // question nobody asked. It fails instead, and names the operator so the next case either
        // teaches this function the operator or stops pretending to test that filter.
        throw new Error(
          `clauseMatches cannot read the operator on "${key}": ${JSON.stringify(value)}. ` +
            "Supported: isSet, lte, gte, gt, not: null, in, notIn. Add the operator here rather than letting " +
            "the clause answer no-match.",
        );
      }
      return (cell ?? null) === value;
    });

  // Row 4317, the instrument's own two cases. The evaluator above read a handful of keys and then
  // compared for equality, so every operator it did not implement answered "no match" for a clause
  // nobody had evaluated - which is how a case about the person-priced arm passed for the wrong
  // reason, twice. These pin both halves of the rule: the operators the queue's where actually asks
  // are read, and one it cannot read fails instead of answering.
  it("reads the comparison operators the queue's where asks, rather than answering no-match", () => {
    expect(clauseMatches({ refundOwedMinor: { gt: 0 } }, { refundOwedMinor: 5000 })).toBe(true);
    expect(clauseMatches({ refundOwedMinor: { gt: 0 } }, { refundOwedMinor: 0 })).toBe(false);
    // The drift arm's shape: the mark is there. An explicit null and an absent column are both
    // "no mark", which is the difference that arm exists for.
    expect(clauseMatches({ refundUnattributedAt: { not: null } }, { refundUnattributedAt: "2026-01-01" })).toBe(true);
    expect(clauseMatches({ refundUnattributedAt: { not: null } }, { refundUnattributedAt: null })).toBe(false);
    expect(clauseMatches({ refundUnattributedAt: { not: null } }, {})).toBe(false);
  });

  it("fails loudly on an operator it cannot read, instead of answering no-match", () => {
    // The defect this row was filed for, stated as the rule the matcher now keeps: a check that
    // answers a question it cannot read is a lie with a green tick on it.
    expect(() => clauseMatches({ refundOwedMinor: { startsWith: "5" } }, { refundOwedMinor: 5000 })).toThrow(
      /cannot read the operator on "refundOwedMinor"/,
    );
    // A nested operator under `not` is one of them: only `not: null` is read here.
    expect(() => clauseMatches({ refundOwedMinor: { not: { gt: 0 } } }, { refundOwedMinor: 5000 })).toThrow(
      /cannot read the operator on "refundOwedMinor"/,
    );
  });

  it("hides a row claimed from the hand-pay arm until the sweep has spent its attempts, and shows it again at the count the arm asks for", async () => {
    // Row 1980's stated residual. The guard claims a row carrying `manual` - the right call, the
    // amount is held and the send is blocked - and the claim leaves it `pending` with the count at
    // zero. The hand-pay arm asks for the status, the stuck arm asks for REFUND_QUEUE_STUCK_ATTEMPTS,
    // so the row is in neither until the sweep has spent that many attempts on it.
    //
    // The return is the sweep's, one attempt per pass: the row does not come back to the hand-pay
    // arm, it comes back here as a pending refund a person can work. What this pins is the
    // boundary, against the route's own where, rather than the clause written as an object.
    await call();
    const where = db.orders.findMany.mock.calls[0][0].where;
    const queued = (row: Record<string, any>) =>
      where.isDeleted === (row.isDeleted ?? false) && where.OR.some((arm: any) => clauseMatches(arm, row));

    const claimed = {
      id: "claimed-from-manual",
      isDeleted: false,
      status: "Cancelled",
      refundStatus: "pending",
      refundAttempts: 0,
    };

    // Where it was, and where it goes: the hand-pay arm listed it, the claim's zero does not.
    expect(queued({ ...claimed, refundStatus: "manual" })).toBe(true);
    expect(queued(claimed)).toBe(false);
    // One attempt short of the arm is still invisible, which is the part that made this a row.
    expect(queued({ ...claimed, refundAttempts: REFUND_QUEUE_STUCK_ATTEMPTS - 1 })).toBe(false);
    // At the count the arm asks for, the row is work for a person again.
    expect(queued({ ...claimed, refundAttempts: REFUND_QUEUE_STUCK_ATTEMPTS })).toBe(true);
  });

  it("lists a cancelled order whose chargeback loss is recorded and no person has closed", async () => {
    // Row 4311, ORD-1015 column for column: the reconciliation clear recorded the loss and cleared
    // its stamp, then a cancel accepted the order as a no-refund cancel. The refund queue excluded it
    // for the loss and the reconciliation queue asks only for the stamp, so the row sat in neither
    // queue while the loss still refused a hand payout. This arm is where a person can see it.
    await call();
    const where = db.orders.findMany.mock.calls[0][0].where;
    const queued = (row: Record<string, any>) =>
      where.isDeleted === (row.isDeleted ?? false) &&
      where.OR.some((arm: any) => clauseMatches(arm, row));

    const ord1015 = {
      id: "ord-1015",
      isDeleted: false,
      status: "Cancelled",
      refundStatus: null,
      refundOwedMinor: null,
      refundSettledBaseMinor: null,
      refundedMinor: null,
      chargebackLostMinor: 39000,
      chargebackLossIds: ["dp_stub_1"],
      needsReconciliationAt: null,
      reconciliationKind: "dispute",
    };
    expect(queued(ord1015)).toBe(true);
    // The stamp that says a person closed the row on its loss takes it out again - the population
    // this arm lists is the loss nobody has closed, not every row that ever carried one.
    expect(queued({ ...ord1015, chargebackLossClosedAt: new Date() })).toBe(false);
    // And a cancellation with no loss is not here: this arm lists a loss, not a cancelled order.
    expect(queued({ ...ord1015, chargebackLostMinor: null })).toBe(false);
    // A row that still carries a refund state of its own is not this arm's, whatever its loss: the
    // arms above own it, and listing it here would put a loss in front of a person with the control
    // that sends money - row 1292's defect. `refunded` is outside the listed statuses, so nothing
    // else in the filter answers for this row and this assertion is the arm's own.
    expect(queued({ ...ord1015, refundStatus: "refunded" })).toBe(false);
  });

  it("lists a row carrying a loss figure with no close stamp, and leaves it out once a person has closed it", async () => {
    // Moved by row 4311, and it was passing for the wrong reason until this cut. Row 1292's rule is
    // that a row carrying a loss must not arrive with the control that sends money; #3081 then gave
    // the first arm a second branch that lists exactly this row - a recorded loss with no close
    // stamp - so a person can close it on the loss instead. The case kept expecting "left out" and
    // stayed green only because this file's matcher had no `gt` branch: `chargebackLostMinor: { gt: 0 }`
    // fell through to an equality test against the clause object, answered false, and the branch that
    // exists to list the row read as never matching. The matcher now reads `gt`, so the case says what
    // the filter actually does.
    await call();

    const where = db.orders.findMany.mock.calls[0][0].where;
    const queued = (row: Record<string, any>) =>
      where.isDeleted === (row.isDeleted ?? false) &&
      where.OR.some((arm: any) => clauseMatches(arm, row));

    // Listed: a loss figure with the marker never written, which is the shape row 1292 was about.
    expect(queued({ refundStatus: "manual", chargebackLostMinor: 25000 })).toBe(true);
    // Out again once a person has closed the row on that loss: the close stamps this.
    expect(
      queued({ refundStatus: "manual", chargebackLostMinor: 25000, chargebackLossClosedAt: new Date() }),
    ).toBe(false);
    // The marker alone, with no figure, is still not a listed loss.
    expect(queued({ refundStatus: "manual", chargebackLostAt: new Date() })).toBe(false);
    // An amount of zero is not a loss, and an ordinary owed refund is still the queue's work.
    expect(queued({ refundStatus: "manual", chargebackLostMinor: 0 })).toBe(true);
    expect(queued({ refundStatus: "manual" })).toBe(true);
  });

  it("lists a row whose loss is recorded with no refund on it, and offers it no control at all", async () => {
    // Row 4311's refusal, measured on the payload rather than on the filter. The row used to come back
    // with `settleKind: "close_chargeback_loss"` and `canSettle: true` on the strength of the loss
    // alone, and the screen renders that kind's button without asking anything else - so a person saw
    // "Record the loss" on a row with no refund waiting, pressed it, and got a 409 with nothing
    // written. What it carries now is the absence of the control and a sentence saying why.
    db.orders.findMany.mockResolvedValue([
      {
        id: "ord-1015",
        orderNumber: "ORD-1015",
        isDeleted: false,
        status: "Cancelled",
        paymentMethod: "Credit Card",
        paymentIntentId: "pi_1015",
        total: 500,
        refundStatus: null,
        refundedMinor: null,
        refundOwedMinor: null,
        chargebackLostMinor: 39000,
        chargebackLossIds: ["dp_stub_1"],
        chargebackLossClosedAt: null,
        needsReconciliationAt: null,
        reconciliationKind: "dispute",
        refundNote: "No refund is owed: this payment was already returned to the buyer when the chargeback was lost.",
      },
    ]);
    db.orders.count.mockResolvedValue(1);

    const res = await call();
    const row = body(res).orders[0];

    expect(row.id).toBe("ord-1015");
    // Listed, which is the arm's job.
    expect(body(res).orders).toHaveLength(1);
    // And with nothing to press: no kind, no settle, no figure for a close that would refuse it.
    expect(row.settleKind).toBeNull();
    expect(row.canSettle).toBe(false);
    expect(row.chargebackLossMinor).toBeNull();
    // The sentence is the row, and it says the two facts a person needs: the loss is recorded, and
    // there is nothing left to do on it here. What it must not say is that nothing can be pressed -
    // that reads as a stuck row, and this row is a record rather than work: the phrase it replaced
    // is asserted absent rather than left to be re-added, because it was the whole defect.
    expect(row.noActionReason).toContain("nothing left to do here");
    // The row is not on its way out and the sentence must not imply it is: the loss has no other
    // list, and marking the row would delete the only place a person can see what the clear recorded.
    expect(row.noActionReason).toContain("no other queue shows it");
    expect(row.noActionReason).toContain("not because it is waiting on a person");
    expect(row.noActionReason).not.toContain("can be pressed");
    // The loss is still named as the bank's, so the row reads as a chargeback rather than as an
    // ordinary cancellation.
    expect(row.handPayoutBlockedLost).toBe(true);
  });

  it("lists a stuck row carrying a loss with the control that closes it", async () => {
    // Row 1298. The row used to be listed "so it can be reported" with no action at all, because
    // the hand-payout guard refuses it: a person could see it and do nothing with it. The action it
    // has now is not a payout - the bank returned the money - it is recording the loss, and the row
    // carries the figure the route will accept so the screen does not compose one.
    db.orders.findMany.mockResolvedValue([
      {
        id: "order-1",
        status: "Cancelled",
        paymentMethod: "Credit Card",
        total: 300,
        refundStatus: "pending",
        refundAttempts: REFUND_QUEUE_STUCK_ATTEMPTS,
        refundOwedMinor: 30000,
        refundSettledMinor: 0,
        chargebackLostAt: new Date(),
        chargebackLostMinor: 30000,
      },
    ]);

    const res = await call();

    const row = body(res).orders[0];
    expect(row.handPayoutBlocked).toBe(
      "The bank already took this payment back, so nothing is owed on this row and no refund is sent from here. Recording the loss closes it: the order keeps the loss named.",
    );
    expect(row.handPayoutBlockedLost).toBe(true);
    expect(row.canSettle).toBe(true);
    expect(row.settleKind).toBe("close_chargeback_loss");
    expect(row.chargebackLossMinor).toBe(30000);
  });

  it("prices the close's three figures onto the row, so the sentence comes from the server's numbers", async () => {
    // The row's sentence is the point of the close arm: it says what the order promised, what the
    // bank returned and what will not be sent, before anybody presses. The sentence case in the
    // hand-settle family is handed its figures as a literal, so nothing there pins the server half -
    // this listing computing them onto the row - and the screen's own fallback turns a missing field
    // into a blank row rather than a wrong one, which ships silently and green. This case drives the
    // listing payload and then the sentence built from it.
    db.orders.findMany.mockResolvedValue([
      {
        id: "order-part",
        status: "Cancelled",
        paymentMethod: "Credit Card",
        total: 300,
        refundStatus: "pending",
        refundAttempts: REFUND_QUEUE_STUCK_ATTEMPTS,
        refundOwedMinor: 30000,
        refundSettledMinor: 10000,
        chargebackLostAt: new Date(),
        chargebackLostMinor: 10000,
      },
    ]);

    const res = await call();

    const row = body(res).orders[0];
    // Priced from the price, not from the commitment: 300 committed less 100 settled is the 200 the
    // row still promised, and the bank returned 100 of it.
    expect(row.chargebackCloseFigures).toEqual({
      promisedMinor: 20000,
      lossMinor: 10000,
      notSentMinor: 10000,
    });

    const { refundReason } = require("../../apps/admin-ui/src/utils/refund-queue");
    const sentence = refundReason(row);
    expect(sentence).toContain("200.00 EGP");
    expect(sentence).toContain("100.00 EGP");
    expect(sentence).toContain("will not be sent");
  });

  it("offers no close on a row the provider has to be read on first, and says why instead", async () => {
    // Both facts on one row: the bank took part of the payment, and the money moved where the record
    // cannot place it. The route refuses the close on the drift mark before it reads the loss, so a
    // button here is a press whose only outcome is a 409 - and the figures would name a close nobody
    // can make. The warning governs, and the helper that suppresses the order's own note has to
    // answer from what the reason printed rather than from the field.
    db.orders.findMany.mockResolvedValue([
      {
        id: "order-drift-loss",
        status: "Cancelled",
        paymentMethod: "Credit Card",
        total: 300,
        refundStatus: "pending",
        refundAttempts: REFUND_QUEUE_STUCK_ATTEMPTS,
        refundOwedMinor: 30000,
        refundSettledMinor: 10000,
        chargebackLostAt: new Date(),
        chargebackLostMinor: 10000,
        refundUnattributedAt: new Date(),
      },
    ]);

    const res = await call();
    const row = body(res).orders[0];

    // Still the close kind, and the figures are still priced onto the row: what changes is the
    // control, which the route would refuse.
    expect(row.settleKind).toBe("close_chargeback_loss");
    expect(row.chargebackCloseFigures).toEqual({ promisedMinor: 20000, lossMinor: 10000, notSentMinor: 10000 });
    expect(row.providerCheckNote).toBeTruthy();
    expect(row.canSettle).toBe(false);

    const { refundReason, reasonStatesTheProviderNote } = require("../../apps/admin-ui/src/utils/refund-queue");
    const sentence = refundReason(row);
    expect(sentence).toBe(row.providerCheckNote);
    expect(sentence).not.toContain("Recording the loss closes");
    // The helper answers what the reason printed, which is the sentence above.
    expect(reasonStatesTheProviderNote(row)).toBe(true);
  });

  // Row 1298's other half. The close existed for a `pending` row with its retries spent, and a loss
  // recorded on a `manual` or `manual_pending` refund was excluded by the first arm and listed by no
  // other one - so the row had an exit and nothing could reach it. This is the shape that was filed
  // on: a hand refund queued, the bank then took the money back, the status left alone.
  it("lists a manual row whose loss is recorded, so the close it has can be reached", async () => {
    db.orders.findMany.mockResolvedValue([
      {
        id: "order-4",
        status: "Cancelled",
        paymentMethod: "Cash on Delivery",
        total: 300,
        refundStatus: "manual",
        refundAttempts: 1,
        refundOwedMinor: 20000,
        refundSettledMinor: 0,
        chargebackLostAt: new Date(),
        chargebackLostMinor: 20000,
      },
    ]);

    const res = await call();

    const row = body(res).orders[0];
    expect(row.canSettle).toBe(true);
    // The close, not a payout: the bank returned the money, so what is left is recording that.
    expect(row.settleKind).toBe("close_chargeback_loss");
    expect(row.chargebackLossMinor).toBe(20000);
    expect(row.handPayoutBlockedLost).toBe(true);
  });

  it("does not list a manual row already closed on its loss", async () => {
    // The stamp is the only thing that says a row is done - the close leaves the status where it
    // was - so without this the widened arm would bring a closed row back with its button.
    db.orders.findMany.mockResolvedValue([
      {
        id: "order-5",
        status: "Cancelled",
        paymentMethod: "Credit Card",
        total: 300,
        refundStatus: "manual",
        refundAttempts: 1,
        refundOwedMinor: 20000,
        refundSettledMinor: 0,
        chargebackLostAt: new Date(),
        chargebackLostMinor: 20000,
        chargebackLossClosedAt: new Date(),
      },
    ]);

    const res = await call();

    const row = body(res).orders[0];
    expect(row.settleKind).toBeNull();
    expect(row.canSettle).toBe(false);
  });

  it("does not list a row already closed on its loss", async () => {
    // Row 1298's close leaves the status pending by design, so the only thing that says the row is
    // done is the stamp the close writes. Without it the row came back to the queue with its
    // button, immediately after the click that closed it.
    db.orders.findMany.mockResolvedValue([
      {
        id: "order-3",
        status: "Cancelled",
        paymentMethod: "Credit Card",
        total: 300,
        refundStatus: "pending",
        refundAttempts: REFUND_QUEUE_STUCK_ATTEMPTS,
        refundOwedMinor: null,
        refundSettledMinor: 0,
        chargebackLostAt: new Date(),
        chargebackLostMinor: 30000,
        chargebackLossClosedAt: new Date(),
      },
    ]);

    const res = await call();

    const row = body(res).orders[0];
    expect(row.settleKind).toBeNull();
    expect(row.canSettle).toBe(false);
  });

  it("offers no close on a lost chargeback that records no figure, because the route refuses it", async () => {
    // Row 1298, the other half. A lost chargeback with no figure on the order was listed with the
    // close control and `chargebackLossMinor: 0`, so the button posted a zero the route answers with
    // a 409 ("there is nothing to confirm and nothing to close here") - a control whose only outcome
    // is a refusal. The row still belongs on the queue: the bank has taken the money back and the
    // row says so. It just has nothing to press until the figure is recorded.
    db.orders.findMany.mockResolvedValue([
      {
        id: "order-2",
        status: "Cancelled",
        paymentMethod: "Credit Card",
        total: 300,
        refundStatus: "pending",
        refundAttempts: REFUND_QUEUE_STUCK_ATTEMPTS,
        refundOwedMinor: 30000,
        refundSettledMinor: 0,
        chargebackLostAt: new Date(),
        chargebackLostMinor: 0,
      },
    ]);

    const res = await call();

    const row = body(res).orders[0];
    expect(row.settleKind).toBeNull();
    expect(row.canSettle).toBe(false);
    expect(row.handPayoutBlockedLost).toBe(true);
  });

  // The row cannot know whether its order has a history, so the queue tells it - and the answer has
  // three values, because a read that can return nothing has to say which nothing it returned.
  //
  // An order created through the app always writes order_placed, so a row with no events did not come
  // through the app. The queue still shows it: hiding a row that holds money is the worse failure. It
  // marks it instead, and the marker is what stops a person trusting a row the system cannot account
  // for.
  it("says which rows have no history, and says nothing on the rows that do", async () => {
    db.orders.findMany.mockResolvedValue([
      { id: "with-history", status: "Paid", refundStatus: "manual", total: 50000 },
      { id: "without-history", status: "Paid", refundStatus: "manual", total: 50000 },
    ]);
    db.orders.count.mockResolvedValue(2);
    db.order_events.findMany.mockResolvedValue([{ orderId: "with-history" }]);

    const res = await call();
    const rows = body(res).orders;

    expect(rows.find((row: any) => row.id === "with-history").historyMissing).toBe(false);
    expect(rows.find((row: any) => row.id === "without-history").historyMissing).toBe(true);
  });

  it("answers 'could not tell' rather than 'no history' when the read itself fails", async () => {
    db.orders.findMany.mockResolvedValue([
      { id: "any-order", status: "Paid", refundStatus: "manual", total: 50000 },
    ]);
    db.orders.count.mockResolvedValue(1);
    // Once, not for good: this double is shared with the routes that read the log, and a permanent
    // rejection here would fail cases that have nothing to do with this one.
    db.order_events.findMany.mockRejectedValueOnce(new Error("database is down"));

    const res = await call();
    // The row still renders, and still holds its money - that is the decision this row records. What
    // changes is that the marker says the history could not be read rather than that there is none.
    expect(body(res).orders[0].historyMissing).toBeNull();
    // Put the double back the way the rest of the file expects it.
    db.order_events.findMany.mockResolvedValue([]);
  });

  it("holds the refunds a person has to act on, and the ones retrying cannot fix", async () => {
    await call();

    const where = db.orders.findMany.mock.calls[0][0].where;
    // A plain false, and nothing else: Prisma refuses `isSet` on this required
    // field, and `false`, `not: true` and `NOT: { isDeleted: true }` all miss a
    // document that has no isDeleted. The backfill repairs those in raw Mongo.
    expect(where.isDeleted).toBe(false);
    expect(where).not.toHaveProperty("AND");
    // The rule this filter has to keep, rather than a list of the fields that happen to keep it.
    //
    // `isSet: true` is not "the column is not null" on this client: it matches a field that holds an
    // explicit null as well as one that holds a value, and absent is the only shape it does not match
    // (`seller-ledger-write.ts:1164-1169` measured it; `dispute-stamp-sweep.ts` pairs every one of its
    // four clauses for the same reason). So a field asked for with `isSet: true` and no `not: null`
    // beside it selects every row that was ever cleared as though it were still set - which is what
    // `refundUnattributedAt` did here: the clear writes an explicit null, so every order ever cleared
    // stayed in this queue for ever, and the old assertion below recorded that as a fact about the
    // filter rather than as the defect it was.
    expect(bareIsSetFields(where)).toEqual([]);
    // Named as well as ruled: the fields this filter asks an absent-column question about at all, so
    // a clause that disappears from the filter is a red rather than a quieter rule.
    // Both of these ask `isSet: false` - the absence side of the chargeback pair, spelled by `unset()`.
    // The side that asks for a value uses `not: null` and appears in no clause here, which is the
    // point: nothing in this filter asks "is set" any more.
    // `chargebackLossClosedAt` joins them for the same reason and in the same spelling: `unset()`
    // asks the absence side, so a closed row leaves this arm. The rule above is untouched - it is
    // `isSet: true` that lies, and `isSet: false` is the honest half of the same pair.
    // Five entries, not three: the fifth arm (a person-priced figure with no status) carries the
    // same loss clause, so its two fields are asked a second time. The rule above is what matters
    // and it is unchanged - `isSet: true` with no `not: null` beside it appears nowhere.
    // `refundStatus` joins them on the fifth arm, and it asks `isSet: false` - the absence side,
    // because the person-priced writer leaves the column unwritten. It is the honest half of the
    // pair: `isSet: true` is what lies, and it appears nowhere in this filter.
    // `paymentIntentId` joins them on the drift arm for the same shape and a different reason: its
    // other half is `notIn` over the payments that have a drift row, and an order written before
    // checkout recorded an intent has the column absent, which a negated literal does not match
    // (`packages/libs/mongo/unset.ts`). An absent intent is not on a drifted payment, so that row
    // belongs in this arm - and this entry is what makes the absence arm a red if it disappears.
    expect(isSetFieldsIn(where).sort()).toEqual([
      // Three of the close stamp: the stuck-pending arm's own clause, the loss-recorded branch the
      // first arm carries so a row whose loss is recorded can be listed and closed, and row 4311's
      // display arm, which asks the stamp's absence so a loss a person has already closed leaves the
      // population again. Each is `isSet: false` from `unset()`; `isSet: true` appears nowhere.
      "chargebackLossClosedAt",
      "chargebackLossClosedAt",
      "chargebackLossClosedAt",
      // And `refundStatus` a second time, from row 4311's arm: the row it lists has no refund state
      // to send, which is what keeps a loss row off the control that pays.
      "chargebackLostAt",
      "chargebackLostAt",
      "chargebackLostAt",
      "chargebackLostMinor",
      "chargebackLostMinor",
      "paymentIntentId",
      "refundStatus",
      "refundStatus",
    ]);
    // The owed-refund statuses, minus the orders the bank already took the money
    // back on: a lost chargeback is recorded on the order and carried in the ledger,
    // so a row here would ask a person to send money that is not owed. Both loss
    // columns are asked, because `chargebackLossRecorded` answers true on the amount
    // alone - a filter on the marker by itself is a second answer to one fact, and it
    // fails in the direction that costs money: the queue asks a person to send a
    // refund the hand-payout guard refuses to pay.
    expect(where.OR).toContainEqual({
      AND: [
        { refundStatus: { in: [...REFUND_QUEUE_LISTED_STATUSES] } },
        {
          // Two ways a listed row belongs here: no loss on it at all, or a loss recorded with the
          // figure and no close stamp yet. The second is row 1298's remaining shape - a loss on a
          // `manual` or `manual_pending` refund was excluded here and listed by no other arm, so
          // the row that has an exit had no way in to it.
          OR: [
            {
              AND: [
                { OR: [{ chargebackLostAt: null }, { chargebackLostAt: { isSet: false } }] },
                {
                  OR: [
                    { chargebackLostMinor: null },
                    { chargebackLostMinor: { isSet: false } },
                    { chargebackLostMinor: { lte: 0 } },
                  ],
                },
              ],
            },
            // The listing clause is asserted as the function's own output, not as a copy of it:
            // a hand-written literal reproduced an invented column name once and stayed green over
            // a query that would have thrown (row 1298's second refusal).
            listedAfterLossWhere(),
          ],
        },
      ],
    });
    // A "pending" refund that the job has retried this many times is not still
    // in flight; it belongs in the same queue.
    expect(where.OR).toContainEqual({
      refundStatus: "pending",
      refundAttempts: { gte: REFUND_QUEUE_STUCK_ATTEMPTS },
      // Row 1298: a row a person closed on its recorded loss leaves this arm. The close keeps the
      // status pending, so the stamp is the only thing on the row that says it is done. `unset`,
      // not a bare null, because a null filter never matches a row that has not carried the column.
      AND: [{ OR: [{ chargebackLossClosedAt: null }, { chargebackLossClosedAt: { isSet: false } }] }],
    });
    expect(REFUND_QUEUE_STATUSES).toEqual(["manual", "manual_pending"]);
    // Two lists, and the difference between them is one state whose meaning differs. The
    // narrower one answers "is a payout waiting for a person?" and the reinstatement arm reads it
    // that way; the wider one is what the queue lists. Pinned whole rather than by "contains
    // unverified", so a state added to either list has to say which question it answers.
    expect(REFUND_QUEUE_LISTED_STATUSES).toEqual([...REFUND_QUEUE_STATUSES, "unverified"]);
    // REFUND_RETRY_BACKOFF_MS in the job has four steps, so attempt 4 is the
    // first one it will never retry. A queue that waits for 5 lists a refund
    // nobody is working on.
    expect(REFUND_QUEUE_STUCK_ATTEMPTS).toBe(4);
  });

  it("leaves out an order whose case decided the buyer is owed nothing", async () => {
    // Row 903. The queue's order-side arm reads refundStatus and nothing else, and a
    // refusal is not a writer of that field: settle-pending-refund marks a Cancelled
    // order "manual" with no case involved, a case opens on it afterwards, and the
    // decision refuses the refund. The order kept its status, so without this the queue
    // offers a hand refund the decision denied.
    db.order_cases.findMany.mockImplementation((args: any) =>
      Promise.resolve(
        args?.where?.decisionOutcome === "no_refund" ? [{ orderId: "order-refused" }] : [],
      ),
    );
    db.orders.findMany.mockResolvedValue([]);
    db.orders.count.mockResolvedValue(0);

    await getRefundsNeedingAttention({ query: {} } as any, makeRes(), jest.fn());

    // The refusal is read from the cases, not inferred from the order.
    expect(db.order_cases.findMany).toHaveBeenCalledWith({
      where: { status: "decided", decisionOutcome: "no_refund" },
      select: { orderId: true },
    });
    const where = db.orders.findMany.mock.calls[0][0].where;
    expect(where.OR[0].AND).toContainEqual({ id: { notIn: ["order-refused"] } });
    // And the stuck-pending arm carries the same exclusion.
    expect(where.OR[1]).toEqual({
      refundStatus: "pending",
      refundAttempts: { gte: REFUND_QUEUE_STUCK_ATTEMPTS },
      // Row 1298's clause, on the arm it belongs to; the case exclusion is what this case is about.
      AND: [{ OR: [{ chargebackLossClosedAt: null }, { chargebackLossClosedAt: { isSet: false } }] }],
      id: { notIn: ["order-refused"] },
    });
    // The person-priced arm carries that exclusion as a spread object, not as an array element.
    // Spreading `[{...}]` into an object literal adds the key "0", and Prisma refuses the whole
    // filter with "Unknown argument `0`" - a 500 for every admin on every call, the moment one case
    // has refused a refund. This is asserted as a shape because a double accepts the stray key
    // silently: the mock sees the where, only the adapter rejects it.
    const personPriced = where.OR.find((arm: any) => arm.refundOwedSource === "person");
    expect(personPriced).toBeDefined();
    expect(Object.keys(personPriced).filter((k) => /^\d+$/.test(k))).toEqual([]);
    expect(personPriced.id).toEqual({ notIn: ["order-refused"] });
    // And no other arm carries a stray index key either.
    for (const arm of where.OR) {
      expect(Object.keys(arm).filter((k) => /^\d+$/.test(k))).toEqual([]);
    }
    // The case-driven arm is untouched: a decision that grants a refund still lists. The one arm
    // that carries an `id: { in }` list is the drift arm, which selects one representative order per
    // drifted payment (row 1682); with nothing drifted that list is empty and matches nothing, which
    // is why the arm can be present unconditionally.
    const inArms = where.OR.filter((arm: any) => arm.id?.in !== undefined);
    expect(inArms).toHaveLength(1);
    expect(inArms[0].id.in).toEqual([]);
  });

  it("says why it lists a row whose PAYMENT drifted, and takes the settle control off it", async () => {
    // The row this cut is about. The drift is the payment's, so `payment_drifts` holds it once and
    // the order that shows it carries no `refundUnattributedAt` of its own - asking that column
    // answered false and the row appeared in the queue with nothing on it saying why. A person was
    // handed a row they had no reason to act on.
    const representative = {
      id: "order-representative",
      paymentIntentId: "pi-drifted",
      openCaseId: "case-drifted",
      orderNumber: "ORD-9001",
      isDeleted: false,
      status: "Cancelled",
      refundStatus: "manual",
      refundOwedMinor: 30_00,
      // The column the old reading used, and it is empty: the drift was never stamped on an order.
      refundUnattributedAt: null,
    };
    // `Once` twice, not `mockResolvedValue`: the file's `beforeEach` clears mocks and does not reset
    // them, so an implementation set here would answer the next case's reads too - the same leak this
    // lane fixed in another spec today, and the reason these two are queued rather than installed.
    db.payment_drifts.findMany.mockResolvedValueOnce([{ paymentIntentId: "pi-drifted" }]);
    db.payment_drifts.findMany.mockResolvedValueOnce([{ paymentIntentId: "pi-drifted" }]);
    db.orders.findMany.mockResolvedValueOnce([representative]);
    db.orders.findMany.mockResolvedValueOnce([representative]);
    db.orders.count.mockResolvedValueOnce(1);

    const res = await call();
    const rows = body(res).orders;
    expect(rows).toHaveLength(1);
    const row = rows[0];

    // It says why it is here, from the selection rather than from a column that is empty on it.
    expect(row.needsProviderCheck).toBe(true);
    expect(String(row.providerCheckNote ?? "").length).toBeGreaterThan(0);
    // And the control that sends money is not offered: nobody may send money before the provider has
    // been read, which is the rule this queue already applies to a stamped row. This is the money
    // path, not the copy - the same consequence the stamped arm has, on the row that used to be
    // listed without it.
    expect(row.canSettle).toBe(false);
  });

  it("adds no exclusion when no case has refused a refund", async () => {
    db.order_cases.findMany.mockResolvedValue([]);
    db.orders.findMany.mockResolvedValue([]);
    db.orders.count.mockResolvedValue(0);

    await getRefundsNeedingAttention({ query: {} } as any, makeRes(), jest.fn());

    const where = db.orders.findMany.mock.calls[0][0].where;
    // Structurally, not by grepping the serialized where for a substring: both arms are
    // asserted whole, so a clause added to either one is a failure rather than a passing
    // substring test.
    expect(where.OR[0]).toEqual({
      AND: [
        { refundStatus: { in: [...REFUND_QUEUE_LISTED_STATUSES] } },
        // The chargeback exclusion is the shared clause now, and that clause is an AND of
        // its own, so it sits here as a nested entry rather than inline: both columns that
        // answer "did the bank take this money" are asked.
        {
          OR: [
            {
              AND: [
                { OR: [{ chargebackLostAt: null }, { chargebackLostAt: { isSet: false } }] },
                {
                  OR: [
                    { chargebackLostMinor: null },
                    { chargebackLostMinor: { isSet: false } },
                    { chargebackLostMinor: { lte: 0 } },
                  ],
                },
              ],
            },
            // Row 1298's remaining shape: a loss recorded, with the figure and no close stamp, on a
            // refund status this queue lists. Without this branch the row was excluded here and
            // listed by no other arm, so the exit existed and nothing could reach it. The clause is
            // the function's own output, so a key that names no column cannot be reproduced here.
            listedAfterLossWhere(),
          ],
        },
      ],
    });
    expect(where.OR[1]).toEqual({
      refundStatus: "pending",
      refundAttempts: { gte: REFUND_QUEUE_STUCK_ATTEMPTS },
      // Row 1298's clause is not an exclusion the case list adds: it belongs to the arm itself,
      // and it is here in the case that says "no exclusion" so the two cannot be confused.
      AND: [{ OR: [{ chargebackLossClosedAt: null }, { chargebackLossClosedAt: { isSet: false } }] }],
    });
  });

  it("holds an order whose case is still waiting for a person, after the provider's refund moved the row", async () => {
    // Row 633. A hand refund is decided on a case, then the provider's own
    // charge.refunded lands and marks the order "refunded" - on purpose, the money
    // is back. The case stays decided + manual_pending and only the case route can
    // settle it. Asked only about the order row, the queue said nothing was owed,
    // and no other list holds a decided case.
    db.order_cases.findMany.mockResolvedValue([{ orderId: "order-1" }]);
    db.orders.findMany.mockResolvedValue([
      {
        id: "order-1",
        status: "Paid",
        paymentMethod: "card",
        total: 500,
        refundStatus: "refunded",
        refundNote: null,
        refundOwedMinor: null,
        refundAttempts: 0,
        refundedMinor: 500_00,
      },
    ]);
    db.orders.count.mockResolvedValue(1);

    const res = await call();

    // The case is asked directly, because the order row cannot say it any more.
    expect(db.order_cases.findMany.mock.calls[0][0].where).toEqual({
      refundStatus: "manual_pending",
      status: "decided",
    });
    expect(db.orders.findMany.mock.calls[0][0].where.OR).toContainEqual({
      id: { in: ["order-1"] },
    });
    const row = body(res).orders[0];
    expect(row.id).toBe("order-1");
    // It is here for the case's reason, not the row's.
    expect(row.settleThroughCase).toBe(true);
    // And it cannot be settled from this route: the case owns it, and settling it
    // here would flip the order and leave the case waiting with no ledger row.
    expect(row.canSettle).toBe(false);
  });

  it("lists a case the sweep can never freeze, and says why on the row", async () => {
    // The sweep stamps a case whose order refuses its mark permanently. That stamp is the only
    // place the state is written, and until this arm nothing read it - so the case existed and
    // nobody saw it, which is the shape this row exists to close.
    db.order_cases.findMany.mockImplementation((args: any) =>
      Promise.resolve(
        args?.where?.freezeRefusedAt
          ? [{ orderId: "order-stranded", freezeRefusedReason: "order_cancelled" }]
          : [],
      ),
    );
    db.orders.findMany.mockResolvedValue([
      {
        id: "order-stranded",
        status: "Cancelled",
        paymentMethod: "cod",
        total: 500,
        refundStatus: null,
        refundAttempts: 0,
      },
    ]);
    db.orders.count.mockResolvedValue(1);

    const res = await call();

    // The read is the stamp's own, on the case, not inferred from the order.
    expect(db.order_cases.findMany).toHaveBeenCalledWith({
      where: {
        status: { in: ["open", "awaiting_seller"] },
        freezeRefusedAt: { isSet: true, not: null },
        freezeRefusedReason: "order_cancelled",
      },
      select: { orderId: true, freezeRefusedReason: true },
    });
    expect(db.orders.findMany.mock.calls[0][0].where.OR).toContainEqual({
      id: { in: ["order-stranded"] },
    });
    const row = body(res).orders[0];
    expect(row.id).toBe("order-stranded");
    // The row carries the reason, so the screen can say which of the two refusals it was.
    expect(row.freezeRefusedReason).toBe("order_cancelled");
  });

  it("names an order once when two open cases point at it", async () => {
    db.order_cases.findMany.mockResolvedValue([{ orderId: "order-1" }, { orderId: "order-1" }]);

    await call();

    expect(db.orders.findMany.mock.calls[0][0].where.OR).toContainEqual({
      id: { in: ["order-1"] },
    });
  });

  it("returns what a person working the queue needs, and not the whole order", async () => {
    db.orders.count.mockResolvedValue(1);
    db.orders.findMany.mockResolvedValue([
      {
        id: "o1",
        status: "Cancelled",
        refundStatus: "manual",
        refundNote: "transfer_reversal_failed",
        total: 400,
        paymentIntentId: "pi_read_server_side_only",
        user: { id: "u1", name: "Buyer", email: "b@example.com" },
        shop: { id: "s1", name: "Shop" },
      },
    ]);

    const res = await call();

    const select = db.orders.findMany.mock.calls[0][0].select;
    for (const field of [
      "id",
      // The label the screen prints, so the queue names an order the way the order page
      // does. Dropping it is silent: the row keeps its id and falls back to the fragment.
      "orderNumber",
      "status",
      "refundStatus",
      "refundNote",
      "refundOwedMinor",
      // #1676's drift arm lists a row by this stamp and derives the row's sentence from it, and this
      // cut's control renders on it. Dropping it from the select is silent on both: the mocked
      // findMany still answers the fixture's field, a real query stops returning it, and #1676's arm
      // goes dark while the drift cases stay green.
      "refundUnattributedAt",
      // This cut's half. The clear route takes a case id and the row carries an order id, so the
      // queue hands the open case over; without it the control simply does not render, and the render
      // cases take their rows from fixtures that already carry the field.
      "openCaseId",
      "refundAttempts",
      "refundLastAttemptAt",
      "refundedMinor",
      // The provider's last reading, which the panel's hand-payout sentence is chosen from. The
      // mocked findMany answers the fixture's field whatever the select asks, so dropping it here is
      // silent on the row cases: a real query stops returning it, the panel falls back to its plain
      // sentence, and a person pays by hand on a row whose provider may already be sending the money.
      "refundProviderState",
      "total",
    ]) {
      // The column names are checked against the real schema by the e2e phase in
      // tests/e2e/flows.mjs: asking for a field that does not exist makes Prisma
      // reject the whole query, which a mocked client cannot show.

      expect(select[field]).toBe(true);
    }
    // The buyer and the shop come as the three fields the queue shows, not as
    // whole rows.
    expect(select.user.select).toEqual({ id: true, name: true, email: true });
    expect(select.shop.select).toEqual({ id: true, name: true });
    // The queue has no use for addresses or line items, and a screen that
    // carries them is a screen that leaks them.
    expect(select.items).toBeUndefined();
    expect(select.shippingAddress).toBeUndefined();
    // The server decides whether it can consult the provider without returning the payment ID.
    expect(select.paymentIntentId).toBe(true);
    expect(body(res).orders[0]).not.toHaveProperty("paymentIntentId");
    // There is no refundError on an order; it belongs to order_cases, and
    // selecting it made the whole query fail against a real client.
    expect(select.refundError).toBeUndefined();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body(res).orders).toHaveLength(1);
    expect(body(res).total).toBe(1);
  });

  it("shows the oldest attempt first, so the money waiting longest is at the top", async () => {
    await call();

    expect(db.orders.findMany.mock.calls[0][0].orderBy).toEqual([
      { refundLastAttemptAt: "asc" },
      { createdAt: "asc" },
    ]);
  });

  it("pages, and clamps a page size the client asks for", async () => {
    await call({ page: "-4", limit: "500" });
    const asked = db.orders.findMany.mock.calls[0][0];
    expect(asked.take).toBe(50);
    expect(asked.skip).toBe(0);

    jest.clearAllMocks();
    db.orders.findMany.mockResolvedValue([]);
    db.orders.count.mockResolvedValue(120);
    const res = await call({ page: "3", limit: "20" });
    expect(db.orders.findMany.mock.calls[0][0].skip).toBe(40);
    expect(body(res).totalPages).toBe(6);
  });

  it("reads the count with the same filter as the rows", async () => {
    await call();
    expect(db.orders.count.mock.calls[0][0].where).toEqual(
      db.orders.findMany.mock.calls[0][0].where
    );
  });

  it("passes a database failure to the error handler instead of answering 200", async () => {
    db.orders.findMany.mockRejectedValue(new Error("mongo down"));
    const req: any = { query: {} };
    const res = makeRes();
    const next = jest.fn();

    await getRefundsNeedingAttention(req, res, next);

    expect(res.json).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });
});

// The queue's own judgement: the sentence an operator reads, what is still owed,
// and how long the money has been waiting.
import {
  refundOutstanding,
  refundReason,
  settleActionLabel,
  waitedFor,
} from "../../apps/admin-ui/src/utils/refund-queue";

describe("whether the reason already says the provider fact", () => {
  // The helper's caller suppresses the order's own note when it answers true, so a true it did not
  // earn hides a warning. It answered the field's presence, which is a different question: on a row
  // whose reason returns something else the sentence never prints, and the note was suppressed for a
  // warning that appeared nowhere.
  it("answers from what the reason printed, not from the field the row carries", () => {
    const { refundReason, reasonStatesTheProviderNote } = require("../../apps/admin-ui/src/utils/refund-queue");

    const blockedFirst = {
      id: "o1",
      settleKind: null,
      refundStatus: "pending",
      handPayoutBlocked: "The bank already took this payment back, so nothing is owed on this row.",
      providerCheckNote: "The provider and the record disagree about this refund.",
    };
    expect(refundReason(blockedFirst)).toBe(blockedFirst.handPayoutBlocked);
    expect(reasonStatesTheProviderNote(blockedFirst)).toBe(false);

    const providerFirst = {
      id: "o2",
      settleKind: null,
      refundStatus: "unverified",
      handPayoutBlocked: null,
      providerCheckNote: "The provider and the record disagree about this refund.",
    };
    expect(refundReason(providerFirst)).toBe(providerFirst.providerCheckNote);
    expect(reasonStatesTheProviderNote(providerFirst)).toBe(true);
  });
});

describe("refundReason", () => {
  it("does not describe a retry that has not run yet", () => {
    // The refund record is written before the provider call, so a row reaches "pending" with no
    // attempt counted - a send that is in flight, or one that crashed before it was counted. The
    // retry sentence described a history that did not exist yet.
    // The record is written before the provider call, so this row cannot be told from one whose
    // process died between the record and the call: the sentence claims only what both share.
    expect(refundReason({ id: "o", refundStatus: "pending", refundAttempts: 0 })).toBe(
      "A refund is recorded for this order and has not settled yet. The sweep checks with the provider before a person is asked."
    );
    // Where attempts were made, the retry sentence still holds and still counts them.
    expect(refundReason({ id: "o", refundStatus: "pending", refundAttempts: 2 })).toBe(
      "Automatic retries have not settled this refund after 2 attempts. It needs a person now."
    );
    expect(refundReason({ id: "o", refundStatus: "pending", refundAttempts: 1 })).toBe(
      "Automatic retries have not settled this refund after 1 attempt. It needs a person now."
    );
  });

  it("sends a person to the case when the provider paid a hand refund", () => {
    // Row 633. The order reads "refunded" because the provider sent the money, and
    // the case is still decided + manual_pending. Reading only the order's state,
    // the row said "This order has a refund that needs a person" and priced it at
    // nothing - a queue row contradicting the reason it is in the queue.
    const row = {
      id: "order-1",
      status: "Paid",
      total: 500,
      refundStatus: "refunded",
      refundedMinor: 500_00,
      refundOwedMinor: null,
      settleThroughCase: true,
    };
    expect(refundReason(row)).toBe(
      "The payment provider already sent this refund, and a case on this order was decided and is waiting for the hand payout to be recorded. Open the case and settle it to close it."
    );
    // Nothing left to send: the provider paid it. What is open is the case.
    expect(refundOutstanding(row)).toBe(0);
  });

  it("names the case's own state, which on these rows is decided and not open", () => {
    // Row 3850. The sentence described the case as "still open", and the arm that puts a row on
    // this queue selects `refundStatus: "manual_pending", status: "decided"` (orders.ts:7408) -
    // so not one row in the population the sentence prints for has an open case. The word was
    // doing duty for "there is a case you still have to deal with", which is a fair thing for a
    // queue note to mean and the wrong thing for it to say: an admin who reads "still open" and
    // then opens a decided case has been told the wrong state by the only word naming it.
    //
    // The assertion is on the words, because the words are the whole of the behaviour here, and
    // it fails on the old sentence rather than passing on any sentence that mentions the case.
    const row = {
      id: "order-1",
      status: "Paid",
      total: 500,
      refundStatus: "refunded",
      refundedMinor: 500_00,
      refundOwedMinor: null,
      settleThroughCase: true,
    };
    const sentence = refundReason(row);
    expect(sentence).toContain("was decided");
    expect(sentence).toContain("waiting for the hand payout to be recorded");
    // The status the case does not hold, in the only place the sentence could claim it.
    expect(sentence).not.toMatch(/case on this order is still open/i);
    // The instruction survives the rewording: settling it is still what closes it.
    expect(sentence).toContain("Open the case and settle it to close it.");
  });

  it("does not deny a provider check the flag never answered, on the row's own sentence", () => {
    // The row's arm is three-valued, and the third state is the one that costs money if it slips:
    // `canConfirmProvider` is `boolean | null` on the payload, and the check control renders only on
    // a truthy flag, so a null row shows no button. Saying "No provider check is available" there
    // denies a check nobody ruled out and sends an admin to pay by hand on top of a refund that may
    // already be on its way. Drive: widen this arm's `=== false` to `!== true` and this case is the
    // only one that moves - which is exactly what the panel-only case could not see.
    const personPriced = (canConfirmProvider: boolean | null) => ({
      id: "order-1",
      status: "Paid",
      total: 500,
      refundStatus: "manual",
      refundOwedMinor: 5_000,
      settleKind: "settle_person_priced" as const,
      canConfirmProvider,
    });

    expect(refundReason(personPriced(null))).toContain(
      "We could not tell whether a provider check applies to this row"
    );
    expect(refundReason(personPriced(null))).not.toContain("No provider check is available");
    // And the two answered states still say what they said.
    expect(refundReason(personPriced(false))).toContain("No provider check is available on this row");
    expect(refundReason(personPriced(true))).toContain('Use "Check provider refund" first');
  });

  it("says what has to happen, per state", () => {
    expect(refundReason({ id: "o", refundStatus: "manual" })).toBe(
      "The payment provider could not send this refund, so it has to be sent by hand."
    );
    // With the amount still on the record the sentence is followable, because "Finish it"
    // points at the figure on the same line.
    expect(
      refundReason({ id: "o", refundStatus: "manual_pending", refundOwedMinor: 45_000 })
    ).toContain("has not been finished");
    expect(refundReason({ id: "o", refundStatus: "pending", refundAttempts: 4 })).toContain(
      "after 4 attempts"
    );
    expect(refundReason({ id: "o", refundStatus: "pending", refundAttempts: 1 })).toContain(
      "after 1 attempt."
    );
    // An unknown state still lands somewhere a person can act on.
    expect(refundReason({ id: "o", refundStatus: "something-new" })).toContain("needs a person");
  });

  it("reads a row whose refund could not be attributed in the server's words, not its own", () => {
    // The queue row and the case route answer the same question for the same mark, so they use
    // the same sentence. A screen that composed its own would put two vocabularies on one state.
    const row = {
      id: "o",
      refundStatus: "manual",
      providerCheckNote: ORDER_REFUND_UNATTRIBUTED_MESSAGE,
    };
    expect(refundReason(row)).toBe(ORDER_REFUND_UNATTRIBUTED_MESSAGE);
    expect(refundReason(row)).not.toBe(
      "The payment provider could not send this refund, so it has to be sent by hand."
    );
    // The loss still speaks first: money the bank already took back is not a thing to go and
    // check at the provider, it is a thing not to pay.
    expect(refundReason({ ...row, handPayoutBlocked: "The bank took this payment back." })).toBe(
      "The bank took this payment back."
    );
  });

  it("sends a manual_pending row with no recorded amount to the order, not to a payout", () => {
    // One sentence for every manual_pending row told a person to "Finish it, or
    // record where the money went" on a row whose amount cell reads "No amount recorded":
    // "Finish it" has no object there, and the second half invites a payout the screen cannot
    // size, which is the one thing this queue exists to prevent.
    const noAmount = { id: "o", refundStatus: "manual_pending", refundOwedMinor: null };

    expect(refundOutstanding(noAmount)).toBeNull();
    expect(refundReason(noAmount)).toBe(
      "A hand refund was started on this order and the amount it was for is not recorded here. Open the order and read what has happened on the case before paying anything."
    );
    // It says the amount is gone from the record, not the money, and it never says "pay".
    expect(refundReason(noAmount)).not.toContain("Finish it");
    expect(refundReason(noAmount)).not.toContain("record where the money went");
  });

  it("keeps the followable sentence on a recorded amount that is fully settled", () => {
    // The branch next door. `refundOutstanding` returns 0 here - the cap is recorded
    // and the money has gone back - and the cell prints "Nothing left to refund". A null test
    // widened to a falsy one would give this row the no-amount sentence, which would be false
    // and would contradict the cell on the same line.
    const settled = {
      id: "o",
      refundStatus: "manual_pending",
      refundOwedMinor: 45_000,
      // The cap was written beside the marker at 0, and the money that went back since is the
      // whole cap: what is still owed is the difference, which is zero.
      refundSettledBaseMinor: 0,
      refundSettledMinor: 45_000,
    };

    expect(refundOutstanding(settled)).toBe(0);
    // Nothing is left to send, so "Finish it" points at nothing; recording where the money went
    // is the whole of what is left to do.
    expect(refundReason(settled)).toBe(
      "A hand refund was started and has not been finished. Record where the money went."
    );
    expect(refundReason(settled)).not.toContain("Finish it");
    expect(refundReason(settled)).not.toContain("not recorded here");
  });

  it("keeps the followable sentence when the amount is recorded", () => {
    // The other arm of the same switch: the figure is on the line, so the instruction has an
    // object and the two sentences cannot drift back into one.
    const withAmount = { id: "o", refundStatus: "manual_pending", refundOwedMinor: 45_000 };

    expect(refundOutstanding(withAmount)).not.toBeNull();
    expect(refundReason(withAmount)).toBe(
      "A hand refund was started and has not been finished. Finish it, or record where the money went."
    );
  });
});

describe("refundOutstanding", () => {
  it("reads the amount a person still has to send, not a subtraction that is always zero", () => {
    // Every path that commits a refund writes the whole order total into
    // refundedMinor as a reservation, so this row - a real queue row - used to
    // read 0.00 EGP owed while 150 was still to be sent.
    expect(
      refundOutstanding({ id: "o", total: 400, refundedMinor: 40000, refundOwedMinor: 15000 })
    ).toBe(150);
    // A hand refund the job recorded as the whole order.
    expect(refundOutstanding({ id: "o", total: 400, refundOwedMinor: 40000 })).toBe(400);
  });

  it("says a queued row has no usable amount instead of claiming it owes nothing", () => {
    // The day-one queue: refundOwedMinor absent, refundedMinor holding the whole
    // total as a reservation. This used to read "Nothing left to refund" and hide
    // the action, on an order that owed everything.
    expect(
      refundOutstanding({ id: "o", total: 400, refundedMinor: 40000, refundStatus: "manual" })
    ).toBeNull();
    expect(
      refundOutstanding({ id: "o", total: 400, refundedMinor: 40000, refundStatus: "manual_pending" })
    ).toBeNull();
    // The 0 the old arithmetic wrote is the same thing: nobody recorded an amount,
    // not "nothing owed".
    expect(
      refundOutstanding({ id: "o", total: 400, refundOwedMinor: 0, refundStatus: "manual" })
    ).toBeNull();
  });

  it("takes the money that already went back off a recorded cap", () => {
    // The cap is frozen when the row is queued and nothing lowers it when a
    // settlement lands, so a row queued at 400 with 150 settled since owes 250 -
    // which is what the settle route pays. The raw column would offer 400 again.
    expect(
      refundOutstanding({ id: "o", total: 400, refundOwedMinor: 40000, refundSettledMinor: 15000, refundStatus: "pending" })
    ).toBe(250);
    // Everything back: nothing left to send.
    expect(
      refundOutstanding({ id: "o", total: 400, refundOwedMinor: 40000, refundSettledMinor: 40000, refundStatus: "manual" })
    ).toBe(0);
    // A recorded amount on a pending row is what a person has to send.
    expect(
      refundOutstanding({ id: "o", total: 400, refundOwedMinor: 40000, refundStatus: "pending" })
    ).toBe(400);
    // A stuck pending row with no cap recorded stays unpriced: see the test above.
    expect(
      refundOutstanding({ id: "o", total: 400, refundedMinor: 50000, refundStatus: "pending" })
    ).toBeNull();
  });

  it("still subtracts for a row outside the queue's states", () => {
    expect(refundOutstanding({ id: "o", total: 400, refundedMinor: 0 })).toBe(400);
    expect(refundOutstanding({ id: "o", total: 400, refundedMinor: 25000 })).toBe(150);
    expect(refundOutstanding({ id: "o", total: 400, refundedMinor: 50000 })).toBe(0);
    expect(refundOutstanding({ id: "o" })).toBe(0);
  });
});

describe("waitedFor", () => {
  it("reads as time passed, and says when nothing was attempted", () => {
    expect(waitedFor(null)).toBe("not attempted yet");
    expect(waitedFor("not a date")).toBe("not attempted yet");
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    expect(waitedFor(ago(2 * 60 * 1000))).toBe("2 min ago");
    expect(waitedFor(ago(3 * 60 * 60 * 1000))).toBe("3 hours ago");
    expect(waitedFor(ago(25 * 60 * 60 * 1000))).toBe("1 day ago");
  });

  it("refuses a timestamp from before the order, instead of printing the distance to it", () => {
    // ORD-1209 read "last attempt 2538 days ago" while the row said no amount was recorded and the
    // queue said it could not be settled by hand: a default date rendered as a real elapsed time,
    // which tells an operator the row is ancient and maybe already handled. An attempt on an order
    // that did not exist yet is not an attempt.
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    expect(waitedFor("2020-01-02T00:00:00.000Z", "2026-12-01T00:00:00.000Z")).toBe("not attempted yet");
    // A real attempt, made after the order existed, still reads as time passed - the floor
    // refuses the impossible date, not the old one.
    expect(waitedFor(ago(2 * 60 * 60 * 1000), ago(30 * 24 * 60 * 60 * 1000))).toBe("2 hours ago");
    // An attempt exactly at the order's creation is the earliest an attempt can be.
    const created = ago(3 * 60 * 60 * 1000);
    expect(waitedFor(created, created)).toBe("3 hours ago");
    // No floor, or a floor that cannot be read, leaves the old answer: the screen is given the
    // order's creation by the queue, and a payload without it must not lose its elapsed time.
    expect(waitedFor(ago(25 * 60 * 60 * 1000), null)).toBe("1 day ago");
    expect(waitedFor(ago(25 * 60 * 60 * 1000), "not a date")).toBe("1 day ago");
  });
});

// What a person actually sees on the queue, rendered without a browser.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import RefundsTable from "../../apps/admin-ui/src/app/dashboard/refunds/RefundsTable";
import {
  recordOwedNeedsAFigure,
  recordOwedWouldBeRead,
  settleConfirmText,
  type RefundQueueRow,
} from "../../apps/admin-ui/src/utils/refund-queue";
const { resetRawCommandDoubles } = require("../helpers/raw-command");

import { isCashOnDelivery } from "@packages/utils/payment-method";
import { registrationAt } from "../helpers/route-table";

// Walk a rendered element tree for the buttons that carry a click handler. The
// component is a plain function, so this runs its own render without a browser.
const clicks = (node: any, found: any[] = []): any[] => {
  if (!node || typeof node !== "object") return found;
  if (Array.isArray(node)) {
    node.forEach((child) => clicks(child, found));
    return found;
  }
  if (typeof node.props?.onClick === "function") found.push(node.props.onClick);
  if (node.props?.children) clicks(node.props.children, found);
  return found;
};

describe("the refund queue table", () => {
  const row = {
    id: "66f1a2b3c4d5e6f708091234",
    status: "Cancelled",
    total: 400,
    refundStatus: "manual",
    refundNote: "transfer_reversal_failed",
    refundOwedMinor: 40000,
    canSettle: true,
    refundAttempts: 2,
    refundLastAttemptAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    refundedMinor: 0,
    user: { id: "u1", name: "Nour", email: "nour@example.com" },
    shop: { id: "s1", name: "Cairo Crafts" },
  };

  it("says nothing was attempted on a row whose timestamp predates the order", () => {
    // The rendered row, not the helper: the table has to pass the order's creation through, or the
    // helper's floor never sees it. This row is ORD-1209's shape - a default date years before the
    // order, no amount recorded, nothing a person can settle from here.
    const html = renderToStaticMarkup(
      React.createElement(RefundsTable, {
        rows: [
          {
            ...row,
            refundOwedMinor: null,
            canSettle: false,
            refundAttempts: 0,
            createdAt: "2026-12-01T10:00:00.000Z",
            refundLastAttemptAt: "2020-01-02T00:00:00.000Z",
          },
        ],
      }),
    );

    expect(html).toContain("not attempted yet");
    expect(html).not.toContain("days ago");
  });

  it("carries the control that records the amount, on the row that says none is recorded", () => {
    // The refusal that sends a person here says "record what is owed on the order first". A route
    // that exists but is not on this row leaves the row stuck for a different reason, so the control
    // is asserted where the person actually is: the row whose amount cell reads "No amount recorded".
    const capless = {
      ...row,
      refundOwedMinor: null,
      canSettle: false,
      refundUnattributedAt: "2026-12-01T10:00:00.000Z",
      openCaseId: "case-1",
    };
    const withControl = renderToStaticMarkup(
      React.createElement(RefundsTable, { rows: [capless], onRecordOwed: () => {} }),
    );
    expect(withControl).toContain("No amount recorded");
    expect(withControl).toContain("data-record-owed-amount");
    expect(withControl).toContain("Record it");
    // The amount box starts empty, not at 0: a typed 0 is a recorded zero and a blank is "not
    // recorded", and the route keeps those two apart.
    expect(withControl).not.toContain('value="0"');
    // No reason box: the route this posts to records the admin and the figures in its case event
    // and takes no free text, and a box whose value went nowhere would be a lie on the screen.
    expect(withControl).not.toContain("data-record-owed-reason");

    // No handler, no control: the queue is rendered by tests and by other callers without one.
    const withoutHandler = renderToStaticMarkup(React.createElement(RefundsTable, { rows: [capless] }));
    expect(withoutHandler).toContain("No amount recorded");
    expect(withoutHandler).not.toContain("data-record-owed-amount");
  });

  it("offers the control only where the order is marked and there is a case to record on", () => {
    // Both halves are the route's own preconditions: it refuses a case it cannot find and an order
    // whose payment is not marked. A row that fails either one would offer a button whose only
    // possible answer is a refusal, so neither gets the control.
    const render = (over: Record<string, any>) =>
      renderToStaticMarkup(
        React.createElement(RefundsTable, {
          rows: [{ ...row, refundOwedMinor: null, canSettle: false, ...over }],
          onRecordOwed: () => {},
        }),
      );

    expect(render({ refundUnattributedAt: "2026-12-01T10:00:00.000Z", openCaseId: "case-1" })).toContain(
      "data-record-owed-amount",
    );
    // Marked, but no open case to write the figure on.
    expect(render({ refundUnattributedAt: "2026-12-01T10:00:00.000Z", openCaseId: null })).not.toContain(
      "data-record-owed-amount",
    );
    // An open case, but the payment is not marked, so the clear route answers 409.
    expect(render({ refundUnattributedAt: null, openCaseId: "case-1" })).not.toContain(
      "data-record-owed-amount",
    );
  });

  it("offers no control on a row whose status makes a recorded cap inert", () => {
    // refundStillOwedMinor answers zero for a refunded or disputed order by policy, so a cap
    // recorded there is never read and the only durable effect of the clear would be that the mark
    // disappears - the mark being the record that the provider and the order disagree. The render
    // condition asks recordOwedWouldBeRead for that reason. In the table as it stands such a row
    // does not even reach this cell (refundOutstanding returns null only for the three queued
    // statuses), which is why this asserts the control is absent rather than a sentence explaining
    // it: there is no row on which to read one.
    const html = renderToStaticMarkup(
      React.createElement(RefundsTable, {
        rows: [
          {
            ...row,
            refundOwedMinor: null,
            canSettle: false,
            refundStatus: "refunded",
            refundUnattributedAt: "2026-12-01T10:00:00.000Z",
            openCaseId: "case-1",
          },
        ],
        onRecordOwed: () => {},
      }),
    );
    expect(html).not.toContain("data-record-owed-amount");
    expect(recordOwedWouldBeRead({ ...row, refundStatus: "refunded" })).toBe(false);
    expect(recordOwedWouldBeRead({ ...row, refundStatus: "disputed" })).toBe(false);
    expect(recordOwedWouldBeRead({ ...row, refundStatus: "manual" })).toBe(true);
    expect(recordOwedWouldBeRead({ ...row, refundStatus: "manual_pending" })).toBe(true);
  });

  it("refuses a blank amount in the page rather than sending it", () => {
    // The route reads an absent figure as the plain clear every other caller sends, so a blank box
    // sent as an empty string would clear the mark and record nothing - the typo-is-a-clear defect
    // in its second shape. The page refuses the blank; every other shape goes to the route.
    expect(recordOwedNeedsAFigure("")).toMatch(/piastres/);
    expect(recordOwedNeedsAFigure("   ")).toMatch(/piastres/);
    expect(recordOwedNeedsAFigure(undefined as any)).toMatch(/piastres/);
    // Not this helper's job: the route refuses these, and a second parser here would be a weaker
    // copy of the one that already answers 400 with a sentence naming the order's own figures.
    expect(recordOwedNeedsAFigure("0")).toBeNull();
    expect(recordOwedNeedsAFigure("abc")).toBeNull();
    expect(recordOwedNeedsAFigure("25000")).toBeNull();
  });

  it("shows the order, the money still owed, why it is there and the provider's reason", () => {
    const html = renderToStaticMarkup(React.createElement(RefundsTable, { rows: [row] }));

    // A row with no number keeps the fragment, in the shape the shared helper prints it:
    // six characters, upper case. It used to print eight raw characters of the id, which
    // is not a reference anyone can read down a phone and not the fallback the order page
    // behind this link shows for the same row.
    expect(html).toContain(">#091234<");
    expect(html).not.toContain(">#08091234<");
    expect(html).toContain('href="/order/66f1a2b3c4d5e6f708091234"');
    expect(html).toContain("Nour");
    // The address is broken at a hint rather than mid-character (this PR's change),
    // so the visible text is asserted in its parts plus the hint itself.
    expect(html).toContain("nour<wbr/>@example.com");
    expect(html).toContain("Cairo Crafts");
    expect(html).toContain("400.00 EGP");
    expect(html).toContain("sent by hand");
    expect(html).toContain("transfer_reversal_failed");
    expect(html).toContain("3 hours ago");
  });

  it("names the order the way the rest of admin names it, when the row carries a number", () => {
    // The queue's row read "#475ec0b4" while the order page behind the same link read
    // "Order ORD-1044": one order, two names, and the queue's was the one a person
    // cannot say out loud. The row now prints the shared reference.
    const html = renderToStaticMarkup(
      React.createElement(RefundsTable, { rows: [{ ...row, orderNumber: "ORD-1044" }] })
    );

    expect(html).toContain("ORD-1044");
    expect(html).not.toContain("#091234");
    // The link still loads the order by its id: the number is a label, not a key.
    expect(html).toContain('href="/order/66f1a2b3c4d5e6f708091234"');
  });

  it("says nothing is left to refund in words, not as a zero", () => {
    const html = renderToStaticMarkup(
      React.createElement(RefundsTable, {
        // A row whose money really is all back: words, not a zero that reads like
        // a number someone still has to act on.
        rows: [{ ...row, refundStatus: "refunded", refundedMinor: 40000, refundOwedMinor: null }],
      })
    );
    expect(html).toContain("Nothing left to refund");
    expect(html).not.toContain("0.00 EGP");
  });

  it("shows the row the record cannot place with the server's sentence and no payout button", () => {
    // The row is on the screen for the first time in this change, and the screen's own generic
    // words would send a person looking for a refund to send. It carries the sentence the case
    // routes already return, and the server withholds canSettle on the same stamp, so the row
    // cannot offer a payout the amount still owed cannot price.
    const html = renderToStaticMarkup(
      React.createElement(RefundsTable, {
        rows: [
          {
            ...row,
            refundStatus: "manual",
            canSettle: false,
            needsProviderCheck: true,
            providerCheckNote: ORDER_REFUND_UNATTRIBUTED_MESSAGE,
          },
        ],
      }),
    );

    expect(html).toContain("could not be attributed to an order");
    // The sentence has to leave the row with the action that actually ends this state on this
    // tree - clearing the mark on the order's case - rather than ending on what cannot be worked
    // out, or naming a route that does not exist here yet.
    // Up to the apostrophe: the rendered markup escapes it.
    expect(html).toContain("Clear the unattributed refund on the order");
    expect(html).not.toContain("could not send this refund, so it has to be sent by hand");
    expect(html).not.toContain("Record a hand payout");
    expect(html).not.toContain("Mark settled");
  });

  it("tells the person which job a settleable row is, in the button and in the reason", () => {
    // Row 905. "manual" and a stuck "pending" are two different jobs - pay a buyer
    // nothing was sent to, or confirm a payout that may already have gone - and one
    // button reading "Mark settled" left the difference to a note a person wrote.
    const manual = renderToStaticMarkup(
      React.createElement(RefundsTable, {
        rows: [{ ...row, settleKind: "pay_by_hand", refundNote: null }],
        onSettle: () => {},
      }),
    );
    expect(manual).toContain("Record a hand payout");
    // Cash on delivery: no provider refund was attempted, so the row says that and not
    // that one was refused - and it never asks for a provider check it cannot answer.
    expect(manual).toContain("no provider refund was attempted");
    expect(manual).not.toContain("Nothing was sent");
    expect(manual).not.toContain("Confirm, then record it");

    const pending = renderToStaticMarkup(
      React.createElement(RefundsTable, {
        rows: [
          {
            ...row,
            refundStatus: "pending",
            refundAttempts: 4,
            settleKind: "confirm_provider_first",
            refundNote: null,
          },
        ],
        onSettle: () => {},
      }),
    );
    expect(pending).toContain("Confirm, then record it");
    expect(pending).toContain("Check it at the provider");
    expect(pending).not.toContain("Record a hand payout");
  });

  it("hands the settle action the row's own status, so the page asks the right question", () => {
    // The wiring this test exists for: the page chooses its wording from the
    // status argument, so a table that passed only the id asked a stuck pending
    // row "Have you already sent this refund?" - the opposite of what the route
    // records there.
    const calls: any[] = [];
    const tree: any = RefundsTable({
      rows: [
        { ...row, id: "pending-row", refundStatus: "pending", refundAttempts: 4, canSettle: true },
        { ...row, id: "manual-row", refundStatus: "manual", canSettle: true },
      ],
      onSettle: (id: string, status?: string | null) => calls.push([id, status]),
    } as any);
    const handlers = clicks(tree);
    expect(handlers.length).toBeGreaterThanOrEqual(2);
    handlers.forEach((handler: any) => handler());
    expect(calls).toEqual([
      ["pending-row", "pending"],
      ["manual-row", "manual"],
    ]);
  });

  it("wraps a long address and a long note instead of widening the page", () => {
    const html = renderToStaticMarkup(
      React.createElement(RefundsTable, {
        rows: [
          {
            ...row,
            user: { ...row.user, email: "a-very-long-address-that-would-otherwise-widen-the-page@example.com" },
            refundNote: "x".repeat(120),
          },
        ],
      })
    );
    expect(html).toContain("break-words");
    // The hint is what the wrapping rests on: without it a long address breaks
    // mid-character again, and this case is the one that should notice.
    expect(html).toContain("<wbr/>");
  });

  it("says the queue is empty, and says so differently when it could not be read", () => {
    expect(renderToStaticMarkup(React.createElement(RefundsTable, { rows: [] }))).toContain(
      "No refund needs a person right now."
    );
    expect(
      renderToStaticMarkup(React.createElement(RefundsTable, { rows: [], error: "boom" }))
    ).toContain("could not be read");
  });
});

// Which rows a person can settle is the server's answer, not the screen's: the
// screen renders `canSettle` and the route enforces the same rule, so the two
// cannot drift into a button the route refuses.
describe("which queue rows a person can settle", () => {
  const queueRow = (over: any) => ({
    id: "o1",
    status: "Cancelled",
    total: 400,
    refundedMinor: 40000,
    ...over,
  });

  it("lists one row per drifted payment, not one per order on it, and leaves the order stamp out of the same payment", async () => {
    // Row 1682. A payment-level drift is one fact about one payment - `payment_drifts` holds it
    // once - so listing every order that hangs off the payment put N copies of one fact on page
    // one. The representative is the lowest order id on the payment, chosen deterministically, and
    // the order-stamp arm excludes a payment the payment-level row already speaks for, so the same
    // drift cannot be counted twice: once as the payment's row and once per stamped order.
    // Two reads now: the uncleared set (which picks the representative) and the any-row set
    // (which the stamp arm excludes against). Both name this payment, which is the state before
    // any clear.
    db.payment_drifts.findMany
      .mockImplementationOnce(() => Promise.resolve([{ paymentIntentId: "pi-drifted" }]))
      .mockImplementationOnce(() => Promise.resolve([{ paymentIntentId: "pi-drifted" }]));
    db.order_cases.findMany.mockResolvedValue([]);
    // The representatives are asked for first, with the intent selected; the queue's own page query
    // comes second. `mockImplementationOnce` twice rather than an implementation, so nothing this
    // case installs can answer for the next one.
    db.orders.findMany
      .mockImplementationOnce(() =>
        Promise.resolve([
          { id: "order-a", paymentIntentId: "pi-drifted" },
          { id: "order-b", paymentIntentId: "pi-drifted" },
          { id: "order-c", paymentIntentId: "pi-drifted" },
        ]),
      )
      .mockImplementationOnce(() =>
        Promise.resolve([queueRow({ refundStatus: "refunded", paymentIntentId: "pi-drifted" })]),
      );
    db.orders.count.mockResolvedValue(1);

    await call();

    const where = db.orders.findMany.mock.calls[1][0].where;
    const representativeArm = (where.OR as Record<string, any>[]).find(
      (clause) => clause.id?.in !== undefined,
    );
    expect(representativeArm).toBeDefined();
    // One row for the payment, and it is the first order rather than all three.
    expect(representativeArm!.id.in).toEqual(["order-a"]);

    const stampArm = (where.OR as Record<string, any>[]).find(
      (clause) => "refundUnattributedAt" in clause,
    );
    expect(stampArm).toBeDefined();
    // The same payment is out of the stamp arm, which is what stops the double count. A payment
    // with no uncleared payment-level row still lists through that arm.
    // The exclusion carries two arms: the payment's row keeps its stamps out, and an order with no
    // `paymentIntentId` at all (optional column, written before checkout recorded one) stays in,
    // which a bare `notIn` would drop.
    const stampExclusion = (stampArm!.OR as Record<string, any>[]).find(
      (clause) => clause.paymentIntentId?.notIn !== undefined,
    );
    expect(stampExclusion!.paymentIntentId).toEqual({ notIn: ["pi-drifted"] });
    expect(
      (stampArm!.OR as Record<string, any>[]).some(
        (clause) => clause.paymentIntentId?.isSet === false,
      ),
    ).toBe(true);
  });

  it("keeps a stamped order whose own refund is still pending, because the payment's row cannot say it", async () => {
    // Row todo-01MAVDYE83TQY3149DHQX6JVP7, second residue. The collapse is right for the drift: one
    // payment, one row, and listing every stamped order on it put N copies of one fact on page one.
    // It is wrong for an order-level state the payment's row does not carry. `pending` at zero
    // attempts is listed by no other arm - the queue's listed states are manual, manual_pending and
    // unverified, and the pending arm above needs the stuck threshold - so hiding it here hid it
    // everywhere: a person opening the payment's representative row never learned that one of its
    // orders was waiting on a refund.
    db.payment_drifts.findMany
      .mockImplementationOnce(() => Promise.resolve([{ paymentIntentId: "pi-drifted" }]))
      .mockImplementationOnce(() => Promise.resolve([{ paymentIntentId: "pi-drifted" }]));
    db.order_cases.findMany.mockResolvedValue([]);
    db.orders.findMany
      .mockImplementationOnce(() =>
        Promise.resolve([{ id: "order-a", paymentIntentId: "pi-drifted" }]),
      )
      .mockImplementationOnce(() =>
        Promise.resolve([
          queueRow({ id: "order-a", refundStatus: "refunded", paymentIntentId: "pi-drifted" }),
          queueRow({ id: "order-b", refundStatus: "pending", paymentIntentId: "pi-drifted" }),
        ]),
      );
    db.orders.count.mockResolvedValue(2);

    await call();

    const where = db.orders.findMany.mock.calls[1][0].where;
    const stampArm = (where.OR as Record<string, any>[]).find(
      (clause) => "refundUnattributedAt" in clause,
    );
    // The exact shape, not the presence of a clause: the exception is the pending status and
    // nothing wider. A blanket widening of the exclusion would put every stamped order on a
    // drifted payment back in the queue, which is the double count row 1682 removed.
    const arms = stampArm!.OR as Record<string, any>[];
    expect(arms).toHaveLength(3);
    expect(arms[0]).toEqual({ paymentIntentId: { notIn: ["pi-drifted"] } });
    expect(arms[1]).toEqual({ refundStatus: "pending" });
    expect(arms[2]).toEqual({ paymentIntentId: { isSet: false } });
  });

  it("keeps the payment's other stamped orders out of the queue after its drift row is cleared", async () => {
    // The state the first version of this cut got wrong, and the reason the exclusion is built from
    // every payment_drifts row rather than the uncleared ones. A person clears the payment's row -
    // the route clears the payment row and ONE order's stamp (`{ id: order.id }`) - so the uncleared
    // set is empty while the sibling orders still carry their stamps. An exclusion built from that
    // set becomes `notIn: []`, and every sibling lists again, one per order: the fan-out returns one
    // clear later. Worse than the display, each sibling is a row the clear route will price again.
    db.payment_drifts.findMany
      .mockImplementationOnce(() => Promise.resolve([])) // uncleared: the row was just cleared
      .mockImplementationOnce(() => Promise.resolve([{ paymentIntentId: "pi-drifted" }])); // any row
    db.order_cases.findMany.mockResolvedValue([]);
    // One orders call, not two: with nothing uncleared there is no representative to look up, so the
    // queue's own page query is the only read. One `Once`, because a queued implementation the code
    // never consumes leaks into the next case in this file.
    db.orders.findMany.mockImplementationOnce(() => Promise.resolve([]));
    db.orders.count.mockResolvedValue(0);

    await call();

    const where = db.orders.findMany.mock.calls[0][0].where;
    const representativeArm = (where.OR as Record<string, any>[]).find(
      (clause) => clause.id?.in !== undefined,
    );
    // Nothing to represent: the drift is cleared.
    expect(representativeArm!.id.in).toEqual([]);
    const stampArm = (where.OR as Record<string, any>[]).find(
      (clause) => "refundUnattributedAt" in clause,
    );
    // And the siblings stay out, because the payment still has a drift row.
    // The exclusion carries two arms: the payment's row keeps its stamps out, and an order with no
    // `paymentIntentId` at all (optional column, written before checkout recorded one) stays in,
    // which a bare `notIn` would drop.
    const stampExclusion = (stampArm!.OR as Record<string, any>[]).find(
      (clause) => clause.paymentIntentId?.notIn !== undefined,
    );
    expect(stampExclusion!.paymentIntentId).toEqual({ notIn: ["pi-drifted"] });
    expect(
      (stampArm!.OR as Record<string, any>[]).some(
        (clause) => clause.paymentIntentId?.isSet === false,
      ),
    ).toBe(true);
  });

  it("skips a refused order when it picks the payment's representative", async () => {
    // The representative has to be a row the queue may actually show. A case that decided the buyer
    // is owed nothing takes its order out of every other arm, so a representative chosen without
    // that exclusion would put a refused row back on the screen as the payment's face.
    db.payment_drifts.findMany
      .mockImplementationOnce(() => Promise.resolve([{ paymentIntentId: "pi-drifted" }]))
      .mockImplementationOnce(() => Promise.resolve([{ paymentIntentId: "pi-drifted" }]));
    db.order_cases.findMany.mockImplementation((args: any) =>
      Promise.resolve(
        args?.where?.decisionOutcome === "no_refund" ? [{ orderId: "order-a" }] : [],
      ),
    );
    db.orders.findMany
      .mockImplementationOnce(() =>
        Promise.resolve([
          { id: "order-a", paymentIntentId: "pi-drifted" },
          { id: "order-b", paymentIntentId: "pi-drifted" },
        ]),
      )
      .mockImplementationOnce(() => Promise.resolve([]));
    db.orders.count.mockResolvedValue(0);

    await call();

    const where = db.orders.findMany.mock.calls[1][0].where;
    const representativeArm = (where.OR as Record<string, any>[]).find(
      (clause) => clause.id?.in !== undefined,
    );
    expect(representativeArm!.id.in).toEqual(["order-b"]);
  });

  it("lists a row the provider and the record disagree on, and says it needs checking rather than paying", async () => {
    // The row that had no arm: the drift handler stamps refundUnattributedAt and leaves the status
    // as it found it, so a row whose refund still reads issued matched none of the three arms and no
    // screen showed it. The fourth arm is the stamp itself.
    // A refused case in the same read, so the arm's own exclusion is observable rather than
    // vacuous: with no refused ids the clause is correctly absent and the mutation that removes
    // it changes nothing.
    db.order_cases.findMany.mockImplementation((args: any) =>
      Promise.resolve(
        args?.where?.decisionOutcome === "no_refund" ? [{ orderId: "order-refused" }] : [],
      ),
    );
    db.orders.findMany.mockResolvedValue([
      // "manual" on purpose: this row would be settleable on its status alone, so the stamp is
      // the only thing standing between it and a hand payout recorded from the queue.
      queueRow({
        refundStatus: "manual",
        refundAttempts: 1,
        refundedMinor: 30000,
        refundSettledMinor: 20000,
        refundUnattributedAt: new Date("2026-12-13T09:00:00Z"),
        openCaseId: "case-1",
      }),
    ]);
    db.orders.count.mockResolvedValue(1);

    const res = await call();

    // The filter, not just the row: the fourth arm is what brings a drifted row here, so the
    // clause has to match it and has to leave an ordinary row alone. Without this assertion the
    // case is green with the arm deleted, because the fake answers whatever it is told.
    const where = db.orders.findMany.mock.calls[0][0].where;
    const driftClause = (where.OR as Record<string, any>[]).find(
      (clause) => "refundUnattributedAt" in clause,
    );
    expect(driftClause).toBeDefined();
    // `isSet: true` is Prisma's "column is not null": a drifted row carries the stamp, an
    // ordinary row does not, so the same clause sorts them apart.
    // Read back out of the mock's arguments, not trusted from a fixture: two absences, asserted the
    // same way. No status filter, because the row this arm exists for reads "refunded" on the order
    // and filtering on the statuses the other arms read would leave it listing rows they already
    // list. And no loss clause, because this is a display arm: a drifted row that also carries a
    // recorded loss is still a row where the two records disagree, and the hand-payout guard refuses
    // the payout on the loss. Only the refused case is excluded, because nothing is owed there.
    // `not: null`, not `isSet: true`: the clear writes an explicit null (`cases.ts:2712`), and isSet
    // matches that, so the old clause listed every order that had ever been cleared. This is the
    // filter that sorts a drifted row from an ordinary one, so it has to be the clause that matches a
    // value and not the one that also matches the cleared shape.
    expect(driftClause).toMatchObject({ refundUnattributedAt: { not: null } });
    expect(driftClause).not.toHaveProperty("refundStatus");
    expect(JSON.stringify(driftClause)).not.toContain("chargebackLost");
    // The one thing it does exclude, read out of the same clause.
    expect(driftClause!.id).toEqual({ notIn: ["order-refused"] });
    expect(queueRow({ refundUnattributedAt: new Date() }).refundUnattributedAt).toBeInstanceOf(Date);
    expect(queueRow({}).refundUnattributedAt).toBeFalsy();

    const row = body(res).orders[0];
    expect(row.needsProviderCheck).toBe(true);
    // Not a payout: the drift is a fact to check at the provider before anything is recorded, so
    // the queue does not offer one. This is the assertion the gate exists for - a "manual" row is
    // settleable, and the stamp is what takes the button away.
    expect(row.canSettle).toBe(false);
    // And it says why in the server's words, the sentence both case routes return for this mark,
    // rather than falling through to the screen's generic "needs a person".
    expect(row.providerCheckNote).toBe(ORDER_REFUND_UNATTRIBUTED_MESSAGE);
  });

  it("carries the provider's last reading, because the hand-payout sentence is chosen from it", async () => {
    // The row has to carry the state or the sentence reads a field the server never sends - the
    // defect this row family exists for. It is the same row the panel's hand-payout arm asks about.
    db.orders.findMany.mockResolvedValue([
      queueRow({ refundStatus: "manual", refundOwedMinor: 50000, refundProviderState: "unknown" }),
    ]);
    db.orders.count.mockResolvedValue(1);

    const res = await call();

    expect(body(res).orders[0].refundProviderState).toBe("unknown");
  });

  it("does not mark an ordinary row as needing the provider checked", async () => {
    db.orders.findMany.mockResolvedValue([queueRow({ refundStatus: "manual", refundOwedMinor: 5000 })]);
    db.orders.count.mockResolvedValue(1);

    const res = await call();

    expect(body(res).orders[0].needsProviderCheck).toBe(false);
    expect(body(res).orders[0].canSettle).toBe(true);
    // Nothing to explain, so the row keeps the sentence its state already gives it.
    expect(body(res).orders[0].providerCheckNote).toBeNull();
  });

  it("warns a refused SEND in the send's words, with the check control withheld", async () => {
    db.orders.findMany.mockResolvedValue([
      queueRow({
        refundStatus: "manual",
        refundOwedMinor: 50000,
        refundedMinor: 50000,
        refundProviderRefusedAt: new Date("2026-12-19T09:00:00Z"),
        refundRefusalKind: "refused_send",
        // A provider this row could be confirmed against, for the same reason the refused-check
        // case below sets one: without it the control is absent whatever the refusal says, and the
        // assertion would pass on a row where withholding was never the question.
        paymentMethod: "Credit Card",
        paymentIntentId: "pi_readable",
      }),
    ]);
    db.orders.count.mockResolvedValue(1);

    const res = await call();
    const row = body(res).orders[0];

    expect(row.needsProviderCheck).toBe(true);
    // The send's sentence, which names the refusal and the double-pay risk.
    expect(row.providerCheckNote).toBe(PROVIDER_REFUSED_REFUND_OPERATOR_LINE);
    expect(row.canSettle).toBe(true);
    expect(refundReason(row as any)).toBe(PROVIDER_REFUSED_REFUND_OPERATOR_LINE);
    // Asking the provider again cannot change an answer it already gave, so the control goes.
    expect(row.canConfirmProvider).toBe(false);
  });

  it("warns a refused CHECK in the check's words, because no send was attempted", async () => {
    // The row the cancel door writes when the refund-state read answers permanently (#2904): status
    // `manual`, no stamp, and the kind column saying which refusal it was. Without the column this
    // row fell past every arm and the queue printed "the provider could not send this refund" - a
    // send that never happened - while the order's own note said the check was refused.
    db.orders.findMany.mockResolvedValue([
      queueRow({
        refundStatus: "manual",
        refundOwedMinor: 50000,
        refundedMinor: 50000,
        refundProviderRefusedAt: null,
        refundRefusalKind: "refused_check",
        // A provider this row could be confirmed against: without one the control is absent for a
        // reason that has nothing to do with the refusal, and the assertion below would pass on a
        // row where withholding was never the question.
        paymentIntentId: "pi_readable",
      }),
    ]);
    db.orders.count.mockResolvedValue(1);

    const res = await call();
    const row = body(res).orders[0];

    expect(row.needsProviderCheck).toBe(true);
    // The check's own sentence: it names the check, and it still carries the warning that stops a
    // person paying twice. It does not claim a send was refused, because none was attempted.
    expect(row.providerCheckNote).toBe(REFUND_PROVIDER_REFUSED_NOTE);
    expect(row.providerCheckNote).toMatch(/check the provider's dashboard/i);
    expect(row.providerCheckNote).not.toMatch(/could not send/i);
    expect(refundReason(row as any)).toBe(REFUND_PROVIDER_REFUSED_NOTE);
    expect(row.canConfirmProvider).toBe(false);
  });

  it("prints the check's sentence over the send's when the sweep's row carries both marks", async () => {
    // The sweep's permanent-read arm writes the stamp AND the kind, so this is the row that used to
    // print the send's line for a refusal of the check. The arm order is the assertion: the kind is
    // asked first, so the check's sentence wins even though the stamp is set.
    db.orders.findMany.mockResolvedValue([
      queueRow({
        refundStatus: "manual",
        refundOwedMinor: 50000,
        refundedMinor: 50000,
        refundProviderRefusedAt: new Date("2026-12-19T09:00:00Z"),
        refundRefusalKind: "refused_check",
        paymentMethod: "Credit Card",
        paymentIntentId: "pi_readable",
      }),
    ]);
    db.orders.count.mockResolvedValue(1);

    const res = await call();
    const row = body(res).orders[0];

    expect(row.providerCheckNote).toBe(REFUND_PROVIDER_REFUSED_NOTE);
    expect(row.providerCheckNote).not.toBe(PROVIDER_REFUSED_REFUND_OPERATOR_LINE);
    expect(row.canConfirmProvider).toBe(false);
  });

  it("asks the query for the refusal kind its note is chosen from", async () => {
    // The three cases above set the kind on the row the mocked read resolves, and a mock answers the
    // whole row whatever the query selected - so they prove the reader and cannot prove the query.
    // This one reads the select the handler actually passed, which is the half that was missing: with
    // the column dropped, every note case above stays green and the queue still prints the send's
    // line for a refused check, because `refundRefusalKindOf` is handed a row that never carried one.
    db.orders.findMany.mockResolvedValue([
      queueRow({
        refundStatus: "manual",
        refundOwedMinor: 50000,
        refundedMinor: 50000,
        refundProviderRefusedAt: null,
        refundRefusalKind: "refused_check",
        paymentIntentId: "pi_readable",
      }),
    ]);
    db.orders.count.mockResolvedValue(1);

    const res = await call();

    const select = db.orders.findMany.mock.calls[0][0].select;
    expect(select.refundRefusalKind).toBe(true);
    // The pair, because the kind is only meaningful beside the stamp it belongs to: a select asking
    // for one and not the other answers half the question, and the note is chosen from both.
    expect(select.refundProviderRefusedAt).toBe(true);
    // And the sentence those two columns are for, on the same run: a case that only read the select
    // could pass on a handler that selected the column and never asked it.
    expect(body(res).orders[0].providerCheckNote).toBe(REFUND_PROVIDER_REFUSED_NOTE);
  });

  it("leaves a hand refund nobody refused with the ordinary sentence and the control", async () => {
    // The trap in the other direction: cash, `no-provider` and a hand refund nobody refused are all
    // `manual` with a null kind, and none of them may pick up the check sentence. Null means no
    // refusal - which is why the column is an enum and not a read of the stamp's absence.
    db.orders.findMany.mockResolvedValue([
      queueRow({
        refundStatus: "manual",
        refundOwedMinor: 50000,
        refundedMinor: 50000,
        refundProviderRefusedAt: null,
        refundRefusalKind: null,
      }),
    ]);
    db.orders.count.mockResolvedValue(1);

    const res = await call();
    const row = body(res).orders[0];

    expect(row.needsProviderCheck).toBe(false);
    expect(row.providerCheckNote).toBeNull();
    expect(refundReason(row as any)).not.toBe(REFUND_PROVIDER_REFUSED_NOTE);
    expect(refundReason(row as any)).not.toBe(PROVIDER_REFUSED_REFUND_OPERATOR_LINE);
  });

  it("warns on a row nobody could read, in words that do not claim the provider refused", async () => {
    db.orders.findMany.mockResolvedValue([
      queueRow({
        refundStatus: "unverified",
        paymentIntentId: "pi_readable",
        refundOwedMinor: 50000,
        refundedMinor: 50000,
      }),
    ]);
    db.orders.count.mockResolvedValue(1);

    const res = await call();
    const row = body(res).orders[0];

    expect(row.needsProviderCheck).toBe(true);
    expect(row.providerCheckNote).toBe(REFUND_PROVIDER_UNREAD_NOTE);
    expect(row.providerCheckNote).not.toBe(REFUND_PROVIDER_REFUSED_NOTE);
  });

  it("sends a drift row with no open case to the provider, instead of naming a screen it does not have", async () => {
    // The row reaches this sentence when the payment carries no case at all, not when this order
    // alone has none: it hands over a case from another order on the payment when there is exactly
    // one, and names the several-cases state when there is more than one. What is left here is the
    // payment with no case anywhere, and the shared sentence's exit - "clear the unattributed refund
    // on the order's case" - names a door it does not have. The provider half is the only way out,
    // so the row says that and no more.
    db.orders.findMany.mockResolvedValue([
      queueRow({
        refundStatus: "manual",
        refundOwedMinor: 50000,
        refundedMinor: 50000,
        refundUnattributedAt: new Date("2026-12-13T09:00:00Z"),
        openCaseId: null,
      }),
    ]);
    db.orders.count.mockResolvedValue(1);

    const row = body(await call()).orders[0];

    expect(row.providerCheckNote).toBe(ORDER_REFUND_UNATTRIBUTED_MESSAGE_WITHOUT_CASE);
    expect(row.providerCheckNote).not.toContain("on the order's case");
    // The word, held in the words. `toBe` the constant holds the sentence against itself and passes
    // for any wording at all - including the one this row was filed for, "this order has no case to
    // clear the mark on", which read as a claim about a case that exists on an order whose case is
    // merely decided. Nothing in the row's state separates the two states, so no assertion on state
    // can catch it; only this one can, and without it a revert of the wording is invisible here.
    expect(row.providerCheckNote).toContain("no open case");
    expect(row.openCaseId).toBeNull();
  });

  it("hands over a case from another order on the payment, and names the order it belongs to", async () => {
    // The row is built from the payment's representative order, and the case does not have to be
    // that order's. The clear route derives its order from the case and asks the drift of the
    // payment, so a sibling's case passes every guard on the route - and before this the queue
    // offered no control on exactly the rows the route would have accepted. What the row must also
    // carry is the order the case belongs to, because that is the order the route prices a figure
    // against, and a screen that does not name it asks a person to type against a figure it never
    // shows them.
    db.payment_drifts.findMany
      .mockImplementationOnce(() => Promise.resolve([{ paymentIntentId: "pi-drifted" }]))
      .mockImplementationOnce(() => Promise.resolve([{ paymentIntentId: "pi-drifted" }]));
    db.order_cases.findMany.mockResolvedValue([]);
    db.orders.findMany
      .mockImplementationOnce(() =>
        Promise.resolve([
          // The representative, and it carries no case of its own.
          { id: "order-a", paymentIntentId: "pi-drifted", openCaseId: null, orderNumber: "ORD-1021" },
          { id: "order-b", paymentIntentId: "pi-drifted", openCaseId: "case-b", orderNumber: "ORD-1013" },
        ]),
      )
      .mockImplementationOnce(() =>
        Promise.resolve([
          queueRow({
            refundStatus: "manual",
            paymentIntentId: "pi-drifted",
            refundUnattributedAt: new Date("2026-12-13T09:00:00Z"),
            openCaseId: null,
          }),
        ]),
      );
    db.orders.count.mockResolvedValue(1);

    const row = body(await call()).orders[0];

    // The control's gate, handed the case the route will accept.
    expect(row.openCaseId).toBe("case-b");
    // And the order that case belongs to, which is not the row's own.
    expect(row.openCaseOrderNumber).toBe("ORD-1013");
    // The sentence follows the same fact: there is a case to clear the mark on, so it names one.
    // And it is not the shared sentence, because the shared one's exit says "on the order's case" -
    // which on this row is an order the case is not on. The sentence names the order the case
    // belongs to, the same one the control beside the field names, and it says the figure is
    // measured against that order's total: the route derives its order from the case.
    expect(row.providerCheckNote).toBe(orderRefundUnattributedElsewhereCaseMessage("ORD-1013"));
    expect(row.providerCheckNote).toContain("another order on this payment");
    expect(row.providerCheckNote).toContain("ORD-1013");
    expect(row.providerCheckNote).toContain("measured against that order's total");
    // The exit is an instruction, as the own-case, several-case and no-case arms' are. This arm is the
    // one where the person has to act on an order that is not their row, so a sentence that only states
    // the fact left them to work out that they were the one to act on it.
    expect(row.providerCheckNote).toContain("Clear the unattributed refund on that order's case");
    expect(row.providerCheckNote).toContain("which is what ends this state");
    // The sentence this replaced pointed the person at their own order, four lines above a control
    // that named a different one.
    expect(row.providerCheckNote).not.toContain("on the order's case");
    expect(row.providerCheckNote).not.toBe(ORDER_REFUND_UNATTRIBUTED_MESSAGE);
    expect(row.providerCheckNote).not.toBe(ORDER_REFUND_UNATTRIBUTED_MESSAGE_WITHOUT_CASE);
    expect(row.providerCheckNote).not.toBe(ORDER_REFUND_UNATTRIBUTED_MESSAGE_SEVERAL_CASES);
  });

  it("keeps the shared sentence on the row whose own order carries the case", async () => {
    // The arm beside the sibling one, driven so the two can be told apart by a reader and by this
    // file: here the case IS this order's, so "clear the unattributed refund on the order's case"
    // is true, and the sentence names no other order because there is none to name.
    db.payment_drifts.findMany
      .mockImplementationOnce(() => Promise.resolve([{ paymentIntentId: "pi-drifted" }]))
      .mockImplementationOnce(() => Promise.resolve([{ paymentIntentId: "pi-drifted" }]));
    db.order_cases.findMany.mockResolvedValue([]);
    db.orders.findMany
      .mockImplementationOnce(() =>
        Promise.resolve([
          { id: "order-a", paymentIntentId: "pi-drifted", openCaseId: "case-a", orderNumber: "ORD-1021" },
        ]),
      )
      .mockImplementationOnce(() =>
        Promise.resolve([
          queueRow({
            refundStatus: "manual",
            paymentIntentId: "pi-drifted",
            refundUnattributedAt: new Date("2026-12-13T09:00:00Z"),
            openCaseId: "case-a",
            orderNumber: "ORD-1021",
          }),
        ]),
      );
    db.orders.count.mockResolvedValue(1);

    const row = body(await call()).orders[0];

    expect(row.openCaseId).toBe("case-a");
    expect(row.openCaseOrderNumber).toBe("ORD-1021");
    expect(row.providerCheckNote).toBe(ORDER_REFUND_UNATTRIBUTED_MESSAGE);
    expect(row.providerCheckNote).toContain("on the order's case");
    expect(row.providerCheckNote).not.toContain("another order on this payment");
  });

  it("says so when more than one order on the payment carries a case, instead of picking one", async () => {
    // Two cases on one payment are two doors to the same mark, and they are not interchangeable:
    // the clear route prices the figure against the total of the order its case belongs to, so a
    // row that picked one by id order would be a page guessing about money. The row offers no
    // control and says the state, which leaves the choice with the person who knows which order
    // the refund belongs to.
    db.payment_drifts.findMany
      .mockImplementationOnce(() => Promise.resolve([{ paymentIntentId: "pi-drifted" }]))
      .mockImplementationOnce(() => Promise.resolve([{ paymentIntentId: "pi-drifted" }]));
    db.order_cases.findMany.mockResolvedValue([]);
    db.orders.findMany
      .mockImplementationOnce(() =>
        Promise.resolve([
          { id: "order-a", paymentIntentId: "pi-drifted", openCaseId: null, orderNumber: "ORD-1021" },
          { id: "order-b", paymentIntentId: "pi-drifted", openCaseId: "case-b", orderNumber: "ORD-1013" },
          { id: "order-c", paymentIntentId: "pi-drifted", openCaseId: "case-c", orderNumber: "ORD-1014" },
        ]),
      )
      .mockImplementationOnce(() =>
        Promise.resolve([
          queueRow({
            refundStatus: "manual",
            paymentIntentId: "pi-drifted",
            refundUnattributedAt: new Date("2026-12-13T09:00:00Z"),
            openCaseId: null,
          }),
        ]),
      );
    db.orders.count.mockResolvedValue(1);

    const row = body(await call()).orders[0];

    // No control: nothing to hand over that would not be a guess.
    expect(row.openCaseId).toBeNull();
    expect(row.openCaseOrderNumber).toBeNull();
    // And the sentence names the state rather than sending a person to a case it did not pick.
    expect(row.providerCheckNote).toBe(ORDER_REFUND_UNATTRIBUTED_MESSAGE_SEVERAL_CASES);
    expect(row.providerCheckNote).toContain("More than one order on this payment");
    // And it says the thing that separates it from the sibling arm: both send the person to a case on
    // another order, and only this one has to admit that it cannot say which.
    expect(row.providerCheckNote).toContain("this row cannot tell you which of them the refund belongs to");
    expect(row.providerCheckNote).not.toContain("another order on this payment");
    expect(row.providerCheckNote).not.toBe(ORDER_REFUND_UNATTRIBUTED_MESSAGE_WITHOUT_CASE);
  });

  it("says both sentences when a row carries two of the three facts, action first", async () => {
    db.orders.findMany.mockResolvedValue([
      queueRow({
        refundStatus: "manual",
        refundOwedMinor: 50000,
        refundedMinor: 50000,
        refundUnattributedAt: new Date("2026-12-13T09:00:00Z"),
        openCaseId: "case-1",
        refundProviderRefusedAt: new Date("2026-12-19T09:00:00Z"),
      }),
    ]);
    db.orders.count.mockResolvedValue(1);

    const row = body(await call()).orders[0];

    expect(row.needsProviderCheck).toBe(true);
    // The fact that governs the controls first: on a drift-marked row the queue offers no settle
    // control, so its sentence cannot sit under one about paying by hand.
    expect(row.providerCheckNote).toBe(
      `${ORDER_REFUND_UNATTRIBUTED_MESSAGE} ${PROVIDER_REFUSED_REFUND_OPERATOR_LINE}`,
    );
    expect(refundReason(row as any)).toBe(
      `${ORDER_REFUND_UNATTRIBUTED_MESSAGE} ${PROVIDER_REFUSED_REFUND_OPERATOR_LINE}`,
    );
  });

  it("says yes to a hand refund, and to a pending one the job has stopped retrying", async () => {
    db.orders.findMany.mockResolvedValue([
      queueRow({ refundStatus: "manual", refundAttempts: 1 }),
      // Attempt 4 is the last one the job grants a backoff for: after it,
      // `backoff === undefined` and the job never claims another attempt.
      queueRow({ refundStatus: "pending", refundAttempts: REFUND_QUEUE_STUCK_ATTEMPTS }),
      queueRow({ refundStatus: "pending", refundAttempts: REFUND_QUEUE_STUCK_ATTEMPTS + 2 }),
    ]);

    const res = await call();

    expect(body(res).orders.map((order: any) => order.canSettle)).toEqual([true, true, true]);
  });

  it("offers confirmation without a payout on an unpriced card row, and both on a priced card row", async () => {
    const pending = { refundStatus: "pending", refundAttempts: REFUND_QUEUE_STUCK_ATTEMPTS };
    const card = { ...pending, paymentMethod: "card", paymentIntentId: "pi_provider" };
    db.orders.findMany.mockResolvedValue([
      queueRow({ ...card, refundedMinor: null, refundOwedMinor: null }),
      queueRow({ ...card, refundedMinor: null, refundOwedMinor: 30000 }),
      queueRow({ ...pending, paymentMethod: "paymob", paymentIntentId: "pi_unusable", refundedMinor: null }),
    ]);
    const res = await call();
    expect(body(res).orders.map(({ canSettle, canConfirmProvider, settleKind }: any) => ({
      canSettle, canConfirmProvider, settleKind,
    }))).toEqual([
      { canSettle: false, canConfirmProvider: true, settleKind: null },
      { canSettle: true, canConfirmProvider: true, settleKind: "confirm_provider_first" },
      { canSettle: false, canConfirmProvider: false, settleKind: null },
    ]);
  });

  it("says no to a pending refund the job is still retrying, and to a case's row", async () => {
    db.orders.findMany.mockResolvedValue([
      queueRow({ refundStatus: "pending", refundAttempts: REFUND_QUEUE_STUCK_ATTEMPTS - 1 }),
      queueRow({ refundStatus: "pending" }),
      // A case owns it: the case route is the one that may settle it, so the
      // screen must not offer an action that would leave the case waiting.
      queueRow({ refundStatus: "manual_pending", refundAttempts: 2 }),
    ]);

    const res = await call();

    expect(body(res).orders.map((order: any) => order.canSettle)).toEqual([false, false, false]);
  });

  it("names which job a settleable row is, by rail, and nothing for the rest", async () => {
    // Row 905: canSettle answers one question - may this be settled from here - and it
    // is true for two different jobs. The field is what tells a person whether they are
    // paying a buyer nothing was sent to, or confirming a payout that may already have
    // gone, without reading a note.
    db.orders.findMany.mockResolvedValue([
      queueRow({
        refundStatus: "manual",
        refundAttempts: 1,
        paymentMethod: "Cash on Delivery",
      }),
      queueRow({ refundStatus: "manual", refundAttempts: 1, paymentMethod: "Credit Card" }),
      queueRow({
        refundStatus: "pending",
        refundAttempts: REFUND_QUEUE_STUCK_ATTEMPTS,
        paymentMethod: "Credit Card",
      }),
      queueRow({ refundStatus: "pending", refundAttempts: REFUND_QUEUE_STUCK_ATTEMPTS - 1 }),
      queueRow({ refundStatus: "manual_pending", refundAttempts: 2 }),
    ]);

    const res = await call();

    expect(body(res).orders.map((order: any) => order.settleKind)).toEqual([
      "pay_by_hand",
      "confirm_provider_first",
      "confirm_provider_first",
      null,
      null,
    ]);
    // The flag agrees with the field, so a row cannot be settleable with no job named.
    expect(body(res).orders.map((order: any) => order.canSettle)).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
  });

  it("gives a card row parked by the day-later sweep the provider check, not a hand payout", async () => {
    // settle-pending-refund.ts writes "manual" on a card order whose refund it could not
    // confirm at the provider for more than a day. Nothing about that row says the money
    // did not move, so it must not be offered as a hand payout.
    db.orders.findMany.mockResolvedValue([
      queueRow({ refundStatus: "manual", refundAttempts: 3, paymentMethod: "Credit Card" }),
    ]);

    const res = await call();

    expect(body(res).orders[0].settleKind).toBe("confirm_provider_first");
    expect(body(res).orders[0].settleKind).not.toBe("pay_by_hand");
  });

  it("keeps a cash on delivery row a hand payout, and never sends it to a provider check", async () => {
    // The COD dispute path never attempted a provider refund, so there is nothing at the
    // provider to check and a confirm-first row would ask for an answer that cannot exist.
    db.orders.findMany.mockResolvedValue([
      queueRow({ refundStatus: "manual", refundAttempts: 1, paymentMethod: "Cash on Delivery" }),
    ]);

    const res = await call();

    expect(body(res).orders[0].settleKind).toBe("pay_by_hand");
    expect(body(res).orders[0].settleKind).not.toBe("confirm_provider_first");
  });
});

// A row nobody can clear is a list nobody can finish. This is the clear for the
// orders no case owns: the job marks them "manual" and nothing ever took them
// off the queue.
describe("settleManualOrderRefund", () => {
  const settle = async (orderId = "o1", body: any = { reference: "vodafone-1" }) => {
    const req: any = { params: { orderId }, user: { id: "admin-1" }, body };
    const res = makeRes();
    const next = jest.fn();
    await settleManualOrderRefund(req, res, next);
    return { res, next };
  };

  it("refuses a hand payout that carries no reference, and writes nothing (row 1442)", async () => {
    // Without a reference the ledger row is a promise with a figure on it: nothing
    // ties it to the transfer, so a later reader cannot tell it from a payout that was
    // never sent. Refused before the write, not after it.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "manual",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
    });

    const { res, next } = await settle("o1", {});

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(body(res).details?.reason).toBe("reference_required");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
    // The admin reading this has usually already sent the money. The sentence has to
    // send them to that transfer, never back to the buyer: an instruction to pay
    // again on a payment that already went is the one reading that pays twice.
    expect(body(res).message).toMatch(/do not send it again/i);
    // The only "send it again" the sentence may carry is the one it forbids. Any other
    // form is an instruction, and an instruction is the defect (rows 1413, 1414).
    expect(body(res).message).not.toMatch(/(?<!do not )send it again/i);
    expect(body(res).message).toMatch(/reference/i);
  });

  it("refuses a hand payout on a payment carrying an unattributed refund, and writes nothing", async () => {
    // The queue row is gated on this stamp, so without the same guard here the button and the
    // route disagree: the screen withholds the action and the route still records the payout. The
    // provider probe is not the answer - a refund list that comes back short answers "none" on
    // exactly this payment.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "manual",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      refundUnattributedAt: new Date("2026-12-13T09:00:00Z"),
    });

    const { res, next } = await settle("o1");

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    // This row has no open case, so the refusal may not send the person to one: the sentence
    // names the provider, which is the exit the row actually has.
    expect(body(res).message).toBe(ORDER_REFUND_UNATTRIBUTED_MESSAGE_WITHOUT_CASE);
    // The select, not just the row: the fake answers with whatever it is told, so without this the
    // guard could read a column the route never asks for and the case would still pass.
    expect(db.orders.findUnique.mock.calls[0][0].select.refundUnattributedAt).toBe(true);
    // The same argument for the column the sentence is chosen by: without it in the projection the
    // route reads undefined and picks the provider sentence on an order that does carry a case.
    expect(db.orders.findUnique.mock.calls[0][0].select.openCaseId).toBe(true);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("names the order's case in the same refusal when the order still carries one", async () => {
    // The other half of the rule, on the same route: a row whose case is still open hears the
    // sentence that names it. Two cases rather than one because the sentence is chosen, and a
    // choice proved on one arm is a constant with a condition next to it.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "manual",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      refundUnattributedAt: new Date("2026-12-13T09:00:00Z"),
      openCaseId: "case-1",
    });

    const { res } = await settle("o1");

    expect(res.status).toHaveBeenCalledWith(409);
    expect(body(res).message).toBe(ORDER_REFUND_UNATTRIBUTED_MESSAGE);
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("refuses a reference that is only spaces, because a blank field reads as a filled one", async () => {
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "manual",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
    });

    const { res } = await settle("o1", { reference: "   " });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(body(res).details?.reason).toBe("reference_required");
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("still closes on the provider's own refund with no reference entered, because nothing is paid from here", async () => {
    // The rule is a condition on recording a payout, not on the button. This arm sends
    // no money of ours, so it has no transfer to name and must not be blocked by a
    // field that would only be filled with something made up.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "pending",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      refundAttempts: REFUND_QUEUE_STUCK_ATTEMPTS,
      paymentMethod: "card",
      paymentIntentId: "pi_1",
    });
    (refundStateAtProvider as jest.Mock).mockResolvedValue("succeeded");
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await settle("o1", {});

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body(res)).toMatchObject({ settled: true, providerRefund: true });
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("marks a hand refund settled and takes the order off the queue", async () => {
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "manual",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
    });
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body(res)).toEqual({ settled: true, amountMinor: 40000 });
    const write = db.orders.updateMany.mock.calls[0][0];
    // Guarded on the status it read - two admins clicking at once cannot both win -
    // and on the three figures the payout was priced from, so a partial that lands
    // between the read and this write refuses here instead of being paid over
    // (row 1444). An absent column is pinned as absent, not as zero: a row that has
    // never seen a refund carries no marker, and asking for 0 would never match it.
    expect(write.where).toEqual({
      id: "o1",
      refundStatus: "manual",
      AND: [
        { refundOwedMinor: 40000 },
        { OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] },
        { OR: [{ refundSettledBaseMinor: null }, { refundSettledBaseMinor: { isSet: false } }] },
      ],
    });
    expect(write.data).toEqual({
      refundStatus: "refunded",
      refundOwedMinor: null,
      refundSettledBaseMinor: null,
      refundNote: null,
      // The money moved, so the marker records it in the same write: nothing was
      // settled on this row before, so the whole payout is the marker (row 1303).
      refundSettledMinor: 40000,
      refundSettledAt: expect.any(Date),
    });
    // refundedMinor already holds the committed amount; adding it again would
    // record one payout twice, so this row takes no amount write at all.
    expect(write.data).not.toHaveProperty("refundedMinor");
    // Two writes on the order, and the second is the log's (row 3839). The arm wrote the columns and
    // the ledger row and appended nothing, so the money was recorded twice and neither record was the
    // order's history. The append's own claim carries the state this write left - the status and the
    // marker - and writes the fold's projection, so an event cannot describe a movement some other
    // writer made.
    expect(db.orders.updateMany).toHaveBeenCalledTimes(2);
    // The count is not redundant beside the two named assertions below it: they say what the second
    // write is, and this says how many writes there are. A third appearing that changed neither the
    // claim nor the event - a second projection write, a stray status write - would pass both of them,
    // and it is the shape a cut like this one grows.
    const appendClaim = db.orders.updateMany.mock.calls[1][0];
    expect(appendClaim.where).toEqual({ id: "o1", refundStatus: "refunded", refundSettledMinor: 40000 });
    expect(appendClaim.data.stateProjection).toBeDefined();
    expect(db.order_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        orderId: "o1",
        kind: "refund_settled",
        actorType: "admin",
        actorId: "admin-1",
        idempotencyKey: "refund_settled:o1:order-hand-refund-o1-settled",
        data: { amountMinor: 40000, full: true, caseId: null, refundKey: null },
      }),
    });

    // The payout is traceable: the same ledger row the case route writes, under
    // this order's own key, in the same transaction.
    expect(db.ledger_entries.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        orderId: "o1",
        entryType: "cod_settlement",
        amountMinor: 40000,
        currency: "EGP",
        direction: "debit",
        idempotencyKey: "order-hand-refund-o1-settled",
      }),
    });
  });

  it("hands the settled order to the wallet's writer, so the reversal is written", async () => {
    // The hand-payout arm wrote the status and returned without a sync, which left
    // the wallet still counting money the buyer had back. This case fails the moment
    // that call is removed.
    mockSyncQuietly.mockClear();
    mockSyncQuietly.mockImplementation(() => {
      if (!(globalThis as any).__txDone) {
        throw new Error("the wallet sync ran inside the transaction, on a pre-commit order");
      }
    });
    (globalThis as any).__txDone = false;
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "manual",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
    });
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res, next } = await settle();

    // A sync moved inside the transaction reads the order before the status change
    // lands, sees "manual" and writes nothing - so it must throw here and fail.
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(mockSyncQuietly).toHaveBeenCalledWith("o1", expect.anything(), {
      refundSettled: true,
    });
    expect((globalThis as any).__txDone).toBe(true);
    // The seller's reversal is written by the writer, inside this route's transaction.
    // Removing the in-transaction call - or handing it the plain client instead of the
    // transaction - leaves the reservation hold and the debit in two commits, which is the
    // window the gate exists to close.
    //
    // The handle is asserted by what it is rather than by identity with the mock's root: a
    // real `$transaction` hands the callback a client of its own, so an assertion that the
    // callback received the root was an assertion that the transaction never was one. What
    // this route must not do is hand over the root, and what it must hand over is a handle
    // that says it is inside the transaction.
    expect(mockSyncInTransaction).toHaveBeenCalled();
    const syncHandle = mockSyncInTransaction.mock.calls[0][1];
    expect(syncHandle).not.toBe(db);
    expect(syncHandle[Symbol.for("prisma.client.transaction.id")]).toEqual(expect.any(String));
    mockSyncQuietly.mockReset();
  });

  it("records the amount on a cancellation-sourced row that was queued without one", async () => {
    // The buyer's or operator's cancel queues the row with refundOwedMinor and no
    // refundedMinor, because at pending time nothing had gone back and an amount
    // there would say money moved before it did. Settling is the moment it did.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "manual",
      refundOwedMinor: 15000,
      total: 300,
      refundedMinor: null,
    });
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(200);
    const fill = db.orders.updateMany.mock.calls.find(
      (call: any[]) => call[0]?.data?.refundedMinor !== undefined,
    );
    // The amount the queue recorded, and the absence in the write's own filter so
    // a refund recorded by another path in between is never overwritten.
    expect(fill?.[0]).toEqual({
      where: {
        id: "o1",
        OR: [{ refundedMinor: null }, { refundedMinor: { isSet: false } }],
      },
      data: { refundedMinor: 15000 },
    });
    // What the settled row now reads: half the order came back, not all of it.
    // Without the amount, netRevenueOf returns 0 for a "refunded" row.
    expect(
      netRevenueOf({ total: 300, refundedMinor: 15000, refundStatus: "refunded", refundSettledMinor: null, refundUnattributedAt: null }),
    ).toBe(150);
    expect(
      netRevenueOf({ total: 300, refundedMinor: null, refundStatus: "refunded", refundSettledMinor: null, refundUnattributedAt: null }),
    ).toBe(0);
  });

  it("fills the amount as owed plus settled when the marker is set and the amount is not (guard)", async () => {
    // GUARD, built by hand. This shape (no refundedMinor, refundSettledMinor above zero,
    // money still owed) is unreachable through the writers today: every writer of
    // refundSettledMinor sets refundedMinor in the same guarded write. The case pins the
    // expression against a future writer that sets the marker without the amount. It is
    // not coverage of a flow. max(owed, settled) writes 15000 here; the sum is 20000.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "manual",
      refundOwedMinor: 20000,
      refundSettledBaseMinor: 0,
      refundSettledMinor: 5000,
      total: 300,
      refundedMinor: null,
    });
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(200);
    const fill = db.orders.updateMany.mock.calls.find(
      (call: any[]) => call[0]?.data?.refundedMinor !== undefined,
    );
    expect(fill?.[0].data).toEqual({ refundedMinor: 20000 });
  });

  it("refuses a refund a case owns, and points at the case", async () => {
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "manual_pending",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
    });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(body(res).message).toContain("case");
    // Nothing written: the case route is the only one that may settle it, so the
    // case and the ledger cannot disagree.
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("settles a row written before the field existed for the whole amount", async () => {
    // The shape every order already in the queue had on the day this shipped:
    // no recorded owed amount, and refundedMinor holding the whole total as a
    // reservation. Subtracting it would have settled the payout for nothing.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "manual",
      refundOwedMinor: null,
      total: 400,
      refundedMinor: 40000,
    });
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body(res)).toEqual({ settled: true, amountMinor: 40000 });
    expect(db.ledger_entries.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ entryType: "cod_settlement", amountMinor: 40000 }),
    });
  });

  it("answers 409, not 500, when another admin settles at the same moment", async () => {
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "manual",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
    });
    db.orders.updateMany.mockResolvedValue({ count: 1 });
    // The second insert hits the ledger key the first one wrote.
    db.ledger_entries.create.mockRejectedValueOnce(
      Object.assign(new Error("Unique constraint failed"), { code: "P2002" })
    );

    const { res, next } = await settle();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(next).not.toHaveBeenCalled();
  });

  it("refuses an order that has no refund waiting for a person", async () => {
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "refunded",
      refundOwedMinor: null,
      total: 400,
      refundedMinor: 40000,
    });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("settles a pending refund the job has stopped retrying, under the same key", async () => {
    // The queue offers the action on these rows, so the route has to accept
    // them: nothing will ever send this refund again, and leaving it here would
    // keep a payout nobody can record on the screen forever.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "pending",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      refundAttempts: REFUND_QUEUE_STUCK_ATTEMPTS,
      paymentMethod: "card",
      paymentIntentId: "pi_1",
    });
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body(res)).toEqual({ settled: true, amountMinor: 40000 });
    // "pending" means the provider took the refund, so the route asks before it
    // records a payout: the answer here is that no refund exists on the order.
    // The state read, not the "may I issue another" check: this route records a
    // payout, so it needs to know whether the money is back.
    expect(refundStateAtProvider).toHaveBeenCalledWith({
      id: "o1",
      paymentMethod: "card",
      paymentIntentId: "pi_1",
      total: 400,
    });
    // Guarded on the state it read, which here is "pending", and on the figures the
    // payout was priced from (row 1444).
    expect(db.orders.updateMany.mock.calls[0][0].where).toEqual({
      id: "o1",
      refundStatus: "pending",
      AND: [
        { refundOwedMinor: 40000 },
        { OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] },
        { OR: [{ refundSettledBaseMinor: null }, { refundSettledBaseMinor: { isSet: false } }] },
      ],
    });
    expect(db.ledger_entries.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        orderId: "o1",
        entryType: "cod_settlement",
        amountMinor: 40000,
        idempotencyKey: "order-hand-refund-o1-settled",
      }),
    });
  });

  it("marks the order refunded, and writes no payout, when the provider already sent the refund", async () => {
    // The money moved and only the status write was lost. Recording a hand
    // payout here would pay the buyer twice.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "pending",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      refundAttempts: REFUND_QUEUE_STUCK_ATTEMPTS,
      paymentMethod: "card",
      paymentIntentId: "pi_1",
    });
    (refundStateAtProvider as jest.Mock).mockResolvedValue("succeeded");
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body(res)).toEqual({ settled: true, providerRefund: true, amountMinor: 40000 });
    // The row already records the whole total, so the raise adds nothing to it - the increment is
    // zero and no amount is assigned, which is what keeps a row that is ahead of the total from being
    // taken down to it. What the raise does write is the settled marker, because the money moved and
    // the marker had counted none of it, and the settlement goes to the order's log for the same
    // reason; the status write follows both.
    const writes = db.orders.updateMany.mock.calls.map((c: any[]) => c[0]);
    expect(writes).toHaveLength(3);
    expect(writes[0].where).toEqual({
      AND: [
        { refundStatus: "pending" },
        { refundedMinor: 40000 },
        // The marker as the transaction read it: the movement this write appends names the figure
        // it lands on, so a marker that moved in between makes the write miss rather than leaving
        // an entry naming a figure the row has left.
        { OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] },
      ],
      id: "o1",
    });
    expect(writes[0].data.refundedMinor).toEqual({ increment: 0 });
    expect(writes[0].data.refundSettledMinor).toBe(40000);
    // The append's own claim on the row this write left, then the status.
    expect(writes[1].where).toEqual({ id: "o1", refundedMinor: 40000 });
    expect(writes[2]).toEqual({
      where: { id: "o1", refundStatus: "pending" },
      data: {
        refundStatus: "refunded",
        refundOwedMinor: null,
        refundSettledBaseMinor: null,
        refundNote: null,
      },
    });
    const settledEvents = db.order_events.create.mock.calls
      .map((c: any[]) => c[0].data)
      .filter((data: any) => data?.kind === "refund_settled");
    expect(settledEvents).toHaveLength(1);
    // `full` is not asserted here: this double answers the row as the route read it, so the post-write
    // read it stands in for would say the marker is still empty. The word is pinned where the double
    // applies the write - tests/unit/refund-settled-marker.spec.ts and the clear-route spec.
    expect(settledEvents[0].data).toMatchObject({ amountMinor: 40000 });
    // No payout was made, so there is nothing to record.
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("does not take an order's refunded amount down to its total when the record is ahead of it", async () => {
    // A case decision records what the provider actually paid, which can be more
    // than the order's own total. The handler reads the order at the top, then goes
    // to the provider; a decision can record the payout in that window. The amount
    // written here used to be Math.max(<the read taken before the round trip>,
    // total) as an absolute value, so it lowered the record to the total and the
    // order read as less refunded than the money that moved - the number the next
    // refund decision caps itself at.
    let reads = 0;
    db.orders.findUnique.mockImplementation(async () => {
      reads += 1;
      if (reads === 1) {
        return {
          id: "o1",
          userId: "u1",
          refundStatus: "manual",
          refundOwedMinor: 40000,
          total: 400,
          // What the handler read: 300 of the 400.
          refundedMinor: 30000,
          paymentMethod: "card",
          paymentIntentId: "pi_1",
        };
      }
      // What the row holds by the time the write runs: the provider paid 450.
      return { refundedMinor: 45000 };
    });
    (refundStateAtProvider as jest.Mock).mockResolvedValue("succeeded");
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(200);
    const writes = db.orders.updateMany.mock.calls.map((c: any[]) => c[0]);
    // Nothing writes the total as an absolute value: the record stays at 450.
    for (const write of writes) {
      expect(write.data.refundedMinor).not.toBe(40000);
      expect(write.data.refundedMinor?.set).toBeUndefined();
    }
    const statusWrite = writes.find((w: any) => w.data.refundStatus === "refunded");
    expect(statusWrite).toBeTruthy();
    expect(statusWrite.data.refundedMinor).toBeUndefined();
  });

  it("answers with the money that went back, not the order's total, when the record is ahead of the total (row 1371)", async () => {
    // The provider sent 450.00 back on an order whose total is 400.00, and a case
    // decision recorded that figure on the order. The answer carried the total in
    // `amountMinor` - the field a reader takes for the refunded figure - so the one
    // response that says a refund settled reported 400.00 of money back when 450.00
    // had moved. The assertion below is the figure, not the shape of the object.
    let reads = 0;
    db.orders.findUnique.mockImplementation(async () => {
      reads += 1;
      if (reads === 1) {
        return {
          id: "o1",
          userId: "u1",
          refundStatus: "manual",
          refundOwedMinor: 40000,
          total: 400,
          refundedMinor: 30000,
          paymentMethod: "card",
          paymentIntentId: "pi_1",
        };
      }
      // The record by the time the write runs: what the provider actually paid.
      return { refundedMinor: 45000 };
    });
    (refundStateAtProvider as jest.Mock).mockResolvedValue("succeeded");
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body(res).amountMinor).toBe(45000);
    expect(body(res).amountMinor).not.toBe(40000);
    expect(body(res)).toEqual({ settled: true, providerRefund: true, amountMinor: 45000 });
  });

  it("answers with the record's figure on an order that carries no total to fall back on", async () => {
    // The provider read answers "succeeded" for an order with no total as soon as one
    // settled refund carries its id (expected is undefined, so nothing measures the
    // amount). This arm is therefore reachable on a row whose total is missing, and the
    // old answer printed the total - 0.00 - for money that really moved.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      userId: "u1",
      refundStatus: "manual",
      refundOwedMinor: 20000,
      total: null,
      refundedMinor: 20000,
      paymentMethod: "card",
      paymentIntentId: "pi_1",
    });
    (refundStateAtProvider as jest.Mock).mockResolvedValue("succeeded");
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body(res).amountMinor).toBe(20000);
    expect(body(res).amountMinor).not.toBe(0);
  });

  it("tells the buyer the refund is back once the provider has confirmed it", async () => {
    // The webhook no longer announces a refund the moment Stripe creates it, so a
    // paid order whose refund settles on its own waits in this queue. This click is
    // where the money is known to be back, and the buyer used to hear nothing at
    // all: the notice belongs here.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      userId: "u1",
      refundStatus: "manual",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      paymentMethod: "card",
      paymentIntentId: "pi_1",
    });
    (refundStateAtProvider as jest.Mock).mockResolvedValue("succeeded");
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.notifications.create).toHaveBeenCalledTimes(1);
    const notice = db.notifications.create.mock.calls[0][0].data;
    expect(notice.receiverId).toBe("u1");
    expect(notice.title).toBe(refundedSettledTitle());
    expect(notice.message).toMatch(/Order o1 was refunded/);
    expect(notice.message).toMatch(/5 to 10 business days/);
    expect(notice.redirect_link).toBe("/order/o1");
  });

  it("tells the buyer what was handed over, in the amount the payout recorded", async () => {
    // The hand-payout arm recorded the ledger row and told the buyer nothing, so a
    // buyer paid in cash learned it from their order page or from asking. The
    // notice carries the amount on the payout, which can be less than the order's
    // total: a message without it reads the same for a partial settlement.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      userId: "u1",
      refundStatus: "manual",
      refundOwedMinor: 40000,
      total: 500,
      refundedMinor: 50000,
      paymentMethod: "cod",
      paymentIntentId: null,
    });
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body(res)).toEqual({ settled: true, amountMinor: 40000 });
    expect(db.notifications.create).toHaveBeenCalledTimes(1);
    const notice = db.notifications.create.mock.calls[0][0].data;
    expect(notice.receiverId).toBe("u1");
    expect(notice.title).toBe(refundedCashTitle());
    expect(notice.redirect_link).toBe("/order/o1");
    // The amount paid, not the order's total.
    expect(notice.message).toMatch(/400\.00 EGP/);
    expect(notice.message).not.toMatch(/500\.00 EGP/);
    // Cash is handed over: a statement and a bank's timeline are a mechanism this
    // money never went through.
    expect(notice.message).toMatch(/paid back to you by our team rather than through your payment method/);
    expect(notice.message).not.toMatch(/business days/);
    expect(notice.message).not.toMatch(/statement, depending on your bank/);
  });

  it("still settles the payout when the buyer's notice cannot be written", async () => {
    // The money is out. A notice that failed is a message to retry, not a reason to
    // tell the person clicking that the payout did not happen and have them pay
    // the buyer twice.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      userId: "u1",
      refundStatus: "manual",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      paymentMethod: "cod",
      paymentIntentId: null,
    });
    db.orders.updateMany.mockResolvedValue({ count: 1 });
    db.notifications.create.mockRejectedValue(new Error("mongo is down"));

    const { res, next } = await settle();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body(res)).toEqual({ settled: true, amountMinor: 40000 });
    expect(next).not.toHaveBeenCalled();
    expect(db.ledger_entries.create).toHaveBeenCalledTimes(1);
  });

  it("tells nobody when the write matched no row", async () => {
    // Two people working the same row: the second click reads "manual" and the
    // first has already moved it. Nothing was written, so nothing is announced -
    // and the click reads as a refusal rather than a settlement that did not
    // happen.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      userId: "u1",
      refundStatus: "manual",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      paymentMethod: "card",
      paymentIntentId: "pi_1",
    });
    (refundStateAtProvider as jest.Mock).mockResolvedValue("succeeded");
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(body(res).message).toMatch(/changed while you were looking/i);
    expect(db.notifications.create).not.toHaveBeenCalled();
  });

  it("refuses a refund the provider has accepted but not paid out, and leaves the row in the queue", async () => {
    // The defect this route had one layer out: a live refund that has not paid
    // out yet was recorded as refunded and the row left the queue. It can still
    // fail at the provider, and the confirm copy on this button already warns
    // that the provider may still be sending it.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "manual",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      paymentMethod: "card",
      paymentIntentId: "pi_1",
    });
    (refundStateAtProvider as jest.Mock).mockResolvedValue("inflight");
    // Both answers are set, because the older question is the one that closed
    // this row: "is a refund live" says yes to a refund the provider has not paid
    // out, and that yes was enough to write "refunded" and return settled.
    (refundAlreadyIssued as jest.Mock).mockResolvedValue(true);

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(body(res).message).toMatch(/has not paid it out yet/i);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("writes nothing, and says the provider could not be read, when the answer is unknown", async () => {
    // No payment intent, a Paymob order, a provider error, or live refunds
    // covering less than this order's share: all "cannot tell", and none of them
    // is "no refund is coming".
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "pending",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      refundAttempts: REFUND_QUEUE_STUCK_ATTEMPTS,
      paymentMethod: "card",
      paymentIntentId: "pi_1",
    });
    (refundStateAtProvider as jest.Mock).mockResolvedValue("unknown");

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(409);
    // The words name what happened: a refusal with only "nothing was written"
    // reads like a bug to the person who clicked.
    expect(body(res).message).toMatch(/could not be read/i);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("does not ask the provider about a refund that never had a payment intent", async () => {
    // A cash refund: there is no provider side to ask about.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "manual",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      paymentMethod: "Cash on Delivery",
      paymentIntentId: null,
    });
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(refundStateAtProvider).not.toHaveBeenCalled();
  });

  it("asks the provider about a manual card refund, which the 24h flip makes", async () => {
    // The sweep turns a pending refund it could not confirm into "manual" after a
    // day, without asking the provider again. Settling that by hand without the
    // question would record a payout over a refund the provider may still send.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "manual",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      paymentMethod: "card",
      paymentIntentId: "pi_1",
    });
    (refundStateAtProvider as jest.Mock).mockResolvedValue("unknown");

    const { res } = await settle();

    expect(refundStateAtProvider).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(body(res).message).toMatch(/could not be read/i);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("does not record a hand payout on a provider-only check even with a price and a reference", async () => {
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "manual",
      refundOwedMinor: 40000,
      total: 400,
      paymentMethod: "card",
      paymentIntentId: "pi_1",
    });
    (refundStateAtProvider as jest.Mock).mockResolvedValue("none");

    const { res } = await settle("o1", { providerOnly: true, reference: "transfer-1" });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(body(res).message).toContain("No payout was sent or recorded");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("pays out a manual card refund when the provider reports nothing issued", async () => {
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "manual",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      paymentMethod: "card",
      paymentIntentId: "pi_1",
    });
    (refundStateAtProvider as jest.Mock).mockResolvedValue("none");
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.ledger_entries.create).toHaveBeenCalled();
  });

  it("refuses a pending refund the job is still retrying", async () => {
    // Below the last attempt the job still owns it. A person settling it here
    // would race the next retry and record a payout the job may also send.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "pending",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      refundAttempts: REFUND_QUEUE_STUCK_ATTEMPTS - 1,
    });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(body(res).message).toContain("still retrying");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("answers 404 for an order that is not there", async () => {
    db.orders.findUnique.mockResolvedValue(null);
    const { res } = await settle();
    expect(res.status).toHaveBeenCalledWith(404);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("writes nothing when another admin settled it first", async () => {
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "manual",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
    });
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(body(res).message).toContain("changed while you were looking");
  });

  it("passes a database failure to the error handler instead of answering 200", async () => {
    db.orders.findUnique.mockRejectedValue(new Error("mongo down"));
    const { res, next } = await settle();
    expect(res.json).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });
});

// The page around the table: one name, a fetch that does not stack toasts, and a
// wide row that does not drag the whole dashboard sideways.
// CodeQL's "authorization but not rate-limited" rule only recognises a limiter
// constructed in the file that registers the route. The two admin refund routes
// carried `refundQueueAdminRateLimiter` imported from the middleware folder and
// were flagged anyway, so the limiter is built in the routes file now. This keeps
// it there: moving it back out re-flags both routes on every PR.
describe("the refund routes' limiter", () => {
  const routes = require("fs").readFileSync(
    require("path").join(__dirname, "../../apps/order-service/src/routes/order.routes.ts"),
    "utf8",
  );

  it("is built in the routes file, where the scanner can see it", () => {
    expect(routes).toMatch(/const refundQueueAdminRateLimiter = rateLimit\(\{/);
    expect(routes).toContain("express-rate-limit");
  });

  it("sits on both admin refund routes, after the role check", () => {
    for (const path of ["/admin-refunds-needing-attention", "/admin-settle-refund/:orderId"]) {
      const at = routes.indexOf(path);
      expect(at).toBeGreaterThan(-1);
      // Bounded at the route's own end: slicing to the first ");" ran the chain into the next
      // registration, so a route that lost its limiter still read as carrying the neighbour's.
      const chain = registrationAt(routes, at);
      // The read takes a session; the write that records a payout takes a fresh
      // one, like every other admin write. Both put the limiter last.
      expect(chain).toMatch(/isAuthenticated(Fresh)?,[\s\S]*isAdmin,[\s\S]*refundQueueAdminRateLimiter/);
    }
  });

  it("is not exported from the middleware folder any more", () => {
    const middleware = require("fs").readFileSync(
      require("path").join(__dirname, "../../apps/order-service/src/middleware/rateLimiter.ts"),
      "utf8",
    );
    expect(middleware).not.toMatch(/export const refundQueueAdminRateLimiter/);
  });
});

// The page's title, its quiet read, its scrolling card, the form's question, the reference it
// collects and the two failure lines are driven in tests/unit/admin-refund-queue-page.spec.tsx,
// which mounts the real page. What is left here is what a helper answers, which needs no render.
describe("the refund queue page", () => {
  it("asks the two jobs different questions in the dialog, before the write", () => {
    // The last sentence a person reads before the write. A confirm-first row asked "have
    // you already paid the buyer by hand" tells an admin to have done the one thing that
    // is wrong for that row.
    const hand = settleConfirmText("manual", "pay_by_hand", null);
    const confirmFirst = settleConfirmText("manual", "confirm_provider_first", null);
    expect(hand).not.toBe(confirmFirst);
    expect(confirmFirst).not.toMatch(/paid the buyer by hand/i);
    expect(confirmFirst).toMatch(/Check it at the provider/i);
    expect(hand).toMatch(/by hand/i);
    // A row that arrives without a kind still gets the status switch it always had.
    expect(settleConfirmText("pending", null, null)).toMatch(/may still be sending this refund/i);
  });

  it("tells a hand payout apart from a provider that was asked and did not answer", () => {
    // The one place `refundProviderState` changes what a person does. On the hand-payout row the
    // person is deciding whether to send the money themselves: `none` says no refund is live for
    // this order - a provider answered it holds none, or the payment method means nothing could be
    // live - so paying here cannot pay twice; a provider that was asked and did not answer may
    // already be sending it, and paying again is the double payment the queue exists to prevent.
    // Two readings, two instructions, and they are not interchangeable - and a null reading is a
    // third thing, nobody asked, which keeps the sentence the row always had.
    const nothingLive = settleConfirmText("manual", "pay_by_hand", null, "none");
    const noAnswer = settleConfirmText("manual", "pay_by_hand", null, "unknown");
    const unknownRow = settleConfirmText("manual", "pay_by_hand", null, null);

    expect(nothingLive).toMatch(/was never sent this refund/i);
    expect(nothingLive).not.toMatch(/did not answer/i);
    expect(noAnswer).toMatch(/was asked about this refund and did not answer/i);
    expect(noAnswer).toMatch(/Check it at the provider before you pay the buyer again/i);
    expect(noAnswer).not.toMatch(/never sent this refund/i);
    // A row whose state nothing has written keeps the sentence it had: a fact that changes nothing
    // is not printed for its own sake.
    expect(unknownRow).toBe(settleConfirmText("manual", "pay_by_hand", null));
    expect(unknownRow).toMatch(/Have you already refunded the buyer by hand\?/);
    // And the state is read on that row alone: a confirm-first row already sends the person to the
    // provider, so its sentence does not move.
    expect(settleConfirmText("manual", "confirm_provider_first", null, "unknown")).toBe(
      settleConfirmText("manual", "confirm_provider_first", null),
    );
  });

  it("asks a pending row a different question from a manual one", () => {
    // The copy itself, called the way the page calls it.
    expect(settleConfirmText("pending", null, null)).toMatch(/may still be sending this refund/i);
    expect(settleConfirmText("pending", null, null)).toMatch(/paid the buyer by hand/i);
    expect(settleConfirmText("manual", null, null)).toMatch(/Have you already sent this refund\?/);
    expect(settleConfirmText(null, null, null)).toMatch(/Have you already sent this refund\?/);
    // The form that replaced the dialog reads the row's own status and kind, which is
    // asserted on the rendered question in admin-refund-queue-page.spec.tsx.
  });
});

describe("the settle action is only for the orders no case owns", () => {
  const row = {
    id: "66f1a2b3c4d5e6f708091234",
    status: "Cancelled",
    total: 400,
    refundOwedMinor: 40000,
    refundStatus: "manual",
    refundAttempts: 2,
    refundLastAttemptAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    refundedMinor: 40000,
    canSettle: true,
    user: { id: "u1", name: "Nour", email: "nour@example.com" },
    shop: { id: "s1", name: "Cairo Crafts" },
  };

  it("offers Mark settled on a manual row", () => {
    const html = renderToStaticMarkup(
      React.createElement(RefundsTable, { rows: [row], onSettle: () => {} })
    );
    expect(html).toContain("Mark settled");
  });

  it("does not offer it on a case's manual_pending row, and points at the case", () => {
    const html = renderToStaticMarkup(
      React.createElement(RefundsTable, {
        // The server never marks a case-owned row settleable from here, and it sets
        // settleThroughCase when a case on the order is still at manual_pending +
        // decided.
        rows: [{ ...row, refundStatus: "manual_pending", canSettle: false, settleThroughCase: true }],
        onSettle: () => {},
      })
    );
    expect(html).not.toContain("Mark settled");
    expect(html).toContain("Open the case");
    // This assertion used to read the other way, and it pinned the claim on a row where nothing
    // establishes that money moved: the fixture above records a cap of 40000 and no settled
    // figure, and a cap is written by the refund route when an attempt leaves the buyer owed money
    // even though a failed or parked attempt settled nothing. "Paid by the provider" is now gated
    // on the money that moved - a settled figure above zero, or the order reading refunded - so a
    // capped row with nothing sent says what is still owed instead of claiming a payment (row 2790).
    expect(html).not.toContain("Paid by the provider");
    // This assertion used to read the other way, expecting the words "Settled through
    // the case". That label sat one branch further down, where settleThroughCase is
    // false - so it could only ever print on a row no case was settling, which is the
    // shape the next describe covers.
    expect(html).not.toContain("Settled through the case");
  });
});

// A row that neither this screen nor a case can settle used to fall through to a
// label claiming it had been settled through the case. That label is the defect:
// it asserts an outcome nothing recorded, on a row whose own amount cell still
// says money is owed. The two shapes below are the movers that produce it - the
// settle at case-decision.ts:805, and the lost-chargeback close at :674 once a
// reinstatement clears the loss and the queue's chargeback exclusion lifts.
describe("a row nothing can settle does not claim a settlement", () => {
  const leftAtManualPending = {
    id: "66f1a2b3c4d5e6f708091234",
    status: "Cancelled",
    total: 400,
    // case-decision.ts:805 leaves the order's cap at the decision amount and moves
    // only the case, so the order still reads manual_pending with the money on it.
    refundOwedMinor: 40000,
    refundStatus: "manual_pending",
    refundNote: "A hand refund was started and has not been finished.",
    refundedMinor: 40000,
    // Both false is what the server answers here: no case is at manual_pending +
    // decided any more, and the queue's route does not settle a case's row.
    canSettle: false,
    settleThroughCase: false,
    user: { id: "u1", name: "Nour", email: "nour@example.com" },
    shop: { id: "s1", name: "Cairo Crafts" },
  };

  it("on the row the settle at case-decision.ts:805 left at manual_pending", () => {
    const html = renderToStaticMarkup(
      React.createElement(RefundsTable, { rows: [leftAtManualPending], onSettle: () => {} })
    );
    // The defect: a row showing money owed said it was settled through a case.
    expect(html).not.toContain("Settled through the case");
    expect(html).toContain("still owed");
    expect(html).toContain("No case is waiting on this");
    // Still says where the money is read, and still offers no payout the route
    // would refuse.
    expect(html).toContain(`/order/${leftAtManualPending.id}`);
    expect(html).not.toContain("Mark settled");
    expect(html).not.toContain("Open the case");
  });

  it("on the shape whose cap was released, where the amount cell reads No amount recorded", () => {
    // case-decision.ts:674 nulls refundOwedMinor, so the figure is gone while the
    // order's status is still manual_pending. The rule is about the label, not the
    // amount: the row must not claim a settlement it did not have either way.
    const html = renderToStaticMarkup(
      React.createElement(RefundsTable, {
        rows: [{ ...leftAtManualPending, refundOwedMinor: null }],
        onSettle: () => {},
      })
    );
    expect(html).toContain("No amount recorded");
    expect(html).not.toContain("Settled through the case");
    expect(html).toContain("No case is waiting on this");
  });
});

// The admin dashboard's own request layer, which is not the buyer's: the flag has
// to reach the interceptor through the queue's options or the page's quiet read
// is only a comment.
describe("the dashboard's quiet flag actually travels", () => {
  const read = (p: string) =>
    require("fs").readFileSync(require("path").join(__dirname, "../../apps/admin-ui/src/utils", p), "utf8");

  it("is part of the queue's options and is put on the request", () => {
    const manager = read("requestManager.ts");
    expect(manager).toContain("quiet?: boolean");
    expect(manager).toMatch(/options\.quiet \? \{ quiet: true \}/);
  });

  it("silences the shared 5xx and 429 toasts", () => {
    const client = read("axiosInstance.tsx");
    expect(client).toContain("const quiet = Boolean((originalRequest as any)?.quiet);");
    expect(client).toContain("status >= 500 && showToast && !quiet");
    expect(client).toContain("if (showToast && !quiet) {");
  });

  // The page half of this - that the option reaches the request - is driven in
  // admin-refund-queue-page.spec.tsx, which reads the argument off the mocked call.
});

describe("the queue's remaining layout and empty-state rules", () => {
  const row = {
    id: "66f1a2b3c4d5e6f708091234",
    status: "Cancelled",
    total: 1250,
    refundOwedMinor: 125000,
    refundStatus: "manual",
    canSettle: true,
    refundAttempts: 2,
    refundLastAttemptAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    refundedMinor: 125000,
    user: { id: "u1", name: "Nour", email: "nour@example.com" },
    shop: { id: "s1", name: "Cairo Crafts" },
  };

  it("keeps the amount on one line, currency included", () => {
    const html = renderToStaticMarkup(React.createElement(RefundsTable, { rows: [row] }));
    // The amount and its "still owed" label sit in one nowrap block, with the
    // figure in its own span rather than sharing the wrapper's class list. What
    // the case protects is unchanged: the figure and its currency never wrap.
    expect(html).toMatch(
      /whitespace-nowrap"><span class="mr-1[^"]*">still owed<\/span><span class="font-semibold">1,250\.00 EGP<\/span>/,
    );
  });

  it("stacks the row when there is no room for two columns, and gives the reason column a floor above that", () => {
    const html = renderToStaticMarkup(React.createElement(RefundsTable, { rows: [row] }));
    // One column until Tailwind's `lg` - 1024px, the default scale, because this
    // app's tailwind config sets no `screens` - and two above it: the first track
    // `minmax(0, 1fr)` for the text, the second the amount sized to its content.
    // Below that the two blocks stack, because the amount's track is auto and
    // never gives way: inside a 366px row it kept 282 and left the text side 28px,
    // one word per line, with the order link overflowing onto the figure.
    //
    // Both halves are asserted because either one alone passes on the broken row:
    // the two-column template survives a row that is always two columns, and
    // `grid-cols-1` survives a row that is always stacked. The floor this protects
    // is now true at 1024 and above, not at every width.
    expect(html).toContain("grid-cols-1");
    expect(html).toContain("lg:grid-cols-[minmax(0,1fr)_auto]");
    expect(html).not.toContain(" grid-cols-[minmax(0,1fr)_auto]");
    // Unrelated to the stacking: this guards the floor the grid replaced. b23af0c3
    // took the reason column's `min-w-[16rem]` away and put this grid in its place, so
    // the assertion stops the old min-width floor from coming back.
    expect(html).not.toContain("min-w-[16rem]");
  });

  it("says no amount is recorded on a queued row, and still lets a person settle it", () => {
    const html = renderToStaticMarkup(
      React.createElement(RefundsTable, {
        rows: [{ ...row, refundOwedMinor: 0, refundedMinor: 125000 }],
        onSettle: () => {},
      })
    );
    expect(html).toContain("No amount recorded");
    expect(html).not.toContain("Nothing left to refund");
    expect(html).toContain("Mark settled");
  });

  it("does not print a zero on a stuck pending row either", () => {
    // A pending refund is in the queue because it stopped retrying, so the money
    // is not back - refundedMinor is the reservation, not a refund. This row used
    // to read "Nothing left to refund" on a refund where nothing was sent.
    const html = renderToStaticMarkup(
      React.createElement(RefundsTable, {
        // A pending refund the retry job has stopped retrying: the server marks
        // it settleable, because nothing else will ever send it.
        rows: [
          {
            ...row,
            refundStatus: "pending",
            refundAttempts: 4,
            refundOwedMinor: null,
            refundedMinor: 125000,
            canSettle: true,
          },
        ],
        onSettle: () => {},
      })
    );
    expect(html).toContain("No amount recorded");
    expect(html).not.toContain("Nothing left to refund");
    expect(html).toContain("Mark settled");
  });
});

// Row 2417: at 390 the row stacks, and the meta block inside it still behaved as the
// right-hand column - full width, right-aligned, every line nowrap - so its two longest
// lines overflowed left and the card clipped their beginnings. The operator read
// "ast attempt not attempted yet" and a money line missing its start.
describe("the meta block in a stacked row", () => {
  // Typed, not cast: a bare literal widens `settleKind` to string and the call refuses it,
  // and `as const` would silence the type error without checking that the row is one the
  // queue can actually send. The annotation holds every field against RefundQueueRow; the
  // case below is what holds the settle kind to the two fields it is derived from, because
  // the compiler does not relate them - `paymentMethod: "CARD"` beside `pay_by_hand`
  // compiles, and only the runtime case objects.
  const row: RefundQueueRow = {
    id: "66f1a2b3c4d5e6f708091234",
    orderNumber: "ORD-1044",
    status: "Cancelled",
    // The emitter's own two conditions for "pay_by_hand": a manual refundStatus and a cash
    // on delivery method (orders.ts:6083-6092 asks isCashOnDeliveryOrder for the second).
    // A card row with pay_by_hand is a shape this queue cannot send.
    paymentMethod: "COD",
    total: 251,
    refundStatus: "manual",
    refundNote: "transfer_reversal_failed",
    refundOwedMinor: 20000,
    canSettle: true,
    settleKind: "pay_by_hand",
    refundAttempts: 2,
    refundLastAttemptAt: null,
    refundedMinor: 0,
    // 50.00 of the 200.00 envelope already back, so the row has a distance between what is still
    // owed and the cap it is out of - which is the line this block's cases are about. Without it
    // the two figures are the same number and the cap is deliberately not printed.
    refundSettledMinor: 5000,
    // Not on `RefundQueueRow`, which is the queue's own projection: the reader reads it off the
    // row at runtime and the type has not caught up, so the fixture asserts the shape with a cast
    // rather than widening the type inside a layout case.
    ...({ refundSettledBaseMinor: 0 } as any),
    user: { id: "u1", name: "Nour", email: "nour@example.com" },
    shop: { id: "s1", name: "Cairo Crafts" },
  };

  const render = () =>
    renderToStaticMarkup(React.createElement(RefundsTable, { rows: [row], onSettle: () => {} }));

  it("is a row the queue could actually send with that settle kind", () => {
    // The fixture said pay_by_hand on a row with no payment method, which the emitter cannot
    // produce: orders.ts:6083-6092 asks for refundStatus "manual" AND isCashOnDelivery. This
    // holds the fixture to both halves, which is what the type error was pointing at.
    expect(row.settleKind).toBe("pay_by_hand");
    expect(row.refundStatus).toBe("manual");
    expect(isCashOnDelivery(row.paymentMethod)).toBe(true);
  });

  it("carries the settle kind the emitter would send for a cash order, and the button shows it", () => {
    // The row set settleKind and nothing read it: swapping it for the other union member
    // left every case green. This reads it through what the row renders.
    const html = render();
    expect(html).toContain("Record a hand payout");
    expect(html).not.toContain("Confirm, then record it");
  });

  it("aligns left and wraps below lg, and is the right-hand column from lg up", () => {
    const html = render();
    // The block itself: left-aligned and start-aligned below lg, the column it was above it.
    expect(html).toContain("items-start gap-1 text-left lg:items-end lg:text-right");
  });

  it("leaves no line set to nowrap except above lg", () => {
    const html = render();
    const classes = Array.from(html.matchAll(/class="([^"]*)"/g)).flatMap((m) => m[1].split(/\s+/));
    const nowrap = classes.filter((token) => token.endsWith("whitespace-nowrap"));
    // Every one of them is the lg: token. An unprefixed nowrap in one column is a line the
    // card has to clip to fit, which is what put "ast attempt" on the screen.
    expect(nowrap.length).toBeGreaterThan(0);
    expect(nowrap.every((token) => token.startsWith("lg:"))).toBe(true);
  });

  it("puts the cap on its own line below lg and back beside the figure above it", () => {
    const html = render();
    // The span that carries the cap. It is the one place the two figures are separated, and
    // all three of its classes were breakable with the rest of the suite green.
    // Figure-agnostic: this case owns the three classes, and the cap figure is now the one the row
    // recorded rather than the order's total. Matching the digits would make a money change red a
    // layout case.
    const span = html.match(/<span class="([^"]*)">\s*of [\d.,]+ EGP\s*<\/span>/);
    expect(span).not.toBeNull();
    const tokens = span![1].split(/\s+/);

    // Below lg it is a block of its own, so the cap starts a line instead of wrapping
    // mid-figure and leaving the currency alone. An unprefixed `inline` would undo that.
    expect(tokens).toContain("block");
    expect(tokens).not.toContain("inline");
    // From lg up it is the inline suffix it was, with the space before "of".
    expect(tokens).toContain("lg:inline");
    expect(tokens).toContain("lg:ml-1");
    expect(tokens).not.toContain("ml-1");

    // And the figure still carries its own text: the cap moved, the money did not.
    expect(html).toContain("still owed");
    expect(html).toContain("200.00 EGP");
    // The cap is the row's own envelope (200.00), not the order's total (251.00): the settle route
    // pays the envelope less the money back, so naming the total promises money it will not send.
    expect(html).toContain("of 200.00 EGP");
  });

  it("gives the heading and the intro the row below md, with Refresh beside them above it", () => {
    // Source, not render: jsdom computes no layout, so a mounted page cannot say whether the
    // paragraph got the row or was squeezed to 180px beside the button. The class list is the
    // only place the stack exists in a test, and both halves are asserted because either one
    // alone passes on the broken header.
    const page = require("fs").readFileSync(
      require("path").join(__dirname, "../../apps/admin-ui/src/app/dashboard/refunds/page.tsx"),
      "utf8",
    );
    expect(page).toContain("flex flex-col items-start gap-4 mb-6 md:flex-row md:items-start md:justify-between");
    // And not the side-by-side header that squeezed the paragraph to 180px at 390.
    expect(page).not.toContain("flex items-start justify-between gap-4 mb-6");
  });
});

describe("the dashboard frame and the settle failure", () => {
  const read = (p: string) =>
    require("fs").readFileSync(require("path").join(__dirname, "../../apps/admin-ui/src/app", p), "utf8");

  it("lets the table scroll inside its card instead of the whole document", () => {
    // Source, not render: this is a flex child's min-width, and jsdom has no layout engine, so a
    // mounted page cannot tell a shrinkable column from one that grows to fit the table. The two
    // files are read because the frame moved out of layout.tsx into AdminShell when it gained the
    // phone drawer: the layout still has to draw it, and the frame still has to keep the column
    // shrinkable. What can be rendered - that the rows sit in a scrolling card - is in
    // admin-refund-queue-page.spec.tsx.
    expect(read("dashboard/layout.tsx")).toContain("<AdminShell>");
    expect(read("shared/components/AdminShell.tsx")).toContain("flex-1 min-w-0");
  });
});

// The other route that records a hand payout. It asked the provider and never asked
// whether the payment had been charged back, so a disputed row was a row it settled:
// the buyer kept the bank's reversal and was paid again by hand.
// An unverified refund is one nobody could read at the payment provider. The route that settles
// it exists and the queue did not list it, so the sentence "check the provider, then record it"
// sent a person to a screen with no control on it. This is that control, and the whole point of
// it is that the listing must not become a way to settle the row without the provider having
// been asked: the acknowledgement records that the person looked, and the route's own read is
// what decides. Every case below drives one half of that pair.
describe("an unverified refund in the queue", () => {
  const queueRow = (over: any) => ({
    id: "o1",
    status: "Cancelled",
    total: 400,
    refundedMinor: 40000,
    refundOwedMinor: 40000,
    refundAttempts: 2,
    paymentMethod: "Credit Card",
    ...over,
  });

  const settle = async (orderId = "o1", requestBody: any = { reference: "vodafone-1" }) => {
    const req: any = { params: { orderId }, user: { id: "admin-1" }, body: requestBody };
    const res = makeRes();
    const next = jest.fn();
    await settleManualOrderRefund(req, res, next);
    return { res, next };
  };

  it("lists the row and offers it the control, which is the only way to reach the route", async () => {
    db.orders.findMany.mockResolvedValue([queueRow({ refundStatus: "unverified", paymentIntentId: "pi_1" })]);

    const res = await call();

    // Listed at all: without this the row is unreachable, which is the defect.
    expect(body(res).orders).toHaveLength(1);
    // And offered the job that asks the provider first, not a hand payout: nothing about this row
    // says the money did not move.
    expect(body(res).orders[0].settleKind).toBe("confirm_provider_first");
    expect(body(res).orders[0].canSettle).toBe(true);
    expect(body(res).orders[0].settleKind).not.toBe("pay_by_hand");
  });

  it("lists an unverified row with no payment intent and offers it no control", async () => {
    // Nothing to ask, so nothing to acknowledge: the route refuses this row whatever the body
    // says, and the queue must not draw a button the route would refuse.
    db.orders.findMany.mockResolvedValue([queueRow({ refundStatus: "unverified", paymentIntentId: null })]);

    const res = await call();

    expect(body(res).orders).toHaveLength(1);
    expect(body(res).orders[0].canSettle).toBe(false);
    expect(body(res).orders[0].settleKind).toBeNull();
  });

  it("refuses an unverified row nobody has acknowledged, and names the control that reads it", async () => {
    // The sentence a person meets when they try to record without acknowledging. It has to name a
    // control, or the route's refusal is a wall - and the control it names has to be one that can
    // change the answer. The first pass over this sentence named the recording control, which on an
    // unverified row tells a person to record a payout before anyone has read the provider; the
    // control that can actually move the row is the provider-only read, printed on the row as
    // "Check provider refund".
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "unverified",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
    });

    const { res } = await settle("o1", { reference: "vodafone-1" });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(String(body(res).message)).toContain("Check provider refund");
    // Named as the queue's control, not as a field on the order: the words a person can act on
    // are the ones printed on the button they are looking at.
    //
    // And it must not name the recording control: on an unverified row that tells a person to record
    // a payout before anyone has read the provider. (The recording arm does not reach this sentence at
    // all - it posts acknowledgeUnverified and passes the gate - so a comment claiming the person is
    // inside that control would invite someone to delete the acknowledgement as redundant.)
    expect(String(body(res).message)).not.toContain("Confirm, then record it");
    expect(String(body(res).message)).not.toMatch(/refund queue/i);
    // Nothing was asked and nothing was written: this refusal is before the provider read.
    expect(refundStateAtProvider).not.toHaveBeenCalled();
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("asks the provider on a provider-only request, which is the whole job of that control", async () => {
    // "Check provider refund" posts { providerOnly: true } and nothing else, with no acknowledgement
    // and no reference. The acknowledgement gate used to refuse that request before the read, so the
    // control answered 409 on every unverified row and the provider was never asked: the case that
    // asserted the 409 could not see it, because a dead control and a working one answer the same
    // thing on that arm. This one asserts the call.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "unverified",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
    });
    (refundStateAtProvider as jest.Mock).mockResolvedValue("none");

    const { res } = await settle("o1", { providerOnly: true });

    expect(refundStateAtProvider).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(String(body(res).message)).toContain("No payout was sent or recorded");
    // A read that finds nothing sends nothing and records nothing: the payout is still the person's
    // to record, with the reference the transfer carries.
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("answers the provider-only question on a row that carries no figure, instead of asking for a payout amount", async () => {
    // The price is an input a payout needs, and this request makes no payout: it asks whether the
    // provider sent the refund. The read used to sit above the provider-only return, so a row with no
    // recorded figure answered REFUND_AMOUNT_NOT_RECORDED - a person pressing "Check provider refund"
    // told their payout amount was missing, about a payout they were not making. The probe above is
    // the only read this arm needs, and it has already answered by the time the arm is chosen.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "unverified",
      refundOwedMinor: null,
      total: 400,
      refundedMinor: 0,
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
    });
    (refundStateAtProvider as jest.Mock).mockResolvedValue("none");

    const { res } = await settle("o1", { providerOnly: true });

    expect(refundStateAtProvider).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(String(body(res).message)).toContain("No payout was sent or recorded");
    // The sentence this case exists to keep off the screen, and the reason it was there.
    expect(String(body(res).message)).not.toContain("no recorded refund amount");
    expect(body(res).details?.reason).not.toBe("refund_amount_not_recorded");
    // A read that finds nothing writes nothing.
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("still refuses the hand payout on that same row, for the figure it does not carry", async () => {
    // The other half, and the one that proves the reorder did not weaken the guard: the payout path
    // needs a figure, so a row without one is refused for it - before anything is written, and on a
    // status that reaches this route without an acknowledgement.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "manual",
      refundOwedMinor: null,
      total: 400,
      refundedMinor: 0,
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
    });
    (refundStateAtProvider as jest.Mock).mockResolvedValue("none");

    const { res } = await settle("o1", { reference: "transfer-1" });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(body(res).details?.reason).toBe("refund_amount_not_recorded");
    expect(String(body(res).message)).toContain("no recorded refund amount");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("takes the row off the queue when the provider says it already sent the refund", async () => {
    // The way out the row needs, and the reason the exemption is worth making: the check records what
    // the provider did, and "refunded" is not a status the queue lists, so the row leaves without a
    // payout ever being recorded.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "unverified",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
    });
    (refundStateAtProvider as jest.Mock).mockResolvedValue("succeeded");
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await settle("o1", { providerOnly: true });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body(res).providerRefund).toBe(true);
    const statusWrites = db.orders.updateMany.mock.calls
      .map((c: any[]) => c[0])
      .filter((call: any) => call?.data?.refundStatus === "refunded");
    expect(statusWrites).toHaveLength(1);
    // Guarded on the status it read, like every other close here.
    expect(statusWrites[0].where).toEqual({ id: "o1", refundStatus: "unverified" });
    // No hand payout: the money went back through the provider.
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("presses the control, asks the provider again, and writes nothing when it still cannot read it", async () => {
    // The trap Main named: an unverified row, the button pressed, the provider still unreadable.
    // The acknowledgement is in the body and it changes nothing about the answer, because the read
    // is the route's own and its refusal stands. If this case ever passes with a write, the four
    // refusals that stop a double pay are decoration.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "unverified",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
    });
    (refundStateAtProvider as jest.Mock).mockResolvedValue("unknown");

    const { res } = await settle("o1", { reference: "vodafone-1", acknowledgeUnverified: true });

    // The provider was asked - that is the difference between this row and a hand payout.
    expect(refundStateAtProvider).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(String(body(res).message)).toMatch(/could not be read/i);
    // And the unverified row is told to leave it to the sweep, not to settle it anyway.
    expect(String(body(res).message)).toMatch(/reconciliation job keeps asking/i);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("refuses an unverified row with no provider to ask, whatever the body says", async () => {
    // No payment intent means no read and no answer, so the acknowledgement would be a record of
    // nothing. No writer produces this row today; the refusal is here so a future one cannot make
    // this route the place it finds out.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "unverified",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      paymentMethod: "Cash on Delivery",
      paymentIntentId: null,
    });

    const { res } = await settle("o1", { reference: "vodafone-1", acknowledgeUnverified: true });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(String(body(res).message)).toMatch(/no payment provider to ask/i);
    expect(refundStateAtProvider).not.toHaveBeenCalled();
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("records the payout once the provider reports nothing issued, so the row is not a dead end", async () => {
    // The other half of the trap: the control has to be a way out, or the cut has only moved the
    // wall. Acknowledged and the provider answers "none" is the one state this records.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "unverified",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
    });
    (refundStateAtProvider as jest.Mock).mockResolvedValue("none");
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await settle("o1", { reference: "vodafone-1", acknowledgeUnverified: true });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(refundStateAtProvider).toHaveBeenCalled();
    expect(db.ledger_entries.create).toHaveBeenCalled();
    // Guarded on the status it read, like every other payout here.
    expect(db.orders.updateMany.mock.calls[0][0].where.refundStatus).toBe("unverified");
  });
});

describe("settleManualOrderRefund on a payment with a chargeback", () => {
  const { DISPUTE_RECONCILIATION_REASON } = require("@packages/utils/reconciliation-reason");

  const settle = async (orderId = "o1") => {
    const req: any = { params: { orderId }, user: { id: "admin-1" }, body: { reference: "vodafone-1" } };
    const res = makeRes();
    const next = jest.fn();
    await settleManualOrderRefund(req, res, next);
    return { res, next };
  };

  it("refuses a row whose payment is in a chargeback dispute, and names it", async () => {
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "manual",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      needsReconciliationAt: new Date(),
      reconciliationReason: DISPUTE_RECONCILIATION_REASON,
    });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(String(body(res).message)).toMatch(/chargeback dispute/);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("refuses a row whose chargeback loss is recorded unless the request names the loss", async () => {
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "manual",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      chargebackLostAt: new Date(),
      chargebackLostMinor: 40000,
    });

    const { res } = await settle();

    // Row 1298: the row has an exit now, and the exit is the confirmation. A request that does not
    // name the figure the order records is refused, and the sentence names the control and the
    // number so the person can act on it.
    expect(res.status).toHaveBeenCalledWith(409);
    expect(String(body(res).message)).toMatch(/chargebackLossMinor as 40000/);
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("refuses when a chargeback lands between the guard and the payout", async () => {
    const clean = {
      id: "o1",
      refundStatus: "manual",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      needsReconciliationAt: null,
      reconciliationReason: null,
    };
    db.orders.findUnique
      .mockResolvedValueOnce(clean)
      .mockResolvedValue({
        ...clean,
        needsReconciliationAt: new Date(),
        reconciliationReason: DISPUTE_RECONCILIATION_REASON,
      });
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(String(body(res).message)).toMatch(/chargeback dispute/);
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("refuses when a chargeback lands between the guard and the provider-probe settle", async () => {
    // The route asks the dispute question inside two transactions. This is the arm
    // that settles after asking the provider, and deleting its re-check used to
    // leave every suite green while the body claimed the question was asked inside
    // the payout transaction.
    const clean = {
      id: "o1",
      refundStatus: "manual",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      refundAttempts: 0,
      paymentIntentId: "pi_1",
      paymentMethod: "Card",
      needsReconciliationAt: null,
      reconciliationReason: null,
    };
    db.orders.findUnique
      .mockResolvedValueOnce(clean)
      .mockResolvedValue({ ...clean, chargebackLostAt: new Date(), chargebackLostMinor: 40000 });
    (refundStateAtProvider as jest.Mock).mockResolvedValue("succeeded");
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(String(body(res).message)).toMatch(/already has the money/);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("still settles a row with no dispute on it", async () => {
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "manual",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      needsReconciliationAt: null,
      reconciliationReason: null,
    });
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.ledger_entries.create).toHaveBeenCalled();
  });
});

// The row has to stop inviting the transfer, not only refuse to record it. A queued
// refund keeps its status while its payment is disputed, so this screen cannot tell
// on its own that the bank has already refunded the buyer.
describe("a row a chargeback took back", () => {
  const { DISPUTE_RECONCILIATION_REASON } = require("@packages/utils/reconciliation-reason");

  const disputedRow = {
    id: "o1",
    status: "Paid",
    refundStatus: "manual",
    refundOwedMinor: 40000,
    total: 400,
    refundedMinor: 40000,
    refundAttempts: 0,
    needsReconciliationAt: new Date(),
    reconciliationReason: DISPUTE_RECONCILIATION_REASON,
  };

  it("carries the refusal sentence and offers no settle action", async () => {
    db.order_cases.findMany.mockResolvedValue([]);
    db.orders.findMany.mockResolvedValue([disputedRow]);
    db.orders.count.mockResolvedValue(1);

    const res = await call();
    const row = body(res).orders[0];

    expect(row.canSettle).toBe(false);
    expect(row.handPayoutBlocked).toMatch(/chargeback dispute/);
  });

  it("still offers the action on an ordinary queued row", async () => {
    db.order_cases.findMany.mockResolvedValue([]);
    db.orders.findMany.mockResolvedValue([{ ...disputedRow, needsReconciliationAt: null, reconciliationReason: null }]);
    db.orders.count.mockResolvedValue(1);

    const res = await call();
    const row = body(res).orders[0];

    expect(row.canSettle).toBe(true);
    expect(row.handPayoutBlocked).toBeNull();
  });

  it("says it in the row's own sentence, ahead of the invitation", () => {
    const reason = refundReason({ ...disputedRow, handPayoutBlocked: "This payment was taken back through a chargeback." });
    expect(reason).toBe("This payment was taken back through a chargeback.");
    // And the old invitation is not also on the row.
    expect(reason).not.toMatch(/sent by hand/);
  });
});

// Row 1300: the queue's own projection is what the screen prices. The amount a row
// offers a person is `refundStillOwedMinor` of the row the queue returns, so a select
// that lost the base hands the screen a row priced on the absent-base arm - 800.00
// where the settle route writes 600.00 for the same row.
describe("the row the queue hands the screen", () => {
  it("carries the case and the mark the control posts to", async () => {
    // The control posts to the clear route, which takes a case id, and it renders only on an order
    // whose payment is marked. Both have to come off the read: a field the select drops and a field
    // the table ignores fail the same way on the screen, so this goes through the real select.
    const row: Record<string, any> = {
      id: "o1",
      status: "Cancelled",
      paymentMethod: "Credit Card",
      refundStatus: "manual",
      refundOwedMinor: null,
      refundAttempts: 0,
      refundLastAttemptAt: new Date("2026-12-08T00:00:00.000Z"),
      refundedMinor: 0,
      total: 400,
      refundNote: null,
      needsReconciliationAt: null,
      reconciliationReason: null,
      reconciliationKind: null,
      chargebackLostAt: null,
      chargebackLostMinor: null,
      refundUnattributedAt: new Date("2026-12-08T00:00:00.000Z"),
      openCaseId: "case-1",
      createdAt: new Date("2026-12-08T00:00:00.000Z"),
      updatedAt: new Date("2026-12-08T00:00:00.000Z"),
      user: { id: "buyer-1", name: "Buyer", email: "b@example.test" },
      shop: { id: "shop-1", name: "Shop" },
    };
    db.order_cases.findMany.mockResolvedValue([]);
    db.orders.count.mockResolvedValue(1);
    db.orders.findMany.mockImplementation(async ({ select }: any) => {
      const projected: Record<string, any> = {};
      for (const key of Object.keys(select)) if (key in row) projected[key] = row[key];
      return [projected];
    });

    const listed = body(await call()).orders[0];

    expect(listed.openCaseId).toBe("case-1");
    expect(listed.refundUnattributedAt).toBeTruthy();
  });

  it("carries the base its cap was written beside, so the offer matches the payout", async () => {
    const row: Record<string, any> = {
      id: "o1",
      status: "Paid",
      paymentMethod: "Credit Card",
      refundStatus: "manual",
      refundOwedMinor: 80000,
      refundSettledMinor: 20000,
      refundSettledBaseMinor: 0,
      total: 1000,
      refundedMinor: 80000,
      refundAttempts: 0,
      refundLastAttemptAt: new Date("2026-12-08T00:00:00.000Z"),
      refundNote: null,
      needsReconciliationAt: null,
      reconciliationReason: null,
      reconciliationKind: null,
      chargebackLostAt: null,
      chargebackLostMinor: null,
      createdAt: new Date("2026-12-08T00:00:00.000Z"),
      updatedAt: new Date("2026-12-08T00:00:00.000Z"),
      user: { id: "buyer-1", name: "Buyer", email: "b@example.test" },
      shop: { id: "shop-1", name: "Shop" },
    };
    db.order_cases.findMany.mockResolvedValue([]);
    db.orders.count.mockResolvedValue(1);
    db.orders.findMany.mockImplementation(async ({ select }: any) => {
      const projected: Record<string, any> = {};
      for (const key of Object.keys(select)) if (key in row) projected[key] = row[key];
      return [projected];
    });

    const res = await call();
    const listed = body(res).orders[0];

    expect(Object.keys(listed)).toContain("refundSettledBaseMinor");
    expect(refundStillOwedMinor(listed)).toBe(60000);
  });

  it("carries the order's number, so the row can print it instead of the id's tail", async () => {
    // The queue's payload had no orderNumber at all, so the screen could only print
    // the id: the read was the half that was missing, not the label. This row goes
    // through the real select and then through the table, because a number the read
    // drops and a number the table ignores fail the same way on the screen.
    const row: Record<string, any> = {
      id: "66f1a2b3c4d5e6f708091234",
      orderNumber: "ORD-1044",
      status: "Paid",
      paymentMethod: "Credit Card",
      refundStatus: "manual",
      refundOwedMinor: 80000,
      refundSettledMinor: 20000,
      refundSettledBaseMinor: 80000,
      total: 1000,
      refundedMinor: 80000,
      refundAttempts: 0,
      refundLastAttemptAt: new Date("2026-12-08T00:00:00.000Z"),
      refundNote: null,
      needsReconciliationAt: null,
      reconciliationReason: null,
      reconciliationKind: null,
      chargebackLostAt: null,
      chargebackLostMinor: null,
      createdAt: new Date("2026-12-08T00:00:00.000Z"),
      updatedAt: new Date("2026-12-08T00:00:00.000Z"),
      user: { id: "buyer-1", name: "Buyer", email: "b@example.test" },
      shop: { id: "shop-1", name: "Shop" },
    };
    db.order_cases.findMany.mockResolvedValue([]);
    db.orders.count.mockResolvedValue(1);
    db.orders.findMany.mockImplementation(async ({ select }: any) => {
      const projected: Record<string, any> = {};
      for (const key of Object.keys(select)) if (key in row) projected[key] = row[key];
      return [projected];
    });

    const res = await call();
    const listed = body(res).orders[0];

    expect(listed.orderNumber).toBe("ORD-1044");
    const html = renderToStaticMarkup(React.createElement(RefundsTable, { rows: [listed] }));
    expect(html).toContain("ORD-1044");
    expect(html).not.toContain("#091234");
  });
});

// A person's own priced figure on a row with no status: the shape `clearUnattributedRefund` writes
// (`cases.ts:2963` - the figure, the source and the cleared drift mark in one update, and no status
// at all). It matched none of the queue's four arms, and `refundOwedSource` had no reader anywhere,
// so the figure was visible to every reader that computes money and to no screen a person works
// from. Option 1: one arm on the source, and the route's gate widened to the same narrow shape.
describe("a person-priced owed figure with no status", () => {
  const queueRow = (over: any) => ({
    id: "o1",
    status: "Cancelled",
    total: 400,
    refundedMinor: 40000,
    refundOwedMinor: 40000,
    refundOwedSource: "person",
    paymentMethod: "Credit Card",
    paymentIntentId: "pi_person",
    refundStatus: null,
    ...over,
  });
  const settle = async (orderId = "o1", requestBody: any = { reference: "vodafone-1" }) => {
    const req: any = { params: { orderId }, user: { id: "admin-1" }, body: requestBody };
    const res = makeRes();
    await settleManualOrderRefund(req, res, jest.fn());
    return { res };
  };

  it("lists the row, and the arm's where is the narrow shape and nothing wider", async () => {
    db.orders.findMany.mockResolvedValue([queueRow({})]);
    db.orders.count.mockResolvedValue(1);

    const res = await call();

    const where = db.orders.findMany.mock.calls[0][0].where;
    const arm = (where.OR as Record<string, any>[]).find((clause) => "refundOwedSource" in clause);
    expect(arm).toBeDefined();
    if (!arm) throw new Error("the person-priced arm is not in the where the queue sent");
    // The absence of the column, not an explicit null: the person-priced writer leaves
    // `refundStatus` unwritten, and on the adapter `{ refundStatus: null }` matches an explicit
    // null while `{ isSet: false }` matches the unwritten column - the two are different rows.
    expect(arm).toMatchObject({
      refundStatus: { isSet: false },
      refundOwedSource: "person",
      refundOwedMinor: { gt: 0 },
    });
    // The exclusion as the object the client is asked to accept, with the columns spelled here
    // rather than taken from the same function production spreads in: a comparison against
    // `chargebackLossAbsentWhere()` would agree with itself whatever it named. A search of the
    // serialised arm for "chargebackLost" passes on any key that contains the word - it cannot tell
    // `chargebackLostAt`, the column the marker is recorded in, from `chargebackLostMinor`.
    expect(arm).toEqual(
      expect.objectContaining({
        AND: [
          { OR: [{ chargebackLostAt: null }, { chargebackLostAt: { isSet: false } }] },
          {
            OR: [
              { chargebackLostMinor: null },
              { chargebackLostMinor: { isSet: false } },
              { chargebackLostMinor: { lte: 0 } },
            ],
          },
        ],
      }),
    );
    // Exactly `{ isSet: false }`. An `in`, a `not` or an `equals` added to the same key would still
    // satisfy the partial shape above, and would put a status back on an arm whose whole point is
    // that the person-priced writer leaves none.
    expect(arm.refundStatus).toEqual({ isSet: false });

    const row = body(res).orders[0];
    expect(row.refundOwedSource).toBe("person");
    expect(row.canSettle).toBe(true);
    expect(row.settleKind).toBe("settle_person_priced");
    expect(refundReason(row)).toContain("a figure someone entered");
    // The row must not tell an admin to send money before the provider has been asked. This row
    // HAS a payment intent to ask about, so the table renders "Check provider refund" beside the
    // settle control, and the sentence names that control rather than denying it exists. The
    // safeguard is the same either way: record only a payout already made by hand.
    expect(refundReason(row)).toContain('Use "Check provider refund" first');
    expect(refundReason(row)).toContain("record here only a payout you have already made by hand");
    // It asks; it does not send. The route closes the row on one provider answer, so "writes
    // nothing" would be false there and this sentence does not say it.
    expect(refundReason(row)).toContain("sends no money from here");
    expect(refundReason(row)).not.toContain("writes nothing");
    expect(refundReason(row)).not.toContain("Pay it by hand");
    expect(refundReason(row)).not.toContain("no provider refund to check");
    expect(settleActionLabel(row.settleKind)).toBe("Record the hand payout");
    // The provider question stays available beside the payout: a row a person priced can still be
    // one where the provider already sent something, and asking is the safe move before sending.
    expect(row.canConfirmProvider).toBe(true);
  });

  it("treats a status holding only spaces as the no-status row it is", async () => {
    // `stateOf` trims, so "   " is the same as no status: the column is there, it says nothing, and
    // the person-priced arm is the arm that owns it. Read raw, "   " is not "" and the row loses the
    // settle control - a row a person priced becomes a row nobody can work from.
    db.orders.findMany.mockResolvedValue([queueRow({ refundStatus: "   " })]);
    db.orders.count.mockResolvedValue(1);

    const res = await call();
    const row = body(res).orders[0];

    expect(row.canSettle).toBe(true);
    expect(row.settleKind).toBe("settle_person_priced");
  });

  it("tells the truth on a person-priced row that has no provider to ask", async () => {
    // The other variant: no payment intent, so the table renders no "Check provider refund" and
    // the sentence must not promise one. Saying "use the check control" on a row that has none is
    // the same class of lie as denying one that is there.
    const base = queueRow({ refundOwedSource: "person" });
    db.orders.findMany.mockResolvedValue([{ ...base, paymentIntentId: null, paymentMethod: null }]);
    db.orders.count.mockResolvedValue(1);

    const res = await call();
    const row = body(res).orders[0];

    expect(row.canConfirmProvider).toBe(false);
    expect(row.settleKind).toBe("settle_person_priced");
    expect(refundReason(row)).toContain("No provider check is available on this row");
    // No claim about what the provider has or has not sent: the row cannot support one.
    expect(refundReason(row)).not.toContain("no provider refund to check");
    expect(refundReason(row)).not.toContain('Use "Check provider refund"');
    // The safeguard does not vary with the control.
    expect(refundReason(row)).toContain("Record it only if you have already paid the buyer by hand");
  });

  it("leaves a case-owned hand refund in the lane it already had", async () => {
    db.orders.findMany.mockResolvedValue([
      queueRow({ refundStatus: "manual_pending", refundOwedSource: "person" }),
    ]);
    db.orders.count.mockResolvedValue(1);

    const res = await call();

    const arm = (db.orders.findMany.mock.calls[0][0].where.OR as Record<string, any>[]).find(
      (clause) => "refundOwedSource" in clause,
    );
    // The arm asks for the column's ABSENCE, not an explicit null: the legacy writer writes no
    // status at all, and measured on the adapter `{ refundStatus: null }` matches an explicit
    // null and not an absent column - so the old spelling selected a different population.
    expect(arm).toMatchObject({ refundStatus: { isSet: false } });
    expect(body(res).orders[0].settleKind).not.toBe("settle_person_priced");
  });

  it("records the payout on that row, and the write still pins the status it read", async () => {
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: null,
      refundOwedSource: "person",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_person",
    });
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(200);
    const write = db.orders.updateMany.mock.calls.find((c: any[]) =>
      c[0]?.data && "refundOwedMinor" in c[0].data,
    );
    expect(write).toBeDefined();
    // The guard on this row is the status column's absence plus the source the figure came
    // from - the same pair the queue arm selects on. A `refundStatus: null` clause here would
    // match nothing on the row the queue offers, and the payout would answer 409 with no record.
    expect(write![0].where).toMatchObject({ id: "o1", refundOwedSource: "person" });
    expect(write![0].where.refundStatus).toBeUndefined();
    expect(write![0].where.AND).toContainEqual({ refundStatus: { isSet: false } });
    // The figures the payout was priced from are still pinned at the write.
    expect(write![0].where.AND.length).toBeGreaterThan(1);
    expect(write![0].data.refundStatus).toBe("refunded");
  });

  it("settles a person-priced row whose status holds only spaces", async () => {
    // The settle route reads the same pair the queue arm does, and through the same normaliser:
    // "   " is a status that says nothing, so this is the row a person priced and the route takes
    // it. Read raw, "   " is not "" and the payout answers 409 on a row the queue just offered.
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: "   ",
      refundOwedSource: "person",
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_person",
    });
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("refuses a status-less row that no person priced", async () => {
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: null,
      refundOwedMinor: 40000,
      total: 400,
      refundedMinor: 40000,
    });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(String(body(res).message)).toContain("no refund waiting for a person");
  });

  it("refuses a person-priced row whose figure is not positive", async () => {
    db.orders.findUnique.mockResolvedValue({
      id: "o1",
      refundStatus: null,
      refundOwedSource: "person",
      refundOwedMinor: 0,
      total: 400,
      refundedMinor: 40000,
    });

    const { res } = await settle();

    expect(res.status).toHaveBeenCalledWith(409);
  });
  it("does not offer the provider check again, and keeps the sentence that says why", async () => {
    // #2660 writes refundStatus "manual" with refundProviderRefusedAt and a note. The check was
    // gated on `hasRefundProviderToConfirm`, which asks whether a provider exists - still true on
    // a row the provider has answered for good - so the button stayed on a row whose note says
    // asking cannot change the answer.
    const manualCard = { refundStatus: "manual", paymentMethod: "card", paymentIntentId: "pi_refused" };
    db.orders.findMany.mockResolvedValue([
      queueRow({ ...manualCard, refundProviderRefusedAt: new Date("2026-12-20T10:00:00Z") }),
      queueRow({ ...manualCard }),
    ]);

    const res = await call();
    const [refused, plain] = body(res).orders;

    // The control is gone on the refused row, and the route is still reachable from the row that
    // has not been refused - the gate is the stamp, not the payment method.
    expect(refused.canConfirmProvider).toBe(false);
    expect(plain.canConfirmProvider).toBe(true);
    // The row can still be settled by hand: the refusal is about asking the provider, not about a
    // person sending the money another way.
    expect(refused.canSettle).toBe(true);
    // And the reason is on the row, so a person reads why instead of a button that vanished.
    expect(String(refused.providerCheckNote)).toMatch(/refus/i);
  });
});
