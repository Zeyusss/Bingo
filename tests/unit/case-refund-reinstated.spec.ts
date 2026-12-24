// The reinstatement's other half. A case's hand refund is not the session's obligation, so the
// drain cannot carry it and the re-open never sees it: closeLostChargeback releases the
// reservation the decision wrote (it has to - the bank already returned the buyer's money), and
// when the funds come back nothing puts it back, so the case's settle route refuses with
// `not_reserved` for good. These cases are about the re-price that puts it back, and about the
// states it must not touch.
//
// The transaction is the one thing that has to be real for this to mean anything: the
// reservation goes through withRefundedMinor, which is the writer every cap in the tree goes
// through, so the double below answers the reads and applies the increments the way the store
// does. Mocking the writer instead would prove that this file calls a function.
const mockPrisma: { db: any } = { db: null };

// The logger the notice reports to. Mocked so the case can assert what it says, not only that the
// notice was not sent: the finding behind the missing-userId branch was that a buyer who is never
// told leaves no trace, and an unpinned trace is one the next tidy-up deletes with nothing going red.
const mockLog = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => mockLog,
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    // The real withRefundedMinor opens this transaction on the module's own client, so the
    // spec's double is what it has to run against. It models the rollback as well, because the
    // ordering this arm depends on is that a refusal inside the transaction leaves the order
    // exactly as it was - without it a double keeps the increment a real database undoes.
    $transaction: async (fn: any) => {
      const snapshot = mockPrisma.db?.__snapshot?.();
      try {
        return await fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle(mockPrisma.db));
      } catch (error) {
        mockPrisma.db?.__restore?.(snapshot);
        throw error;
      }
    },
    orders: {
      findUnique: (...args: any[]) => mockPrisma.db.orders.findUnique(...args),
    },
  },
}));

import { caseHandRefundPrice } from "@packages/utils/order-status";
import { foldLogState } from "@packages/utils/order-state";
import {
  repriceCaseRefundForReinstatedLoss,
  restoreCaseRefundClosedByChargeback,
  REPRICE_REFUSALS_A_PERSON_SEES,
} from "../../apps/order-service/src/utils/case-refund-reinstated";
// The queue's own list, which the arm reads rather than restates: one constant, so a third state
// added for the queue cannot leave this arm silent about a row the queue lists.
import { REFUND_QUEUE_STATUSES } from "../../apps/order-service/src/utils/refund-queue-statuses";
import {
  MANUAL_REFUND_PROMISE_BUYER,
  REINSTATED_REFUND_TITLE,
} from "@packages/utils/refund-copy";

type OrderRow = {
  id: string;
  total?: number;
  refundStatus?: string | null;
  refundedMinor?: number | null;
  refundSettledMinor?: number | null;
  refundSettledBaseMinor?: number | null;
  refundSettledAt?: Date | null;
  chargebackLostAt?: Date | null;
  refundOwedMinor?: number | null;
  refundNote?: string | null;
  refundLastAttemptAt?: Date | null;
  /** Who the buyer's notice goes to, and the stamp that keeps it to one. */
  userId?: string | null;
  refundNotifiedAt?: Date | null;
  /**
   * The three columns the order's own event writer reads and moves. They are on the row rather
   * than beside it because the append happens in this transaction and folds from this row: a
   * double that answered the writer from somewhere else would not be modelling the store.
   */
  stateVersion?: number | null;
  stateProjection?: any;
  lastEventAt?: Date | null;
};

type CaseRow = {
  id: string;
  orderId: string;
  decidedAt: Date | null;
  decisionAmountMinor?: number | null;
  refundStatus?: string | null;
  /** The structured close reason: `chargeback_closed_without_payout` on the shape a win hands back. */
  refundCloseReason?: string | null;
  refundReference?: string | null;
};

type State = {
  /** The columns a case changes on the row; the rest stay at the defaults below. */
  order?: Partial<OrderRow>;
  caseRow?: CaseRow | null;
  /** How many OTHER cases still hold the order's refund. */
  otherHolding?: number;
  /**
   * What the in-transaction read of the order answers, when it differs from the pre-read. This
   * is how a case proves the precondition: a double that answers both reads with the same row
   * cannot tell whether the write is conditional at all, which is the way a guard disappears
   * with every test still green.
   */
  thenOrder?: Partial<OrderRow>;
  /** What the in-transaction read of the case answers, when it differs from the pre-read. */
  thenCase?: Partial<CaseRow> | null;
  /**
   * The case row as the CLAIM sees it, when it differs from the row the read saw. The claim's
   * where is a compare-and-set on id, status and amount, so this is what a mover landing in
   * between looks like from inside the transaction.
   */
  claimRow?: Partial<CaseRow>;
};

