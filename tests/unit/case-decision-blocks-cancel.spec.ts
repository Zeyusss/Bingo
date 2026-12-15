// A decided case that still stands against the money moving has to block a cancel.
//
// The guard used to read the order's open-case mark, and the decision itself is what clears
// that mark - so on a decided order it was always silent. The question is now recomputed from
// the case rows, and a case stops standing only when a payout of ours is proven against that
// decision's own key. Nothing about the case's status proves it: manual_settled is written for
// a real hand payout, for a bank loss with nothing paid, and for two already-paid closes, so
// the table below is about the ledger, not the words on the row.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import {
  cancelRefusedByDecisionSentence,
  cancelRefusedUnreadableCaseSentence,
} from "../../apps/order-service/src/utils/case-rules";
import { standingDecisionRefusal } from "../../apps/order-service/src/utils/order-cancel-decision";
import { caseRowsAggregateRaw, encodeCaseRow } from "./helpers/order-case-rows-double";

const ORDER_ID = "6512a1b2c3d4e5f60718293a";

const client = (cases: any[], debits: any[]) => {
  const asked: any[] = [];
  return {
    asked,
    // The decided-cases read goes through the both-types reader, and this double models its
    // pipeline rather than answering whatever it is asked: the rows hold their orderId as a
    // plain string, which is the mixed-column shape, and they are found only because the
    // reader asks in both types.
    order_cases: { aggregateRaw: caseRowsAggregateRaw(cases.map((row: any) => ({ ...row, orderId: ORDER_ID }))) },
    ledger_entries: {
      findFirst: async (args: any) => {
        asked.push({ table: "ledger_entries", args });
        const keys: string[] = (args.where.OR ?? []).map((clause: any) => clause.idempotencyKey);
        return debits.find((row) => keys.includes(row.idempotencyKey)) ?? null;
      },
    },
  } as any;
};

const decided = (over: Record<string, any> = {}) => ({
  id: "case-1", status: "decided", decisionOutcome: "no_refund", refundKey: null,
  reopenedAt: null, decidedAt: new Date("2026-12-10T12:00:00Z"), ...over,
});
const payout = (key: string) => ({
  idempotencyKey: key, account: "platform", direction: "debit", entryType: "refund", amountMinor: 25000,
});

it("refuses while no payout of ours is proven against the decision's key", async () => {
  const c = client([decided({ decisionOutcome: "full_refund" })], []);
  expect(await standingDecisionRefusal(c, ORDER_ID)).toEqual({
    caseId: "case-1",
    message: cancelRefusedByDecisionSentence("full_refund"),
  });
  expect(c.asked[0].args.where).toMatchObject({
    orderId: ORDER_ID,
    caseId: "case-1",
    account: "platform",
    direction: "debit",
    amountMinor: { gt: 0 },
    OR: [
      { idempotencyKey: "case-refund-case-1", entryType: "refund" },
      { idempotencyKey: "case-refund-case-1-settled", entryType: "cod_settlement" },
    ],
  });
  const reopened = client([decided({ decisionOutcome: "full_refund", reopenedAt: new Date("2026-12-11T09:00:00Z") })], []);
  await standingDecisionRefusal(reopened, ORDER_ID);
  expect(reopened.asked[0].args.where.OR[0].idempotencyKey).toBe(
    `case-refund-case-1-${new Date("2026-12-11T09:00:00Z").getTime()}`,
  );
});

it("refuses a row nothing can classify, though a payout is recorded against it", async () => {
  // The reader pair this defect needed. The drain asks caseStanding(row).owns and holds this row;
  // this route filtered on `decided`, which an unclassified status is not, so the row never
  // reached the loop and the cancel was allowed - one row, opposite conclusions, and the cancel's
  // side is the one that pays money out. The payout is recorded here on purpose: it is the arm
  // that would have allowed it.
  const unreadableStatus = client(
    [decided({ status: "archived", decisionOutcome: "full_refund" })],
    [payout("case-refund-case-1")],
  );
  // What a buyer actually reads. The read-failed sentence would be false twice over here - the
  // row was read, and retrying reads the same row for ever - and it would leave nobody told that
  // a person has to look at the case.
  expect(await standingDecisionRefusal(unreadableStatus, ORDER_ID)).toEqual({
    caseId: "case-1",
    message: cancelRefusedUnreadableCaseSentence(),
  });
  // The same shape one field over: a decided row whose outcome is not one of DECISION_OUTCOMES.
  const unreadableOutcome = client(
    [decided({ decisionOutcome: "some_future_outcome" })],
    [payout("case-refund-case-1")],
  );
  expect(await standingDecisionRefusal(unreadableOutcome, ORDER_ID)).not.toBeNull();
});

