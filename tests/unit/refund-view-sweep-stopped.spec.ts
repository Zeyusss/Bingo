// What the buyer reads about a refund the sweep has stopped asking about.
//
// The unverified sentence makes two promises: we will try again, and this page will show
// the answer. The first is kept only while the refund sweep still asks the row, and three
// guards take a row out of the sweep: a dispute stamp, a case hold, a chargeback loss. On
// those rows the sentence is false, and every other sentence in the vocabulary is false too
// - "pending" promises we are still watching, "manual" promises a hand payout that on an
// unread provider is the double pay the state exists to prevent, "disputed" claims the bank
// took money nobody could confirm.
//
// So the state picks the sentence: a loss row reads the disputed sentence, which is the
// truth (the provider answered), and the other two read the sentence for "we could not
// check, and a person has it now".
import { refundViewOf, refundWordsFor } from "../../apps/user-ui/src/shared/refund-status";
import {
  HELD_FOR_YOUR_CASE_LABEL,
  UNVERIFIED_CASE_HOLD,
  UNVERIFIED_DISPUTE_STAMP,
  WITH_OUR_TEAM_LABEL,
  refundLabelFor,
  refundLineFor, CHARGEBACK_LOST_LINE,
} from "@packages/utils/refund-copy";

const order = (over: Record<string, any> = {}) => ({
  status: "Cancelled",
  paymentMethod: "Credit Card",
  refundStatus: "unverified",
  total: 500,
  refundSettledMinor: 0,
  ...over,
});

const lineOf = (row: Record<string, any>): string | null => {
  const view = refundViewOf(row as any);
  return "line" in view ? view.line : null;
};

it("keeps the retry sentence while the sweep is still asking", () => {
  // The control. Without this the cases below would pass on a resolver that never printed
  // the unverified sentence at all.
  expect(refundViewOf(order() as any)).toEqual({
    kind: "status",
    status: "unverified",
    label: refundLabelFor("unverified"),
    line: refundLineFor("unverified"),
    caveat: null,
  });
});

it("stops promising a retry once a dispute stamp has taken the row out of the sweep", () => {
  const row = order({ refundSweepStopped: "disputeStamp" });

  expect(lineOf(row)).toBe(UNVERIFIED_DISPUTE_STAMP);
  expect(lineOf(row)).not.toContain("We will try again");
  expect(refundWordsFor(row as any)).toBe(WITH_OUR_TEAM_LABEL);
});

it("names the buyer's own case on a row a case is holding, and not the provider", () => {
  // The cause is the buyer's case, which they already know about. Telling them we could not
  // reach their payment provider would name a cause their case did not have.
  const row = order({ refundSweepStopped: "caseHold" });

  expect(lineOf(row)).toBe(UNVERIFIED_CASE_HOLD);
  expect(lineOf(row)).not.toMatch(/payment provider/i);
  expect(refundWordsFor(row as any)).toBe(HELD_FOR_YOUR_CASE_LABEL);
});

it("gives the two causes different words", () => {
  // A single sentence serving both tokens would name one of them falsely. This is the pin
  // that stops the two arms being collapsed back into one.
  expect(UNVERIFIED_CASE_HOLD).not.toBe(UNVERIFIED_DISPUTE_STAMP);
  expect(HELD_FOR_YOUR_CASE_LABEL).not.toBe(WITH_OUR_TEAM_LABEL);
});

it("reads the bank's answer on a lost chargeback instead of a check we never make", () => {
  // The provider has answered here: the bank took the money back. "We could not reach your
  // payment provider" would be false in the worst direction, so the loss row reads the
  // completed chargeback sentence. It is its own string now, not the disputed one: that line
  // is present tense for a dispute still in flight, and printing it here would say the bank
  // is still taking money it has already taken.
  const row = order({ refundSweepStopped: "chargebackLoss" });
  const view = refundViewOf(row as any);

  expect(view).toEqual({
    kind: "status",
    status: "disputed",
    label: refundLabelFor("disputed"),
    line: CHARGEBACK_LOST_LINE,
    caveat: null,
  });
  expect(refundWordsFor(row as any)).toBe(refundLabelFor("disputed"));
});

it("labels a stopped pending row for the list, not just an unverified one", () => {
  // The sweep's where asks about both statuses under the same three guards, so a pending
  // row stopped by a case is a row nobody asks about any more, and its label cannot go on
  // promising a check.
  const row = order({ refundStatus: "pending", refundSweepStopped: "caseHold" });

  expect(lineOf(row)).toBe(UNVERIFIED_CASE_HOLD);
  expect(refundWordsFor(row as any)).toBe(HELD_FOR_YOUR_CASE_LABEL);
});

it("ignores a stop this build does not know", () => {
  // The field crosses a deploy boundary: an older page and a newer service can disagree.
  // An unknown token is not a reason to print nothing about the buyer's money.
  expect(lineOf(order({ refundSweepStopped: "something_new" }))).toBe(refundLineFor("unverified"));
});