const makeDb = (state: State = {}) => {
  // The row the writes land on, so a case can assert what the order carries afterwards
  // instead of what a mock was told to answer.
  const order: OrderRow = {
    id: "o1",
    total: 250,
    refundStatus: null,
    refundedMinor: 0,
    refundSettledMinor: 0,
    refundSettledBaseMinor: null,
    refundSettledAt: null,
    chargebackLostAt: null,
    userId: "buyer-1",
    stateVersion: 0,
    stateProjection: null,
    lastEventAt: null,
    ...(state.order ?? {}),
  };
  const reads = { order: 0, case: 0 };
  // The case row as the writes leave it, and the case events this arm recorded. Asserted instead
  // of the mock's instructions, so a claim that matched nothing cannot read as a restore.
  const caseAfter: any = { ...(state.caseRow ?? {}) };
  const caseEvents: any[] = [];
  // The order's log, kept so a case asserts the row the append wrote rather than the call.
  const orderEvents: any[] = [];
  const db: any = {
    orders: {
      // Answers per call, so a case can move the row between the read that prices it and the
      // read inside the transaction that is meant to notice.
      findUnique: jest.fn(async () => {
        reads.order += 1;
        if (reads.order > 1 && state.thenOrder) return { ...order, ...state.thenOrder };
        return { ...order };
      }),
      updateMany: jest.fn(async (args: any) => {
        const data = args?.data ?? {};
        // The notice's claim: one atomic update that only matches while the stamp is unset, so a
        // redelivery finds it set and writes nothing. Modelled here because the case that matters
        // is the second delivery, and a fake that always answers count 1 cannot show it.
        if (data.refundNotifiedAt !== undefined && Array.isArray(args?.where?.AND)) {
          if (order.refundNotifiedAt != null) return { count: 0 };
          order.refundNotifiedAt = data.refundNotifiedAt;
          return { count: 1 };
        }
        if (data.refundedMinor && typeof data.refundedMinor === "object" && "increment" in data.refundedMinor) {
          order.refundedMinor = Number(order.refundedMinor ?? 0) + Number(data.refundedMinor.increment);
        } else if (typeof data.refundedMinor === "number") {
          order.refundedMinor = data.refundedMinor;
        }
        return { count: 1 };
      }),
      update: jest.fn(async (args: any) => {
        Object.assign(order, args?.data ?? {});
        return { ...order };
      }),
    },
    notifications: { create: jest.fn(async () => ({})) },
    order_cases: {
      findFirst: jest.fn(async () => state.caseRow ?? null),
      // The precondition's own read of the case, answered per call for the same reason. The
      // pre-read above is findFirst, so the first findUnique is already the in-transaction
      // one: `thenCase` applies from there.
      findUnique: jest.fn(async () => {
        reads.case += 1;
        const row = state.caseRow ?? null;
        if (!row) return null;
        if (state.thenCase !== undefined) {
          return state.thenCase === null ? null : { ...row, ...state.thenCase };
        }
        return { ...row };
      }),
      count: jest.fn(async () => state.otherHolding ?? 0),
      // Both questions this suite asks go through the both-types reader: which case was ever
      // decided on the order, and how many other cases hold money on it. The reader sends one
      // pipeline, so the store answers with every case on the order - the suite's own row plus
      // `otherHolding` others - and each caller's predicate decides which of them count.
      // Both questions this suite asks go through the both-types reader: which case was ever
      // decided on the order, and how many other cases hold money on it. The reader sends one
      // pipeline, so the store answers with every case on the order it was asked about - the
      // suite's own row plus `otherHolding` others - and each caller's predicate decides which
      // of them count. The order id comes from the pipeline, so the double models the match
      // rather than answering whatever it is asked.
      aggregateRaw: jest.fn(async (args: any) => {
        const inList = args?.pipeline?.[0]?.$match?.orderId?.$in ?? [];
        const orderId = String(
          inList.map((value: any) => (value && typeof value === "object" ? value.$oid : value))[0] ?? ""
        );
        const caseRow = state.caseRow;
        const own = caseRow && String(caseRow.orderId ?? orderId) === orderId;
        return [
          ...(own && caseRow
            ? [
                {
                  // The whole fixture row, encoded: the reader hands back the row as the
                  // database would, and a narrowed copy would quietly drop the field a case is
                  // about (refundCloseReason, decisionOutcome) and read as absent.
                  ...caseRow,
                  _id: { $oid: String(caseRow.id) },
                  orderId,
                  decidedAt: caseRow.decidedAt
                    ? { $date: new Date(caseRow.decidedAt).toISOString() }
                    : null,
                },
              ]
            : []),
          ...Array.from({ length: state.otherHolding ?? 0 }, (_, i) => ({
            _id: { $oid: `case-other-${i + 1}` },
            orderId,
            status: "open",
          })),
        ];
      }),
      // The claim itself: the write that puts the case in the transaction's write set. It
      // EVALUATES its where against the row rather than answering a number, because a double
      // that ignores its arguments keeps the guard green after a clause is removed from it -
      // which is exactly how the claim shipped unpinned the first time. The row it writes is
      // kept, so a case can assert what the case reads afterwards instead of what a mock was
      // told to answer.
      updateMany: jest.fn(async (args: any) => {
        const where = args?.where ?? {};
        const row: any = { ...(state.caseRow ?? {}), ...(state.claimRow ?? {}) };
        const matches =
          where.id === row.id &&
          where.refundStatus === row.refundStatus &&
          Number(where.decisionAmountMinor) === Number(row.decisionAmountMinor) &&
          ("refundCloseReason" in where
            ? where.refundCloseReason === (row.refundCloseReason ?? null)
            : true);
        if (matches) Object.assign(caseAfter, args?.data ?? {});
        return { count: matches ? 1 : 0 };
      }),
    },
    // The order's own log. The append is the fact this suite exists to pin, so the double models
    // the writer's three calls rather than a create alone: the courtesy read by key (a redelivery
    // must not append twice), the log read that decides the next seq, and the append itself.
    order_events: {
      findUnique: jest.fn(async (args: any) => {
        const key = args?.where?.idempotencyKey;
        const found = orderEvents.find((row: any) => row.idempotencyKey === key);
        return found ? { seq: found.seq } : null;
      }),
      // `readOrderLog` reads through the pipeline arm and honours `take` and `direction` itself,
      // so this answers the rows for the order and lets the module do the ordering - a double
      // that sorted or sliced here would be a second reading of the query.
      aggregateRaw: jest.fn(async (args: any) => {
        const match = args?.pipeline?.[0]?.$match ?? {};
        return orderEvents
          .filter((row: any) => (match.kind === undefined ? true : row.kind === match.kind))
          .map((row: any) => ({
            ...row,
            _id: { $oid: row.id },
            orderId: { $oid: row.orderId },
            at: { $date: new Date(row.at).toISOString() },
            data: row.data === undefined ? null : row.data,
          }));
      }),
      create: jest.fn(async (args: any) => {
        const data = args?.data ?? {};
        orderEvents.push({ id: `ev-${orderEvents.length + 1}`, ...data });
        return data;
      }),
    },
    // The version move. `advanceVersion` asks findAndModify for the post-image and refuses a reply
    // that is not the number the caller computed, so the double answers the row it actually moved.
    $runCommandRaw: jest.fn(async (command: any) => {
      if (command?.findAndModify !== "orders") {
        throw new Error(`the double answers findAndModify on orders only, not ${command?.findAndModify}`);
      }
      order.stateVersion = Number(order.stateVersion ?? 0) + 1;
      return { value: { stateVersion: order.stateVersion } };
    }),
    // The restore writes the transition on the case log, so the double has to have somewhere
    // for it to land: a missing model would fail the transaction and read as a refusal.
    case_events: {
      create: jest.fn(async (args: any) => {
        caseEvents.push(args?.data ?? {});
        return args?.data ?? {};
      }),
    },
  };
  // What a rolled-back transaction undoes. Only the rows this double keeps are restored; the
  // call counts on the mocks are left alone, so a case can still assert what was attempted.
  db.__snapshot = () => ({
    order: { ...order },
    caseAfter: { ...caseAfter },
    events: caseEvents.slice(),
    orderEvents: orderEvents.slice(),
  });
  db.__restore = (snap: any) => {
    for (const key of Object.keys(order)) delete (order as any)[key];
    Object.assign(order, snap.order);
    for (const key of Object.keys(caseAfter)) delete caseAfter[key];
    Object.assign(caseAfter, snap.caseAfter);
    caseEvents.length = 0;
    caseEvents.push(...snap.events);
    orderEvents.length = 0;
    orderEvents.push(...snap.orderEvents);
  };
  return { db, order, caseAfter, caseEvents, orderEvents };
};

// What the settle route pays on the row an arm leaves, priced with the same function it prices
// with. A case that asserts only the stored base can agree with its own comment while disagreeing
// with the money, which is how the wrong figure survived here; this reads the outcome.
const settlePays = (row: OrderRow, decidedAt: Date, decisionMinor = 10000) =>
  caseHandRefundPrice({
    status: row.refundStatus,
    decisionMinor,
    settledMinor: row.refundSettledMinor,
    settledBaseMinor: row.refundSettledBaseMinor,
    settledAt: row.refundSettledAt,
    decidedAt,
  });

const decidedCase = (over: Partial<CaseRow> = {}): CaseRow => ({
  id: "case-1",
  orderId: "o1",
  decidedAt: new Date("2026-12-01T09:00:00Z"),
  decisionAmountMinor: 10000,
  refundStatus: "manual_pending",
  ...over,
});