it("never lets a payout overrule an outcome that kept the money or owes goods", async () => {
  expect(
    await standingDecisionRefusal(client([decided()], [payout("case-refund-case-1")]), ORDER_ID),
  ).not.toBeNull();
  expect(
    await standingDecisionRefusal(client([decided({ decisionOutcome: "replacement" })], [payout("case-refund-case-1")]), ORDER_ID),
  ).not.toBeNull();
});

it("stands down for a decision that refunded, once its own payout is recorded at the right key", async () => {
  const refunded = decided({ decisionOutcome: "full_refund" });
  expect(await standingDecisionRefusal(client([refunded], [payout("case-refund-case-1")]), ORDER_ID)).toBeNull();
  expect(
    await standingDecisionRefusal(client([refunded], [payout("case-refund-case-1-settled")]), ORDER_ID),
  ).toBeNull();
  expect(
    await standingDecisionRefusal(client([refunded], [payout("case-refund-case-2")]), ORDER_ID),
  ).not.toBeNull();
  const c = client([refunded], [payout("case-refund-case-1")]);
  await standingDecisionRefusal(c, ORDER_ID);
  expect(c.asked[0].args.where).toMatchObject({
    orderId: ORDER_ID,
    caseId: "case-1",
    account: "platform",
    direction: "debit",
    amountMinor: { gt: 0 },
    OR: [
      { idempotencyKey: "case-refund-case-1", entryType: "refund" },
      { idempotencyKey: "case-refund-case-1-settled", entryType: "cod_settlement" },
    ],
  });
});

it("reads the case's stored refundKey when it is the key this generation derives", async () => {
  const c = client([decided({ decisionOutcome: "full_refund", refundKey: "case-refund-case-1" })], []);
  await standingDecisionRefusal(c, ORDER_ID);
  expect(c.asked[0].args.where.OR).toEqual([
    { idempotencyKey: "case-refund-case-1", entryType: "refund" },
    { idempotencyKey: "case-refund-case-1-settled", entryType: "cod_settlement" },
  ]);
});

it("does not let a stored key from an earlier round answer for this one", async () => {
  // Reopened at a known time, and the stored key still names the first round. Preferring it
  // would read the first round's payout as this decision's permission.
  const reopenedAt = new Date("2026-05-01T10:00:00Z");
  const generation = reopenedAt.getTime();
  const stale = client([decided({ decisionOutcome: "full_refund", refundKey: "case-refund-case-1", reopenedAt })], []);
  await standingDecisionRefusal(stale, ORDER_ID);
  expect(stale.asked[0].args.where.OR).toEqual([
    { idempotencyKey: `case-refund-case-1-${generation}`, entryType: "refund" },
    { idempotencyKey: `case-refund-case-1-${generation}-settled`, entryType: "cod_settlement" },
  ]);
  // And a payout recorded only under the stale key proves nothing about this round.
  const paidLastRound = client(
    [decided({ decisionOutcome: "full_refund", refundKey: "case-refund-case-1", reopenedAt })],
    [payout("case-refund-case-1")],
  );
  expect(await standingDecisionRefusal(paidLastRound, ORDER_ID)).not.toBeNull();
});

