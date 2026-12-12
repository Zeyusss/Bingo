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

import { cancelRefusedByDecisionSentence } from "../../apps/order-service/src/utils/case-rules";
import { standingDecisionRefusal } from "../../apps/order-service/src/utils/order-cancel-decision";

const ORDER_ID = "6512a1b2c3d4e5f60718293a";

const client = (cases: any[], debits: any[]) => {
  const asked: any[] = [];
  return {
    asked,
    order_cases: { findMany: async (args: any) => { asked.push({ table: "order_cases", args }); return cases; } },
    ledger_entries: {
      findFirst: async (args: any) => {
        asked.push({ table: "ledger_entries", args });
        const keys: string[] = args.where.idempotencyKey.in;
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
  const c = client([decided()], []);
  expect(await standingDecisionRefusal(c, ORDER_ID)).toEqual({
    caseId: "case-1",
    message: cancelRefusedByDecisionSentence("no_refund"),
  });
  expect(c.asked[1].args.where).toMatchObject({
    idempotencyKey: { in: ["case-refund-case-1", "case-refund-case-1-settled"] },
    account: "platform",
    direction: "debit",
    entryType: { in: ["refund", "cod_settlement"] },
    amountMinor: { gt: 0 },
  });
  const reopened = client([decided({ reopenedAt: new Date("2026-12-11T09:00:00Z") })], []);
  await standingDecisionRefusal(reopened, ORDER_ID);
  expect(reopened.asked[1].args.where.idempotencyKey.in[0]).toBe(
    `case-refund-case-1-${new Date("2026-12-11T09:00:00Z").getTime()}`,
  );
});

it("stands down once that decision's own payout is recorded, at either key", async () => {
  expect(await standingDecisionRefusal(client([decided()], [payout("case-refund-case-1")]), ORDER_ID)).toBeNull();
  expect(
    await standingDecisionRefusal(client([decided()], [payout("case-refund-case-1-settled")]), ORDER_ID),
  ).toBeNull();
  expect(
    await standingDecisionRefusal(client([decided()], [payout("case-refund-case-2")]), ORDER_ID),
  ).not.toBeNull();
});

it("reads the case's stored refundKey when the decision recorded one", async () => {
  const c = client([decided({ refundKey: "case-refund-legacy-7" })], []);
  await standingDecisionRefusal(c, ORDER_ID);
  expect(c.asked[1].args.where.idempotencyKey.in).toEqual([
    "case-refund-legacy-7", "case-refund-legacy-7-settled",
  ]);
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
    [decided({ id: "case-4" }), decided({ id: "case-5", decisionOutcome: "replacement" })],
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