beforeEach(() => {
  mockPrisma.db = null;
});

describe("the buyer is told when a won dispute hands their refund back", () => {
  it("says the reversal was undone and the refund is owed again, in the shared promise's words", async () => {
    const { db, order } = makeDb({
      caseRow: decidedCase({ refundStatus: "manual_settled", refundCloseReason: "chargeback_closed_without_payout" }),
    });
    mockPrisma.db = db;

    await restoreCaseRefundClosedByChargeback(db, { orderIds: ["o1"], disputeId: "dp_1" });

    const sent = db.notifications.create.mock.calls.map((call: any[]) => call[0]?.data);
    expect(sent).toHaveLength(1);
    expect(sent[0].receiverId).toBe("buyer-1");
    // The decision's amount, not the order's total: on a partly-refunded order those differ, and
    // the sentence prints a figure.
    expect(sent[0].message).toContain("100.00 EGP");
    expect(sent[0].message).not.toContain("250.00 EGP");
    expect(sent[0].message).toContain("decided for the shop");
    // What the path actually does: the refund is owed again and a person settles it from the queue.
    // The sentence therefore carries the shared manual-refund promise rather than claiming the money
    // is already coming from the shop, and the sender is "our team", whose queue it is.
    expect(sent[0].message).toContain("is owed to you again");
    expect(sent[0].message).toContain(MANUAL_REFUND_PROMISE_BUYER);
    expect(sent[0].message).not.toContain("is now refunding");
    expect(sent[0].message).not.toContain("from the shop rather than from your bank");
    expect(sent[0].title).toBe(REINSTATED_REFUND_TITLE);
    expect(sent[0].title).not.toContain("being paid by the shop");
    expect(order.refundNotifiedAt).not.toBeNull();
  });

  it("prints the figure through the shared formatter, thousands separator and all", async () => {
    // The hand-rolled version this replaces printed (minor / 100).toFixed(2), so a 1,500.00 refund
    // read "1500.00 EGP" here and "1,500.00 EGP" on every other screen. The case above uses 100.00,
    // which reads the same either way - which is why the formatter went unnoticed.
    const { db } = makeDb({
      // A 2,000.00 order so the 1,500.00 decision fits inside it: the arm refuses a reservation that
      // would go past the order's total, which is a different case's subject.
      order: { total: 2000 },
      caseRow: decidedCase({
        refundStatus: "manual_settled",
        refundCloseReason: "chargeback_closed_without_payout",
        decisionAmountMinor: 150000,
      }),
    });
    mockPrisma.db = db;

    await restoreCaseRefundClosedByChargeback(db, { orderIds: ["o1"], disputeId: "dp_1" });

    const sent = db.notifications.create.mock.calls.map((call: any[]) => call[0]?.data);
    expect(sent).toHaveLength(1);
    expect(sent[0].message).toContain("1,500.00 EGP");
    expect(sent[0].message).not.toContain("1500.00 EGP");
  });

  it("tells them once when the same reinstatement is delivered twice", async () => {
    // The stamp the decision path claims (case-decision.ts:2482): the second delivery finds it set
    // and says nothing. One notice is also what zero notices would answer, which is why the case
    // above asserts the first delivery does send it.
    const { db } = makeDb({
      caseRow: decidedCase({ refundStatus: "manual_settled", refundCloseReason: "chargeback_closed_without_payout" }),
    });
    mockPrisma.db = db;

    await restoreCaseRefundClosedByChargeback(db, { orderIds: ["o1"], disputeId: "dp_1" });
    await restoreCaseRefundClosedByChargeback(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(db.notifications.create).toHaveBeenCalledTimes(1);
  });

  it("says nothing on a row the decision path already notified", async () => {
    // Not a redelivery: a row that ARRIVES already manual_pending with the stamp set, because the
    // decision path wrote it when it told the buyer their refund needed a person
    // (case-decision.ts:2482). The claim here is that same one, so the restore finds the stamp and
    // sends nothing - one notice per entry into manual_pending, or the buyer gets two sentences
    // about one refund.
    //
    // The deletion this case exists to catch is the claim's own arm: drop
    // `AND: [unset("refundNotifiedAt")]` from manualRefundNoticeClaimWhere (case-order-filters.ts)
    // and the double's updateMany stops recognising the claim, the stamp is written over the one
    // already there, and this row is told a second time. A case that only delivered twice would
    // not see that, because the second delivery is refused by the row it just wrote.
    const { db } = makeDb({
      order: { refundNotifiedAt: new Date("2026-12-02T10:00:00Z") },
      caseRow: decidedCase({ refundStatus: "manual_settled", refundCloseReason: "chargeback_closed_without_payout" }),
    });
    mockPrisma.db = db;

    await restoreCaseRefundClosedByChargeback(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(db.notifications.create).not.toHaveBeenCalled();
  });

  it("logs why a row with no buyer is not told, so the silence leaves a trace", async () => {
    // The one path in the notice that sends nothing and has no row to show for it. Without this line
    // the reinstate leaves the order stamped, the reservation written, and no record anywhere that a
    // buyer was owed a sentence - which is exactly the state nobody notices until someone asks.
    const { db } = makeDb({
      order: { userId: null },
      caseRow: decidedCase({ refundStatus: "manual_settled", refundCloseReason: "chargeback_closed_without_payout" }),
    });
    mockPrisma.db = db;
    mockLog.warning.mockClear();

    await restoreCaseRefundClosedByChargeback(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(db.notifications.create).not.toHaveBeenCalled();
    expect(mockLog.warning).toHaveBeenCalledTimes(1);
    const line = String(mockLog.warning.mock.calls[0][0]);
    expect(line).toContain("o1");
    expect(line).toContain("no buyer");
  });
});

describe("re-pricing a case's hand refund a reinstated loss released", () => {
  it("puts the reservation back, priced from the order's own facts", async () => {
    // The shape the close leaves: no refund state, nothing recorded as refunded, no loss
    // (the win cleared it), and a decided case whose hand refund is still waiting.
    const { db, order } = makeDb({ caseRow: decidedCase() });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, {
      orderIds: ["o1"],
      disputeId: "dp_1",
    });

    expect(result.repriced).toEqual([{ orderId: "o1", caseId: "case-1", amountMinor: 10000 }]);
    expect(result.skipped).toEqual([]);
    // The write this arm makes, on the same spy the case_gone path asserts is never called:
    // without this line that assertion would pass over a spy nothing ever calls, which is the
    // shape of a check that cannot fail.
    expect(db.orders.update).toHaveBeenCalled();
    expect(db.orders.updateMany).toHaveBeenCalled();
    // What the settle route reads: the reservation is on the order again, the obligation is the
    // decision's amount, and the base is the settled marker as of the decision - nothing had
    // settled on this fixture, so both operands are 0 and the payout is the whole decision.
    expect(order.refundStatus).toBe("manual_pending");
    expect(order.refundOwedMinor).toBe(10000);
    expect(order.refundedMinor).toBe(10000);
    expect(order.refundSettledBaseMinor).toBe(0);
    expect(settlePays(order, decidedCase().decidedAt as Date)).toEqual({ kind: "owed", owedMinor: 10000 });
    expect(order.refundLastAttemptAt).toBeInstanceOf(Date);
    expect(String(order.refundNote ?? "")).toContain("owed again");
  });

  it("reserves the decision's amount, not the remainder, so the settle route will pay it", async () => {
    // The settle route refuses a payout larger than what the order records as reserved
    // (`reserved < amountMinor`), so the reservation has to be the decision - exactly as the
    // decision wrote it - and the remainder is priced from the marker at settle time. 40.00
    // of the 100.00 decision settled before the loss: the reservation is still 100.00, and
    // refundedMinor ends at 40.00 already recorded plus the 100.00 reserved.
    const { db, order } = makeDb({
      caseRow: decidedCase(),
      order: { refundedMinor: 4000, refundSettledMinor: 4000, refundSettledBaseMinor: 0 },
    });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([{ orderId: "o1", caseId: "case-1", amountMinor: 10000 }]);
    expect(order.refundOwedMinor).toBe(10000);
    // Ruled 12 Dec: the column carries what the order has committed, and 40.00 of this
    // decision's 100.00 arrived after its base, so the reservation adds 60.00 and the row reads
    // 100.00 - the figure the buyer will actually end at. It read 140.00 while the reservation
    // branch added the whole amount over money the column already counted.
    expect(order.refundedMinor).toBe(10000);
    // The base is the recorded one, which is the base the price above used: the row records a
    // decision base of 0.00 and 40.00 settled since, so the settle route prices 60.00 - the
    // figure the price at the top of this arm computed. Stamping the marker (40.00) instead
    // would make the difference zero and pay the whole 100.00. The outcome, not just the field:
    // 60.00 is what the settle route pays on this row, and the buyer ends at 100.00.
    expect(order.refundSettledBaseMinor).toBe(0);
    expect(settlePays(order, decidedCase().decidedAt as Date)).toEqual({ kind: "owed", owedMinor: 6000 });
  });

  it("falls back to the marker when no base is recorded, so a pre-decision settlement stays outside the cap", async () => {
    // The ordering that separates the two candidate writes. The row records no base, the marker
    // says 40.00 settled, and the settle stamp is before the case was decided - so that 40.00 was
    // counted outside the cap when the decision was made and the decision's 100.00 is on top of
    // it: the buyer should end at 140.00. The price takes the marker as its baseline here
    // (caseHandRefundPrice's own fallback when no base is recorded and the stamps are provable),
    // so the write has to take it too. Stamping 0 would make the settle route subtract the 40.00
    // a second time and pay 60.00.
    const { db, order } = makeDb({
      caseRow: decidedCase(),
      order: {
        refundedMinor: 4000,
        refundSettledMinor: 4000,
        refundSettledBaseMinor: null,
        refundSettledAt: new Date("2026-11-20T09:00:00Z"),
      },
    });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toHaveLength(1);
    expect(order.refundSettledBaseMinor).toBe(4000);
    expect(order.refundOwedMinor).toBe(10000);
    // The outcome: the 40.00 that settled before the decision is outside the cap, so the settle
    // route pays the whole decision and the buyer ends at 140.00.
    expect(settlePays(order, decidedCase().decidedAt as Date)).toEqual({ kind: "owed", owedMinor: 10000 });
  });

  it("stamps the base the price used, and reads it from the row it loaded", async () => {
    // Two properties in one fixture, because both are about the same field. The row records a
    // decision base of 0.00 with 40.00 settled since, so the price above answers 60.00 owed and
    // the write must leave a row that prices the same way - the recorded base, not the marker.
    // And it must come from the row this arm loaded: BOTH operands move behind it - the recorded
    // base to 50.00 and the marker to 90.00 - so a second read inside the write stamps 50.00 and
    // reddens this case, while a write that copies the loaded row stamps 0.00. Moving only the
    // marker is not enough, because the write prefers the recorded base and a second read of it
    // would answer 0.00 and pass. `refund-cap-base-writes.spec.ts` forbids that second read for
    // every writer outside order-refund-record.ts, and this is the case that pins it here.
    const { db, order } = makeDb({
      caseRow: decidedCase(),
      order: { refundedMinor: 4000, refundSettledMinor: 4000, refundSettledBaseMinor: 0 },
      thenOrder: { refundSettledMinor: 9000, refundSettledBaseMinor: 5000 },
    });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toHaveLength(1);
    expect(order.refundSettledBaseMinor).toBe(0);
    // The reservation is still the decision - the settle route's guard reads it - and the base
    // is what makes the settle price 60.00 rather than 100.00.
    expect(order.refundOwedMinor).toBe(10000);
    expect(settlePays(order, decidedCase().decidedAt as Date)).toEqual({ kind: "owed", owedMinor: 6000 });
  });

  it("is idempotent: a redelivery finds the refund state and reserves nothing twice", async () => {
    const { db, order } = makeDb({ caseRow: decidedCase() });
    mockPrisma.db = db;

    await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });
    const second = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(second.repriced).toEqual([]);
    expect(second.skipped).toEqual([
      {
        orderId: "o1",
        why: 'the order already carries a refund state ("manual_pending"), so there is no released reservation to put back',
      },
    ]);
    // The cap did not double: this is the assertion the release's own arithmetic depends on.
    expect(order.refundedMinor).toBe(10000);
  });

  it("leaves a row that still records the loss alone", async () => {
    // A reservation put back under a standing loss is a hold over money the bank kept.
    const { db, order } = makeDb({
      caseRow: decidedCase(),
      order: { chargebackLostAt: new Date("2026-12-04T09:00:00Z") },
    });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([]);
    expect(result.skipped[0].why).toContain("still records the chargeback loss");
    expect(order.refundStatus).toBeNull();
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  it("leaves an order with no decided case alone", async () => {
    const { db } = makeDb({ caseRow: null });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.skipped).toEqual([{ orderId: "o1", why: "no case was ever decided on this order" }]);
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  it("leaves a case whose refund is no longer waiting alone", async () => {
    // The close's other arm and the settle route both end a case as manual_settled; re-pricing
    // one of those would reserve money for a payout that is already recorded as made.
    const { db } = makeDb({ caseRow: decidedCase({ refundStatus: "manual_settled" }) });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.skipped).toEqual([
      {
        orderId: "o1",
        why: 'the case\'s refund is "manual_settled", not a hand refund still waiting to be sent',
      },
    ]);
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  it("refuses to reserve on an order whose other case is open with no reservation", async () => {
    // The status arm of the predicate: the other case holds the order by being open, with no
    // refund status at all, so deleting the status half would let this reserve over it.
    const { db } = makeDb({ caseRow: decidedCase() });
    // Both reads go through the same pipeline: the order's own decided case, and the other
    // case that holds it by being open with no reservation.
    db.order_cases.aggregateRaw.mockImplementation(async () => [
      { ...decidedCase(), _id: { $oid: "case-1" }, decidedAt: { $date: "2026-12-01T09:00:00.000Z" } },
      { _id: { $oid: "case-other" }, orderId: "o1", status: "open" },
    ]);
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.skipped[0].why).toContain("cannot be attributed to this one");
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  it("refuses to reserve on an order a second case still holds", async () => {
    // The rule the close and the settle route both apply: a pooled figure is only
    // attributable while one case holds the order.
    const { db } = makeDb({ caseRow: decidedCase(), otherHolding: 1 });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.skipped[0].why).toContain("cannot be attributed to this one");
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  it("reserves nothing when the decision is already covered by what settled", async () => {
    // caseHandRefundPrice is the one function the settle route prices with: a decision of
    // 100.00 with 100.00 settled since its base owes nothing, and reserving it would put a
    // hold over money that is already back with the buyer.
    const { db } = makeDb({
      caseRow: decidedCase(),
      order: { refundedMinor: 10000, refundSettledMinor: 10000, refundSettledBaseMinor: 0 },
    });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([]);
    // The rendered line, exactly: `covered` is the answer a person can leave alone, and the
    // figures say why without their having to find the pricing function.
    expect(result.skipped[0].why).toBe(
      "the case's hand refund is already covered: 100.00 EGP of the 100.00 EGP decision has moved since it was decided, so there is nothing left to reserve",
    );
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  it("sends an unprovable refund record to a person rather than pricing it", async () => {
    // The base marker is absent and the settled figure moved after the case decided, so the price
    // cannot say how much of the decision has already gone. Nothing is reserved, and the sentence
    // says who has to look - the same treatment the writer's refusals get.
    const { db } = makeDb({
      caseRow: decidedCase(),
      order: {
        refundSettledMinor: 4000,
        refundSettledBaseMinor: null,
        refundSettledAt: new Date("2026-12-05T09:00:00Z"),
      },
    });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([]);
    expect(result.skipped[0].why).toBe(
      "the order's refund record cannot say how much has moved since the case decided, so a reservation cannot be priced from it; a person has to read the order's refunds at the provider",
    );
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  it("says so about an order that no longer exists, and about a decision that refunded nothing", async () => {
    const { db: missing } = makeDb();
    missing.orders.findUnique.mockResolvedValue(null);
    mockPrisma.db = missing;
    expect(
      (await repriceCaseRefundForReinstatedLoss(missing, { orderIds: ["o9"], disputeId: "dp_1" })).skipped,
    ).toEqual([{ orderId: "o9", why: "the order this decision names no longer exists" }]);

    const { db: nothing } = makeDb({ caseRow: decidedCase({ decisionAmountMinor: 0 }) });
    mockPrisma.db = nothing;
    expect(
      (await repriceCaseRefundForReinstatedLoss(nothing, { orderIds: ["o1"], disputeId: "dp_1" })).skipped,
    ).toEqual([
      { orderId: "o1", why: "the decided case refunded nothing, so there is nothing to reserve" },
    ]);
  });

  it("reserves nothing on an order that records no total, so a reservation on it cannot be checked", async () => {
    const { db } = makeDb({ caseRow: decidedCase(), order: { total: 0 } });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.skipped).toEqual([
      { orderId: "o1", why: "the order records no total, so a reservation on it cannot be checked" },
    ]);
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  // The precondition is the half of this write that a spec usually leaves untested: the
  // double answers the pre-read and the in-transaction read with the same row, so removing
  // it changes nothing and every case stays green. These four move the row or the case
  // between those two reads and assert both the refusal's own reason and that no write ran.
  it("refuses when the order picks up a refund state between the read and the write", async () => {
    const { db } = makeDb({ caseRow: decidedCase(), thenOrder: { refundStatus: "manual_pending" } });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([]);
    expect(result.skipped[0].why).toContain("refund_state_present");
    expect(result.skipped[0].why).toContain("carries a refund state that was not there");
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  it("refuses when the loss lands again between the read and the write", async () => {
    const { db } = makeDb({
      caseRow: decidedCase(),
      thenOrder: { chargebackLostAt: new Date("2026-12-04T09:00:00Z") },
    });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([]);
    expect(result.skipped[0].why).toContain("loss_still_recorded");
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  it("refuses when the case moves on between the read and the write", async () => {
    // The mirror of the bug this arm exists for, and the reason the write asks the case and not
    // only the order: a case that leaves manual_pending while the order sits still would be
    // left holding a reservation the settle route will not pay and the reopen will not release.
    const { db } = makeDb({ caseRow: decidedCase(), thenCase: { refundStatus: "manual_settled" } });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([]);
    expect(result.skipped[0].why).toContain("case_moved_on");
    expect(result.skipped[0].why).toContain("manual_settled");
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  it("refuses when the case decides a different amount between the read and the write", async () => {
    const { db } = makeDb({ caseRow: decidedCase(), thenCase: { decisionAmountMinor: 5000 } });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([]);
    expect(result.skipped[0].why).toContain("case_decision_changed");
    expect(result.skipped[0].why).toContain("50.00");
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  it("says the case is gone when it disappears between the read and the write", async () => {
    const { db } = makeDb({ caseRow: decidedCase(), thenCase: null });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([]);
    expect(result.skipped[0].why).toContain("case_gone");
    expect(result.skipped[0].why).toContain("no longer exists");
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  // The order-state gate decides before the case is ever read, so what it says is the whole of
  // what a person hears about that order. Most states it meets are answers - the money is back,
  // or a queued refund is walking it - and a record there asks a person to check money that is
  // already accounted for. The two the refund queue lists are the divergence: on `manual_pending`
  // every action on the row refuses, and on `manual` the queue's own settle would pay a second
  // time against a case that already records the payout. So the token rides on those two and
  // nothing else, and both directions are pinned here.
  it("reads the refund queue's own list rather than a copy of it", () => {
    // Not a comparison of two lists: the arm imports this one. The assertion pins the value the
    // queue works, so a change to it is visible in a spec that touches the arm as well as in the
    // queue's own, and the states below stay tied to what a person actually sees.
    expect([...REFUND_QUEUE_STATUSES]).toEqual(["manual", "manual_pending"]);
  });

  it("records the order-state skip only where the refund queue lists the row and the case has moved", async () => {
    // The divergence, and the one a record exists for: the order is queued for a hand payout the
    // queue lists, and the case has moved off `manual_pending`. On `manual_pending` the row's
    // actions all refuse; on `manual` the queue's settle would pay again over a settled case.
    const stranded: Array<[string, boolean]> = [
      ["manual", true],
      ["manual_pending", true],
      ["pending", false],
      ["unverified", false],
      ["refunded", false],
      ["disputed", false],
    ];
    for (const [refundStatus, recorded] of stranded) {
      const { db } = makeDb({
        caseRow: decidedCase({ refundStatus: "manual_settled" }),
        order: { refundStatus },
      });
      mockPrisma.db = db;
      const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });
      expect(result.repriced).toEqual([]);
      expect(result.skipped).toHaveLength(1);
      expect(result.skipped[0].why).toContain(`the order already carries a refund state ("${refundStatus}")`);
      expect(result.skipped[0].reason).toBe(recorded ? "order_refund_already_queued" : undefined);
      expect(db.orders.update).not.toHaveBeenCalled();
    }
  });

  // The other direction, and the one that keeps the record from becoming noise: a redelivery of
  // the same event finds the order carrying the state this arm wrote and the case still waiting
  // for that hand refund, which is agreement, not a divergence.
  it("stays silent when the order and the case agree on a hand refund still waiting", async () => {
    const { db } = makeDb({ caseRow: decidedCase(), order: { refundStatus: "manual_pending" } });
    mockPrisma.db = db;
    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });
    expect(result.repriced).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0].reason).toBeUndefined();
    expect(REPRICE_REFUSALS_A_PERSON_SEES.has("order_refund_already_queued")).toBe(true);
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  // The token, next to the sentence. The sentence is what a person reads in the log; the token
  // is what the caller turns into a queued record, so a refusal that reads right and carries no
  // token is a refusal nobody is told about. Each of the six refusals is pinned here against the
  // set the caller records on, so a token that drifts (or a new one that arrives without a
  // decision about who sees it) fails on the set rather than silently going quiet.
  it("carries the refusal's own token, and only the refusals that leave the money owed reach a person", async () => {
    const gone = makeDb({ caseRow: decidedCase(), thenCase: null });
    mockPrisma.db = gone.db;
    const goneResult = await repriceCaseRefundForReinstatedLoss(gone.db, {
      orderIds: ["o1"],
      disputeId: "dp_1",
    });
    expect(goneResult.skipped[0].reason).toBe("case_gone");
    expect(REPRICE_REFUSALS_A_PERSON_SEES.has(goneResult.skipped[0].reason!)).toBe(true);
    // And nothing was written. The refusal is raised inside the transaction's precondition,
    // so the property that matters is not the token but the order: a reorder that wrote the
    // reservation before asking would keep the token and put a hold on an order whose case
    // is gone - a hold the settle route cannot pay and the reopen cannot release, because
    // both need the case row. The reason alone would not notice.
    expect(gone.db.orders.update).not.toHaveBeenCalled();
    // And the write the reservation actually uses. `recordRefundedMinor` writes through
    // `tx.orders.updateMany`; `orders.update` is the marker write inside the `write`
    // callback. Pinning only `update` would miss a reservation written on this path, which
    // is the token mistake one level down.
    expect(gone.db.orders.updateMany).not.toHaveBeenCalled();

    const moved = makeDb({ caseRow: decidedCase(), claimRow: { refundStatus: "manual_settled" } });
    mockPrisma.db = moved.db;
    const movedResult = await repriceCaseRefundForReinstatedLoss(moved.db, {
      orderIds: ["o1"],
      disputeId: "dp_1",
    });
    expect(movedResult.skipped[0].reason).toBe("case_moved_on");
    expect(REPRICE_REFUSALS_A_PERSON_SEES.has(movedResult.skipped[0].reason!)).toBe(false);

    // The boundary the record set draws, stated once: the four that are a gap, the three that
    // are an answer somebody made on purpose.
    expect([...REPRICE_REFUSALS_A_PERSON_SEES].sort()).toEqual([
      "amount_above_total",
      "case_gone",
      "conflict",
      "order_refund_already_queued",
    ]);
  });

  // The writer's own refusals arrive with no message, so the arm has to describe them from
  // the figures it returns. These three are the ones a reader meets in the log, and the
  // conflict is the one a race actually reaches: a bare "(conflict)" reads as a bug in this
  // arm, when what happened is that another writer landed first on every attempt.
  it("describes a writer refusal in the order's own figures rather than a token", async () => {
    const { db } = makeDb({
      caseRow: decidedCase(),
      // A refund lands on the order between the pricing read and the write, so the whole
      // total is recorded by the time the increment is attempted: the price said owed and
      // the writer says there is nothing left to add to. This is the race the sentence is for.
      thenOrder: { refundedMinor: 25000, refundSettledMinor: 25000 },
    });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([]);
    // The rendered line, exactly: a figure dropped from it is a person reading a refusal they
    // cannot act on, and nothing else in the tree asserts this string.
    expect(result.skipped[0].why).toBe(
      "the order has nothing left to refund: 250.00 EGP is already recorded against a total of 250.00 EGP, so no reservation was put back",
    );
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  it("says how much the order has left when the reservation would go past its total", async () => {
    const { db } = makeDb({
      caseRow: decidedCase(),
      // 200.00 lands between the two reads, so 50.00 is left of the 250.00 total and the
      // 100.00 decision no longer fits under it.
      thenOrder: { refundedMinor: 20000 },
    });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([]);
    expect(result.skipped[0].why).toBe(
      "the reservation of 100.00 EGP is more than the order has left (50.00 EGP of 250.00 EGP), so no reservation was put back",
    );
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  it("reads a lost compare-and-set as the race it is, not as a bug in this arm", async () => {
    const { db } = makeDb({ caseRow: decidedCase() });
    // Every attempt loses the guarded write, which is what a settlement landing on the same
    // order looks like from here.
    db.orders.updateMany.mockResolvedValue({ count: 0 });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([]);
    // The sentence names neither document: `conflict` reaches the caller from the order's
    // guarded update and from an exhausted retry, which can now be the case claim.
    // It also has to agree with the throw path's sentence about whether a person has a route:
    // one arm cannot say both that a route exists and that nothing writes the reservation back.
    expect(result.skipped[0].why).toBe(
      "another write was landing on this order or on this case at the same time, on every attempt, so nothing was recorded; the reservation of 100.00 EGP is still owed, and no route in the tree writes it back",
    );
    expect(result.skipped[0].why).not.toContain("the order moved");
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  it("writes nothing on the order when the case has moved by the time the claim runs", async () => {
    // The claim is the write that closes the window: the in-transaction read still saw a case
    // waiting, and the claim's where - id, status and amount - is what a mover landing in
    // between fails. No case in this file answers the claim with a number, so the clause that
    // made it miss is the clause this case exercises, and the order is left with nothing.
    const { db, order } = makeDb({
      caseRow: decidedCase(),
      claimRow: { refundStatus: "manual_settled", decisionAmountMinor: 5000 },
    });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([]);
    expect(result.skipped[0].why).toContain("case_moved_on");
    expect(result.skipped[0].why).toContain("still waiting on this order");
    expect(db.orders.update).not.toHaveBeenCalled();
    expect(order.refundedMinor).toBe(0);
    expect(order.refundStatus).toBeNull();
  });

  it("refuses when the case's refund status moves between the read and the claim", async () => {
    // The read saw manual_pending; the claim's where is pinned on that status, so a case that
    // left it between the two makes the claim match nothing. Without the clause the claim would
    // write the reservation over a case that has already moved on.
    const { db, order } = makeDb({ caseRow: decidedCase(), claimRow: { refundStatus: "manual_settled" } });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([]);
    expect(result.skipped[0].why).toContain("case_moved_on");
    expect(db.orders.update).not.toHaveBeenCalled();
    expect(order.refundedMinor).toBe(0);
  });

  it("refuses when the case's decision amount moves between the read and the claim", async () => {
    // The same, on the amount: the claim is pinned on the figure the reservation was priced
    // from, so a decision that lands in between is refused rather than reserved over.
    const { db, order } = makeDb({ caseRow: decidedCase(), claimRow: { decisionAmountMinor: 5000 } });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([]);
    expect(result.skipped[0].why).toContain("case_moved_on");
    expect(db.orders.update).not.toHaveBeenCalled();
    expect(order.refundedMinor).toBe(0);
  });

  it("claims a padded row on the value it read and repairs it to the literal", async () => {
    // The pre-read trims, so "manual_pending " passes it. A claim pinned on the literal would
    // miss this row and then refuse with a sentence saying the case no longer reads
    // manual_pending - which is false, it reads it padded. Keyed on the value read, the row is
    // claimed; the data then writes the canonical value, which is the only thing that makes the
    // row visible to the settle route's gate and to the reopen's release, both of which compare
    // against the literal, and to any `in: ["manual_pending"]` filter.
    const { db, order } = makeDb({ caseRow: decidedCase({ refundStatus: "manual_pending " }) });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([{ orderId: "o1", caseId: "case-1", amountMinor: 10000 }]);
    expect(result.skipped).toEqual([]);
    expect(order.refundOwedMinor).toBe(10000);
    const claim = db.order_cases.updateMany.mock.calls[0][0];
    // Matched on what was read...
    expect(claim.where.refundStatus).toBe("manual_pending ");
    expect(claim.where.decisionAmountMinor).toBe(10000);
    // ...and written canonically, with nothing else written alongside it.
    expect(Object.keys(claim.data)).toEqual(["refundStatus"]);
    expect(claim.data.refundStatus).toBe("manual_pending");
  });

  it("reserves nothing on a case whose decision carries no amount", async () => {
    const { db } = makeDb({ caseRow: decidedCase({ decisionAmountMinor: null }) });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([]);
    expect(result.skipped).toEqual([
      { orderId: "o1", why: "the decided case refunded nothing, so there is nothing to reserve" },
    ]);
    expect(db.order_cases.updateMany).not.toHaveBeenCalled();
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  it("does nothing at all when the reinstatement names no orders", async () => {
    const { db } = makeDb();
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: [], disputeId: "dp_1" });

    expect(result).toEqual({ repriced: [], skipped: [] });
    expect(db.orders.findUnique).not.toHaveBeenCalled();
  });
});

// The other shape the same reinstatement produces. A chargeback can close the case instead of
// leaving it waiting: the decision meets a standing loss, or an admin closes it as a chargeback,
// and the row goes to manual_settled with the structured close reason. The buyer never receives
// the refund, so a win that returns the money to the shop leaves the refund owed again - and
// before this the case stayed settled and no route in the tree could pay it.
describe("the order's own log says the money went back on", () => {
  // The reservation coming back is a movement on the order, and the order's log is where a person
  // reading the order looks for it. `refund_committed` is the fold's existing word for it, so the
  // case asserts the row the append wrote rather than a new vocabulary: the figure it moved to, the
  // figure it replaced, the case it belongs to, and the window it is in.
  it("appends the commitment in the transaction that writes the reservation", async () => {
    const { db, orderEvents } = makeDb({
      order: { stateVersion: 3, refundOwedMinor: 0 },
      caseRow: decidedCase({
        refundStatus: "manual_settled",
        refundCloseReason: "chargeback_closed_without_payout",
      }),
    });
    mockPrisma.db = db;

    await restoreCaseRefundClosedByChargeback(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(orderEvents).toHaveLength(1);
    const [event] = orderEvents;
    expect(event.kind).toBe("refund_committed");
    expect(event.actorType).toBe("system");
    // The version the row moved to, which is the number the append takes.
    expect(event.seq).toBe(4);
    expect(event.data).toMatchObject({
      amountMinor: 10000,
      caseId: "case-1",
      window: "manual_pending",
      previousOwedMinor: 0,
      shape: "closed-by-chargeback",
      clearedBy: "chargeback_closed_without_payout",
    });
    // Keyed on the case and positioned at the row's version, so a second loss-and-win on the same
    // case is a second movement rather than a key that finds the first one and appends nothing.
    expect(String(event.idempotencyKey)).toContain("reprice-for-cleared-loss:case-1");
    expect(String(event.idempotencyKey)).toContain(":v3");
  });

  it("says a refund is owed, on a log the win's own event has not reached", async () => {
    // The state is right because this append is the LAST fact on the log, and nothing asserts the
    // handler keeps the reinstatement after the closed arm's `chargeback_won`. So the case drives
    // the re-price with the win event absent - the window the two blocks sit in - and reads the
    // fold: the order has to say a refund is owed, and it says so because of this row.
    const { db, orderEvents } = makeDb({
      order: { stateVersion: 2, refundOwedMinor: 0 },
      caseRow: decidedCase({
        refundStatus: "manual_settled",
        refundCloseReason: "chargeback_closed_without_payout",
      }),
    });
    mockPrisma.db = db;
    // The loss, and the close's own release of the reservation: the log a won dispute arrives on.
    orderEvents.push(
      { id: "ev-loss", orderId: "o1", seq: 1, at: new Date("2026-12-01T09:00:00Z"), kind: "chargeback_lost", actorType: "provider", idempotencyKey: "dispute:dp_1", data: { disputeId: "dp_1" } },
      { id: "ev-release", orderId: "o1", seq: 2, at: new Date("2026-12-01T09:05:00Z"), kind: "refund_released", actorType: "system", idempotencyKey: "close:case-1", data: { amountMinor: 10000 } },
    );

    await restoreCaseRefundClosedByChargeback(db, { orderIds: ["o1"], disputeId: "dp_1" });

    const folded = foldLogState(orderEvents as any[]);
    expect(folded).not.toBeNull();
    // The append above names `window: "manual_pending"` - the queue paying what a person owes - so
    // the fold answers that window rather than the provider's `refund_pending` it used to answer
    // for every commitment. The row still says a refund is owed, on the arm `moneyOutcomeOf` maps
    // this state to.
    expect(folded!.fields.moneyState).toBe("manual_pending");
    expect(folded!.fields.committedMinor).toBe(10000);

    // And the same log without the append is the state this cut exists to stop: the money is in
    // dispute on the page while the shop holds it and a person owes the buyer the refund.
    const withoutTheCommit = foldLogState(orderEvents.filter((row: any) => row.kind !== "refund_committed") as any[]);
    expect(withoutTheCommit!.fields.moneyState).toBe("disputed");
    expect(withoutTheCommit!.fields.committedMinor ?? 0).toBe(0);
  });

  it("appends nothing when the reservation is refused", async () => {
    // A refusal is the row staying exactly as it was, and the log with it: an event on a write that
    // did not land would say the money moved when the transaction rolled it back.
    const { db, orderEvents } = makeDb({
      caseRow: decidedCase({
        refundStatus: "manual_settled",
        refundCloseReason: "chargeback_closed_without_payout",
      }),
      thenCase: { refundStatus: "manual_settled", refundCloseReason: null },
    });
    mockPrisma.db = db;

    await restoreCaseRefundClosedByChargeback(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(orderEvents).toHaveLength(0);
  });
});

describe("handing back a refund a chargeback closed", () => {
  const closedByChargeback = (over: Partial<CaseRow> = {}): CaseRow =>
    decidedCase({
      refundStatus: "manual_settled",
      refundCloseReason: "chargeback_closed_without_payout",
      refundReference: "not paid by hand: the bank returned this payment",
      ...over,
    });

  it("puts the case back in front of a person with the amount it decided, and pays nothing", async () => {
    const { db, order, caseAfter, caseEvents } = makeDb({ caseRow: closedByChargeback() });
    mockPrisma.db = db;

    const result = await restoreCaseRefundClosedByChargeback(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([{ orderId: "o1", caseId: "case-1", amountMinor: 10000 }]);
    // The case leaves manual_settled, which is the only reason the settle route can pay it.
    expect(caseAfter.refundStatus).toBe("manual_pending");
    // The two fields the close wrote to say why it owed nothing stop describing the row.
    expect(caseAfter.refundCloseReason).toBeNull();
    expect(String(caseAfter.refundReference)).toContain("owed again");
    // The order carries the decision's own amount, which is what the settle route checks against.
    expect(order.refundStatus).toBe("manual_pending");
    expect(order.refundOwedMinor).toBe(10000);
    expect(settlePays(order, decidedCase().decidedAt as Date)).toEqual({ kind: "owed", owedMinor: 10000 });
    // The close wrote an event saying it released the reservation, so the log says what undid it.
    expect(caseEvents).toHaveLength(1);
    expect(caseEvents[0]).toMatchObject({
      caseId: "case-1",
      kind: "reopened",
      actorType: "system",
      fromStatus: "manual_settled",
      toStatus: "manual_pending",
      amountMinor: 10000,
      reasonCode: "chargeback_won",
    });
  });

  it("re-prices the case decided last, not the row created last", async () => {
    // Two decided cases on one order whose creation order is the reverse of their decision
    // order. The reinstatement re-prices the decision that stands - the latest one - and the
    // rows arrive newest-created first, so a read that ordered by the row would put the
    // earlier decision back and reserve the wrong amount.
    const { db } = makeDb({ caseRow: closedByChargeback({ decisionAmountMinor: 4200 }) });
    db.order_cases.aggregateRaw.mockImplementation(async () => [
      { ...closedByChargeback({ decisionAmountMinor: 9900 }), _id: { $oid: "case-2" }, decidedAt: { $date: "2026-12-01T09:00:00.000Z" } },
      { ...closedByChargeback({ decisionAmountMinor: 4200 }), _id: { $oid: "case-1" }, decidedAt: { $date: "2026-12-15T09:00:00.000Z" } },
    ]);
    mockPrisma.db = db;

    const result = await restoreCaseRefundClosedByChargeback(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([{ orderId: "o1", caseId: "case-1", amountMinor: 4200 }]);
  });

  it("picks the order's decided case, not a newer row that was never decided", async () => {
    // The predicate asks for a decidedAt, and the row order matters: the newest row on this
    // order is open and undecided, the decided one is older. A predicate that took any row
    // would re-price the open case, which has no decision to re-price.
    const { db } = makeDb({ caseRow: closedByChargeback({ decisionAmountMinor: 4200 }) });
    db.order_cases.aggregateRaw.mockImplementation(async () => [
      // Newest row on the order, never decided, and not holding the refund: the predicate has to
      // pass over it. An "open" row here would be caught earlier by the one-holding-case guard,
      // so the row that can actually reach this read is one the guard lets through.
      { _id: { $oid: "case-open" }, orderId: "o1", status: "canceled", decidedAt: null, refundKey: null, refundStatus: null, decisionAmountMinor: 0 },
      { ...closedByChargeback({ decisionAmountMinor: 4200 }), _id: { $oid: "case-1" }, decidedAt: { $date: "2026-12-01T09:00:00.000Z" } },
    ]);
    mockPrisma.db = db;

    const result = await restoreCaseRefundClosedByChargeback(db, { orderIds: ["o1"], disputeId: "dp_1" });

    // The decided row's own figure, and no re-price of the open one.
    expect(result.repriced).toEqual([{ orderId: "o1", caseId: "case-1", amountMinor: 4200 }]);
  });

  it("leaves a settled case alone when nothing on it records a chargeback close", async () => {
    // A hand payout: the buyer has the money, so a won dispute is not what pays them again.
    const { db, order, caseAfter, caseEvents } = makeDb({
      caseRow: decidedCase({ refundStatus: "manual_settled" }),
    });
    mockPrisma.db = db;

    const result = await restoreCaseRefundClosedByChargeback(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([]);
    expect(result.skipped[0].why).toContain("nothing on it records a chargeback close");
    expect(caseAfter.refundStatus).toBe("manual_settled");
    expect(order.refundStatus ?? null).toBeNull();
    expect(caseEvents).toHaveLength(0);
  });

  it("refuses when a person settles the case by hand between the read and the claim", async () => {
    const { db, order, caseEvents } = makeDb({
      caseRow: closedByChargeback(),
      // The claim's compare-and-set sees a row whose close reason is gone: somebody settled it.
      claimRow: { refundCloseReason: null },
    });
    mockPrisma.db = db;

    const result = await restoreCaseRefundClosedByChargeback(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([]);
    expect(result.skipped[0].reason).toBe("case_moved_on");
    expect(order.refundStatus ?? null).toBeNull();
    expect(caseEvents).toHaveLength(0);
  });

  it("leaves the case exactly as it was when the order's cap refuses the reservation", async () => {
    // The close releases min(reserved, the amount) while the restore adds the whole decision, so a
    // reservation that was partly consumed at close reaches the writer's cap. The claim runs after
    // the increment for exactly this: the refusal has to roll the case move back with it. Claimed
    // before the increment, the move would commit beside the refusal and leave a case reading owed
    // again over an order that says there is nothing left - a row the refund queue lists and the
    // settle route refuses on its first move.
    const { db, order, caseAfter, caseEvents } = makeDb({
      caseRow: closedByChargeback(),
      order: { total: 250, refundedMinor: 25000, refundSettledMinor: 0 },
    });
    mockPrisma.db = db;

    const result = await restoreCaseRefundClosedByChargeback(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([]);
    expect(result.skipped[0].reason).toBe("nothing_left");
    // The case did not move, and the case log did not say it had.
    expect(caseAfter.refundStatus).toBe("manual_settled");
    expect(caseAfter.refundCloseReason).toBe("chargeback_closed_without_payout");
    expect(caseEvents).toHaveLength(0);
    // And the order is where it started rather than carrying the increment a committed write
    // would have left on it.
    expect(order.refundedMinor).toBe(25000);
    expect(order.refundStatus ?? null).toBeNull();
    expect(order.refundOwedMinor ?? null).toBeNull();
  });

  it("leaves the case alone while the order still records the loss", async () => {
    const { db } = makeDb({ caseRow: closedByChargeback(), order: { chargebackLostAt: new Date() } });
    mockPrisma.db = db;

    const result = await restoreCaseRefundClosedByChargeback(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([]);
    expect(result.skipped[0].why).toContain("still records the chargeback loss");
  });
});