it("names the latest decision's outcome, and refuses the same way for every standing case", async () => {
  const replacement = client([decided({ id: "case-2", decisionOutcome: "replacement" })], []);
  expect((await standingDecisionRefusal(replacement, ORDER_ID))?.message).toBe(
    cancelRefusedByDecisionSentence("replacement"),
  );
  const refunding = client([decided({ id: "case-3", decisionOutcome: "full_refund" })], []);
  expect((await standingDecisionRefusal(refunding, ORDER_ID))?.message).toBe(
    cancelRefusedByDecisionSentence("full_refund"),
  );
  const both = client(
    [decided({ id: "case-4", decisionOutcome: "full_refund" }), decided({ id: "case-5", decisionOutcome: "replacement" })],
    [payout("case-refund-case-4")],
  );
  expect((await standingDecisionRefusal(both, ORDER_ID))?.caseId).toBe("case-5");
});

it("asks nothing when no case on the order was decided", async () => {
  const c = client([], []);
  expect(await standingDecisionRefusal(c, ORDER_ID)).toBeNull();
  expect(c.asked.filter((a: any) => a.table === "ledger_entries")).toHaveLength(0);
});

it("names the decision in the sentence the buyer reads", () => {
  expect(cancelRefusedByDecisionSentence("no_refund")).toBe(
    "The case on this order was decided against a refund, so the order cannot be cancelled. You can read the decision on your case.",
  );
  expect(cancelRefusedByDecisionSentence("replacement")).toBe(
    "The case on this order was decided in favour of a replacement, so the order cannot be cancelled. You can read the decision on your case.",
  );
  expect(cancelRefusedByDecisionSentence("full_refund")).toBe(
    "The case on this order has been decided, so the order cannot be cancelled. You can read the decision on your case.",
  );
  for (const outcome of ["no_refund", "replacement", null]) {
    expect(cancelRefusedByDecisionSentence(outcome)).not.toMatch(/packed|delivered|parcel/i);
  }
});

it("breaks a same-millisecond tie by the row, not by the order it was handed", async () => {
  // The tie is the one thing the decision order cannot answer, so the reader answers it: `_id`
  // descending, newest-created first. The client below hands the rows back OLDEST-created first,
  // past the double's own `$sort`, which is what makes this case about the comparator: with the
  // tie-break deleted the stable sort keeps this order and the case reds, and with the double's
  // sort in the way both answers would look the same.
  const same = new Date("2026-12-15T09:00:00Z");
  const rows = [
    decided({ id: "case-1", decisionOutcome: "full_refund", decidedAt: same }),
    decided({ id: "case-2", decisionOutcome: "replacement", decidedAt: same }),
  ].map((row) => encodeCaseRow({ ...row, orderId: ORDER_ID }));
  const c = client([], []);
  c.order_cases = { aggregateRaw: async () => rows };

  expect(await standingDecisionRefusal(c, ORDER_ID)).toEqual({
    caseId: "case-2",
    message: cancelRefusedByDecisionSentence("replacement"),
  });
});

it("names the case decided last, not the row created last", async () => {
  // Two decided cases on one order, and their creation order is the reverse of their decision
  // order: each help request opens its own row, and the second row can be decided before the
  // first. The row read is the one decided last - the decision that stands is the latest one -
  // and the rows arrive newest-created first, so a read that ordered by the row would name
  // `case-2` and its "replacement" sentence instead.
  const c = client(
    [
      decided({ id: "case-2", decisionOutcome: "replacement", decidedAt: new Date("2026-12-01T09:00:00Z") }),
      decided({ id: "case-1", decisionOutcome: "full_refund", decidedAt: new Date("2026-12-15T09:00:00Z") }),
    ],
    [],
  );

  expect(await standingDecisionRefusal(c, ORDER_ID)).toEqual({
    caseId: "case-1",
    message: cancelRefusedByDecisionSentence("full_refund"),
  });
});

it("does not refuse a cancel for a case that is merely open", async () => {
  // The other direction of the same predicate: an open case has no standing decision, so the
  // cancel proceeds. A predicate that counted every row as decided would refuse every cancel
  // on an order with any case at all.
  const c = client([decided({ status: "open", decisionOutcome: null, decidedAt: null })], []);

  expect(await standingDecisionRefusal(c, ORDER_ID)).toBeNull();
});

