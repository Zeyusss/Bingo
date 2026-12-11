// Every answer refundViewOf can give, written down rather than read off its branches.
//
// refundViewOf is a chain of conditionals - the refusal, the cash guard, the settled figure
// outranking a not-back status, then the status branches with the sweep-stopped override
// inside them - and each branch returns a label and a line. Nothing enumerated the set, so a
// branch could return a sentence no case forbids, which is the same hole the money block had.
//
// One row per arm, each asserting the whole view: the kind, the exact label, the exact line,
// and the caveat or amount where the kind carries one. A table of kinds alone would not be a
// closure - two kinds have two entry arms each (silent: the cash guard and the fall-through;
// settled: the figure over a not-back status, and the figure with no status at all), and the
// three sweep-stopped answers are `status` views distinguished by a token the union cannot
// see. So the rows are arms, and the count checks below are what keep them complete.
//
// Two counts close it: a kind added to the union without a row fails, and a sweep stop added
// without a row fails.
import fs from "fs";
import path from "path";
import {
  partialRefundLabel,
  refundViewOf,
  type RefundView,
} from "../../apps/user-ui/src/shared/refund-status";
import {
  HELD_FOR_YOUR_CASE_LABEL,
  UNVERIFIED_CASE_HOLD,
  UNVERIFIED_DISPUTE_STAMP,
  WITH_OUR_TEAM_LABEL,
  noRefundSentence,
  refundLabelFor,
  refundLineFor,
} from "@packages/utils/refund-copy";
import { REFUND_SWEEP_STOPS, type RefundSweepStop } from "@packages/utils/refund-sweep";

/** A card order the reader can describe, before any one fact is added to it. */
const base = (over: Record<string, any> = {}) => ({
  status: "Cancelled",
  paymentMethod: "Credit Card",
  total: 500,
  refundStatus: null,
  refundSettledMinor: 0,
  ...over,
});

type Row = { name: string; order: Record<string, any>; expected: RefundView };

const ROWS: Row[] = [
  {
    name: "silent: a cash order, whose money went through nobody",
    order: base({ paymentMethod: "Cash on Delivery" }),
    expected: { kind: "silent" },
  },
  {
    name: "refused: a case decided that no refund is due",
    order: base({ refundStatus: "pending", caseDecision: { outcome: "no_refund" } }),
    expected: {
      kind: "refused",
      label: "No refund",
      line: noRefundSentence(),
      caveat: null,
    },
  },
  {
    name: "silent: a card order with nothing on it to describe",
    // The other silent arm: the cash guard returns silence for a row that has money facts,
    // and this one is a row with none. Two arms, one kind, and a table of kinds alone would
    // have pinned one of them.
    order: base(),
    expected: { kind: "silent" },
  },
  {
    name: "settled: the settled figure reaches the total over a not-back status",
    order: base({ refundStatus: "pending", refundSettledMinor: 50000 }),
    expected: {
      kind: "settled",
      label: refundLabelFor("refunded"),
      line: refundLineFor("refunded", "card"),
    },
  },
  {
    name: "settled: the figure reaches the total with no status anywhere",
    // The other settled arm: no status to be overridden, the figure alone at the total -
    // the shape the CASE_MOVED recovery and the admin clear leave behind.
    order: base({ refundSettledMinor: 50000 }),
    expected: {
      kind: "settled",
      label: refundLabelFor("refunded"),
      line: refundLineFor("refunded", "card"),
    },
  },
  {
    name: "status: the row's own refund status, when nothing outranks it",
    order: base({ refundStatus: "pending" }),
    expected: {
      kind: "status",
      status: "pending",
      label: refundLabelFor("pending"),
      line: refundLineFor("pending", "card"),
      caveat: null,
    },
  },
  {
    name: "partial: part of the money is back and the row carries no status",
    order: base({ refundSettledMinor: 15000 }),
    expected: {
      kind: "partial",
      label: partialRefundLabel,
      amount: 150,
      caveat: null,
    },
  },
  {
    name: "partial: a status that says money came back, with a figure short of the total",
    // Group 1: `refunded` asserts money came back, so the amount is part of its claim. The
    // row used to print "Refund issued" and a sentence about the money being issued, over a
    // figure that was on the payload and never consulted.
    order: base({ refundStatus: "refunded", refundSettledMinor: 15000 }),
    expected: {
      kind: "partial",
      label: partialRefundLabel,
      amount: 150,
      caveat: null,
    },
  },
  {
    name: "partial: the fold's partly_refunded, with the figure the record carries",
    order: base({ state: { moneyState: "partly_refunded" }, refundSettledMinor: 15000 }),
    expected: {
      kind: "partial",
      label: partialRefundLabel,
      amount: 150,
      caveat: null,
    },
  },
  {
    name: "failed: the automatic refund failed and the row carries no status",
    order: base({ refundFailed: true }),
    expected: {
      kind: "failed",
      label: refundLabelFor("failed"),
      line: refundLineFor("failed"),
    },
  },
  {
    name: "status, held: an unverified refund the buyer's own case holds",
    order: base({ refundStatus: "unverified", refundSweepStopped: "caseHold" }),
    expected: {
      kind: "status",
      status: "unverified",
      label: HELD_FOR_YOUR_CASE_LABEL,
      line: UNVERIFIED_CASE_HOLD,
      caveat: null,
    },
  },
  {
    name: "status, stamped: an unverified refund nobody has answered on",
    order: base({ refundStatus: "unverified", refundSweepStopped: "disputeStamp" }),
    expected: {
      kind: "status",
      status: "unverified",
      label: WITH_OUR_TEAM_LABEL,
      line: UNVERIFIED_DISPUTE_STAMP,
      caveat: null,
    },
  },
  {
    name: "status, lost: the bank answered the chargeback",
    order: base({ refundStatus: "unverified", refundSweepStopped: "chargebackLoss" }),
    expected: {
      kind: "status",
      status: "disputed",
      label: refundLabelFor("disputed"),
      line: refundLineFor("disputed"),
      caveat: null,
    },
  },
];

/** The stops the sweep-stopped rows cover, read off their own fixtures. */
const stopOf = (row: Row): RefundSweepStop | null =>
  (row.order.refundSweepStopped as RefundSweepStop | undefined) ?? null;

it.each(ROWS)("$name", (row) => {
  expect(refundViewOf(row.order)).toEqual(row.expected);
});

it("has a row for every kind in the union, and no row for anything else", () => {
  // Scanned from the source rather than listed twice: a kind added to RefundView without a
  // row here is a sentence nothing asserts.
  const source = fs.readFileSync(
    path.resolve(__dirname, "../../apps/user-ui/src/shared/refund-status.ts"),
    "utf8",
  );
  // To the blank line after the union: its members carry semicolons of their own, so the
  // first one is not the end of the declaration.
  const start = source.indexOf("export type RefundView =");
  const union = source.slice(start, source.indexOf("\n\n", start));
  const kinds = [...union.matchAll(/kind:\s+"([a-z]+)"/g)].map((match) => match[1]);

  expect([...new Set(kinds)].sort()).toEqual([...new Set(ROWS.map((row) => row.expected.kind))].sort());
});

it("has a row for every stop the sweep can name", () => {
  const covered = ROWS.map(stopOf).filter((stop): stop is RefundSweepStop => stop !== null);

  expect([...covered].sort()).toEqual([...REFUND_SWEEP_STOPS].sort());
});
