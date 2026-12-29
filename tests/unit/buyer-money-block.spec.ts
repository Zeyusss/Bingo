// The buyer's money block, driven from its one window.
//
// Every case here is a shape that printed two answers about one payment before the block had a
// single builder: the label over a figure chosen in one place, the sentence beside it in another.
// The assertions are about the pair, because that is what a buyer reads.
//
// The block is deliberately driven with literal `RefundView` values rather than through
// `refundViewOf`: the union is the input the page hands it, and a case that went through the
// resolver would pass for a reason this module does not own. `refund-view-kind-table.spec.ts`
// already pins every arm the resolver can answer with.
import fs from "fs";
import path from "path";
import {
  BUYER_MONEY_LABEL,
  buyerMoneyBlockOf,
  refundStatusInForce,
  type BuyerMoneyLine,
  type BuyerMoneyRow,
} from "@packages/utils/buyer-money-block";
import {
  HAND_REFUND_OWED_SENTENCE,
  PART_REFUND_HAND_STATE_SENTENCE,
  PART_REFUND_STATE_SENTENCE,
  UNVERIFIED_DISPUTE_STAMP,
} from "@packages/utils/refund-copy";
import { REFUND_UNVERIFIED_SENTENCE } from "@packages/utils/refund-copy";
import { MISSING_AMOUNT } from "@packages/utils/currency";
import type { RefundView } from "@packages/utils/refund-status";

/** A paid card order worth 500.00 EGP, before any one refund fact is added to it. */
const row = (over: Partial<BuyerMoneyRow> = {}): BuyerMoneyRow => ({
  total: 500,
  paymentMethod: "Credit Card",
  refundStatus: null,
  refundedMinor: null,
  refundSettledMinor: 0,
  moneyState: "paid",
  paid: true,
  ...over,
});

const SILENT: RefundView = { kind: "silent" };

/**
 * The cost line, narrowed by its kind rather than cast.
 *
 * `BuyerMoneyLine` is a union and one arm has no `value`, so reading `.value` off `lines[0]` does not
 * compile - and a cast would make the compiler agree while telling the reader nothing. The kind is
 * the discriminant the union already has, so the case narrows with it.
 */
const costLineOf = (block: { lines: BuyerMoneyLine[] }) => {
  const line = block.lines.find((entry) => entry.kind === "cost");
  if (line?.kind !== "cost") throw new Error("the block has no cost line");
  return line;
};

it("names the method on a settled, refunded order that has nothing else to say", () => {
  // C5. This is the row the block was built for: the whole payment came back, so the refund
  // sentence is the only sentence and the method line was the one thing missing.
  const block = buyerMoneyBlockOf(
    row({ refundStatus: "refunded", refundSettledMinor: 50000 }),
    {
      kind: "settled",
      label: "Refunded",
      line: "The refund has been issued to your payment method.",
    },
  );

  expect(block.lines[0]).toEqual({
    kind: "cost",
    label: "Total Paid:",
    value: "500.00 EGP",
    method: "Credit Card",
  });
  expect(block.lines[1]).toEqual({ kind: "returned", label: "Refunded", value: "500.00 EGP" });
  expect(block.sentence).toBe("The refund has been issued to your payment method.");
});

it("puts the settled figure under Refunded and the rest of the commitment under Refund owed", () => {
  // C1. The old block could print the settled figure under a label saying it was owed; here the
  // two figures come out of two cases, so a label cannot wear the other's number.
  const block = buyerMoneyBlockOf(
    row({ refundStatus: "manual_pending", refundedMinor: 8000, refundSettledMinor: 3000 }),
    { kind: "partial", label: "Partially refunded", amount: 30, stateLine: PART_REFUND_HAND_STATE_SENTENCE, line: null, note: null, caveat: null },
  );

  expect(block.lines).toEqual([
    { kind: "cost", label: "Total Paid:", value: "500.00 EGP", method: "Credit Card" },
    { kind: "returned", label: BUYER_MONEY_LABEL.returned, value: "30.00 EGP" },
    { kind: "owed", label: BUYER_MONEY_LABEL.owed, value: "50.00 EGP" },
  ]);
  // The two figures are different numbers, and that is the point of the pair.
  const returned = block.lines.find((line) => line.kind === "returned");
  const owed = block.lines.find((line) => line.kind === "owed");
  expect(returned && owed && returned.kind === "returned" && owed.kind === "owed" && returned.value !== owed.value).toBe(true);
  expect(block.sentence).toBe(PART_REFUND_HAND_STATE_SENTENCE);
});

it("prints the recorded figure on an unverified row and not the remainder it cannot confirm", () => {
  // C2, as the reviewer corrected it: "unverified" says the REMAINDER cannot be confirmed - it does
  // not say the 30.00 EGP that settled never moved. So the recorded figure prints and the derived
  // remainder does not; suppressing both would tell the buyer less than the row knows.
  const block = buyerMoneyBlockOf(
    row({ refundStatus: "unverified", refundedMinor: 8000, refundSettledMinor: 3000, moneyState: "refund_unverified" }),
    {
      kind: "status",
      status: "unverified",
      label: "With our team",
      line: UNVERIFIED_DISPUTE_STAMP,
      caveat: null,
    },
  );

  // No owed line: `unverified` is not a hand arm, so nothing here may say a person owes it. No
  // remainder either: that is the quantity the provider could not answer about. What prints is the
  // one figure the row records.
  expect(block.lines.map((line) => line.kind)).toEqual(["cost", "returned"]);
  expect(block.lines.find((line) => line.kind === "returned")).toEqual({
    kind: "returned",
    label: BUYER_MONEY_LABEL.returned,
    value: "30.00 EGP",
  });
  expect(block.lines.some((line) => line.kind === "remaining")).toBe(false);
  expect(block.sentence).toBe(UNVERIFIED_DISPUTE_STAMP);
  expect(block.sentence).not.toBe(REFUND_UNVERIFIED_SENTENCE);
});

it("prints one number once, under the one label that names it", () => {
  // C3. The old block printed the order's total under "Remaining" and "Not confirmed back" four
  // lines apart, so one number read as three different quantities.
  const block = buyerMoneyBlockOf(
    row({ refundStatus: "manual", refundedMinor: 8000, refundSettledMinor: 5000 }),
    { kind: "partial", label: "Partially refunded", amount: 50, stateLine: PART_REFUND_STATE_SENTENCE, line: null, note: null, caveat: null },
  );

  const values = block.lines.flatMap((line) => (line.kind === "cost" ? [line.value] : line.kind === "cash" ? [] : [line.value]));
  // The cost is the only line that may print the order's total, and no figure is printed twice
  // under two labels: 500 is the price, 50 came back, 30 is owed.
  expect(values).toEqual(["500.00 EGP", "50.00 EGP", "30.00 EGP"]);
  expect(new Set(values).size).toBe(values.length);
});

it("never puts a sentence where a figure belongs", () => {
  // C4. The amountless arm used to print the sentence in the figure's row, so a block with no
  // number looked like a block with a missing number.
  const block = buyerMoneyBlockOf(row({ refundStatus: "pending" }), {
    kind: "status",
    status: "pending",
    label: "Refund pending",
    line: "We have not been able to confirm this refund yet.",
    caveat: null,
  });

  expect(block.lines).toEqual([
    { kind: "cost", label: "Total Paid:", value: "500.00 EGP", method: "Credit Card" },
  ]);
  for (const line of block.lines) {
    if (line.kind === "cash") continue;
    expect(line.value).not.toBe("");
    expect(line.value).not.toContain("We have not been able");
  }
  expect(block.sentence).toBe("We have not been able to confirm this refund yet.");
});

it("writes the dash the currency module defines, so the two cannot drift", () => {
  // The block owns the dash rather than importing it, because the order-page specs mock the currency
  // module with a partial factory and an imported name is undefined under those mocks. This is the
  // case that keeps the copy honest.
  const block = buyerMoneyBlockOf(row({ total: null }), { kind: "silent" });
  expect(costLineOf(block).value).toBe(MISSING_AMOUNT);
});

it("shows the dash for a total that is absent, and the words only for one that cannot be priced", () => {
  // Three facts, three answers, and the branch that changed is the one the case above does not reach:
  // a total that was never set is missing, not unreadable. `currency.ts` says why the dash exists -
  // "A price that is missing or unreadable shows a dash" - and a sentence here would tell a buyer we
  // failed to read a figure the row simply does not carry.
  // `null` and `undefined` are what the row's own type allows (`total?: number | null`); `""` is not
  // reachable through it, and pinning a state the type forbids would be a case for a lie. The block
  // still answers the dash for it, because a row written outside the service can carry it.
  for (const absent of [null, undefined] as const) {
    const block = buyerMoneyBlockOf(row({ total: absent }), { kind: "silent" });
    expect(block.lines[0]).toEqual({
      kind: "cost",
      label: "Total Paid:",
      value: "\u2014",
      method: "Credit Card",
    });
  }

  const unreadable = buyerMoneyBlockOf(row({ total: 1e308 }), { kind: "silent" });
  expect(costLineOf(unreadable).value).toBe("We could not read this figure.");

  const large = buyerMoneyBlockOf(row({ total: 1_000_000 }), { kind: "silent" });
  expect(costLineOf(large).value).toBe("1,000,000.00 EGP");
});

it("says the total could not be read rather than printing 309 digits", () => {
  // The figure a buyer was shown: an order whose total is 1e308 is a readable double that cannot be
  // priced, and the formatter printed every digit of it. The guard is on the figure being formattable,
  // not on the total being large, so the second half of this case is a legitimate large total that
  // must still print.
  const unpriced = buyerMoneyBlockOf(row({ total: 1e308 }), { kind: "silent" });
  expect(unpriced.lines[0]).toEqual({
    kind: "cost",
    label: "Total Paid:",
    value: "We could not read this figure.",
    method: "Credit Card",
  });
  expect(JSON.stringify(unpriced.lines)).not.toContain("0000000000000");

  const large = buyerMoneyBlockOf(row({ total: 1_000_000 }), { kind: "silent" });
  expect(large.lines[0]).toEqual({
    kind: "cost",
    label: "Total Paid:",
    value: "1,000,000.00 EGP",
    method: "Credit Card",
  });
});

it("says amount not priced rather than printing a zero for an unpriced commitment", () => {
  // The row the rule is for: a hand payout the fold still reads `refund_pending`, with no
  // commitment anywhere. "Refund owed 0.00 EGP" says the money is settled; it is not.
  const block = buyerMoneyBlockOf(
    row({ refundStatus: "manual_pending", refundedMinor: null, moneyState: "refund_pending" }),
    {
      kind: "status",
      status: "manual_pending",
      label: "Refund pending",
      line: HAND_REFUND_OWED_SENTENCE,
      caveat: null,
    },
  );

  const owed = block.lines.find((line) => line.kind === "owed");
  expect(owed).toEqual({ kind: "owed", label: BUYER_MONEY_LABEL.owed, value: "amount not priced" });
  const values = block.lines.flatMap((line) => (line.kind === "cash" ? [] : [line.value]));
  expect(values).not.toContain("0.00 EGP");
  expect(values).not.toContain("0 EGP");
});

it("prints no owed line for an unpriced commitment the fold does not call pending", () => {
  // The same null commitment on a state the fold does not call pending. The sentence says the
  // money is owed; a line inventing a figure for it is the defect the rule above prevents.
  const block = buyerMoneyBlockOf(
    row({ refundStatus: "manual", refundedMinor: null, moneyState: "refund_manual" }),
    {
      kind: "status",
      status: "manual",
      label: "Refund queued",
      line: HAND_REFUND_OWED_SENTENCE,
      caveat: null,
    },
  );

  expect(block.lines.map((line) => line.kind)).toEqual(["cost"]);
  expect(block.sentence).toBe(HAND_REFUND_OWED_SENTENCE);
});

it("does not claim money is owed when the commitment is already settled, and still shows what moved", () => {
  const block = buyerMoneyBlockOf(
    row({ refundStatus: "manual_pending", refundedMinor: 3000, refundSettledMinor: 3000 }),
    {
      kind: "status",
      status: "manual_pending",
      label: "Refund pending",
      line: HAND_REFUND_OWED_SENTENCE,
      caveat: null,
    },
  );

  // The commitment is paid, so no owed line; the 30.00 that moved is still the row's own figure
  // and prints as returned. Nothing is derived from it.
  expect(block.lines.map((line) => line.kind)).toEqual(["cost", "returned"]);
  expect(block.lines.some((line) => line.kind === "owed")).toBe(false);
});

it("prints the debt under the owed word, not the order's remainder", () => {
  // THE TRAP, and the correction that followed it. `partly_refunded` is two situations that need
  // opposite words: the buyer kept the rest of the goods (nothing owed) and a decision capped a
  // refund that has only partly settled (the rest owed). A narrowing keyed on "a person is paying
  // it" loses the buyer's answer to "how much is coming back" on exactly this row - so the line
  // prints, the word names the debt, and the figure IS the debt: 400.00 committed less 150.00
  // settled. The order's remainder (350.00) includes the 100.00 of goods the buyer kept, and that
  // 100.00 is the one figure in this block a buyer would hold the shop to.
  const block = buyerMoneyBlockOf(
    row({ refundStatus: "pending", refundedMinor: 40000, refundSettledMinor: 15000 }),
    {
      kind: "status",
      status: "pending",
      label: "Refund pending",
      line: "We have not been able to confirm this refund yet.",
      caveat: null,
    },
  );

  expect(block.lines).toEqual([
    { kind: "cost", label: "Total Paid:", value: "500.00 EGP", method: "Credit Card" },
    { kind: "returned", label: BUYER_MONEY_LABEL.returned, value: "150.00 EGP" },
    { kind: "remaining", label: BUYER_MONEY_LABEL.notYetBack, value: "250.00 EGP" },
  ]);
});

it("says where the money is, with the order's remainder, under a case that has not decided", () => {
  // The same debt under a case with no decision yet: the word promises nothing, so the figure is
  // the order's remainder - the buyer's answer to "how much is not back" while the case is open.
  const block = buyerMoneyBlockOf(
    row({
      refundStatus: "pending",
      refundedMinor: 40000,
      refundSettledMinor: 15000,
      caseState: "awaiting_seller",
    }),
    {
      kind: "status",
      status: "pending",
      label: "Refund pending",
      line: "We have not been able to confirm this refund yet.",
      caveat: null,
    },
  );

  expect(block.lines.find((line) => line.kind === "remaining")).toEqual({
    kind: "remaining",
    label: BUYER_MONEY_LABEL.remainingWithShop,
    value: "350.00 EGP",
  });
});

it("reads a decided case as the owed word, because the page says decided and closed in one sentence", () => {
  const block = buyerMoneyBlockOf(
    row({
      refundStatus: "pending",
      refundedMinor: 40000,
      refundSettledMinor: 15000,
      caseState: "decided",
    }),
    {
      kind: "status",
      status: "pending",
      label: "Refund pending",
      line: "A decision has been made.",
      caveat: null,
    },
  );

  expect(block.lines.find((line) => line.kind === "remaining")).toEqual({
    kind: "remaining",
    label: BUYER_MONEY_LABEL.notYetBack,
    value: "250.00 EGP",
  });
});

it("answers the case's state when the order's column holds nothing at all", () => {
  // The third clause of the rule, and the branch that was dead: `stateOf` answers "" for an absent
  // column, so a nullish chain stopped there and this function answered "" while its docblock said
  // the case's state. Nothing printed wrong - the block reads the value through `isHandPayoutStatus`,
  // where the first clause catches every hand state - which is exactly why the case has to assert the
  // value itself rather than a sentence built from it.
  expect(refundStatusInForce(null, "pending")).toBe("pending");
  expect(refundStatusInForce("", "pending")).toBe("pending");
  // And the clauses above it, so a fix for the dead one cannot quietly reorder the rule: a hand state
  // on the case wins, and the column wins over a case that is not a hand state.
  expect(refundStatusInForce("refunded", "manual_pending")).toBe("manual_pending");
  expect(refundStatusInForce("refunded", "pending")).toBe("refunded");
  expect(refundStatusInForce(null, null)).toBeNull();
});

it("reads the case's refund state when the order's own column is empty", () => {
  // The fourth input, and the reason it exists: on a card order the refund state can live on the
  // case while the order's own column is blank, and the block was asking a question the other
  // three fields could not answer. Without it this row took the non-hand arm and printed the debt
  // under "Not yet back" - a figure the case had already priced, under a word that does not name it.
  const block = buyerMoneyBlockOf(
    row({
      refundStatus: null,
      caseRefundStatus: "manual_pending",
      refundedMinor: 40000,
      refundSettledMinor: 15000,
    }),
    {
      kind: "status",
      status: "manual_pending",
      label: "Refund by hand",
      line: "150.00 EGP of the 500.00 EGP order total has been refunded.",
      caveat: null,
    },
  );

  expect(block.lines.find((line) => line.kind === "owed")).toEqual({
    kind: "owed",
    label: BUYER_MONEY_LABEL.owed,
    value: "250.00 EGP",
  });
});

it("prints no owed line from a case status that is not a hand-payout arm", () => {
  // The zero-figure half of the same rule: the field is read for the state in force, not for a
  // figure. A case still pending feeds nothing, so nothing is printed from it.
  const block = buyerMoneyBlockOf(
    row({
      refundStatus: null,
      caseRefundStatus: "pending",
      refundedMinor: 40000,
      refundSettledMinor: 15000,
    }),
    {
      kind: "status",
      status: "pending",
      label: "Refund pending",
      line: "We have not been able to confirm this refund yet.",
      caveat: null,
    },
  );

  expect(block.lines.find((line) => line.kind === "owed")).toBeUndefined();
});

it("lets the order's own column win over a case state that is not a hand payout", () => {
  // The precedence rule has three steps: a hand-payout state on the case wins, otherwise the order's
  // column, otherwise the case's. This is the middle step - the case names a state but not a hand
  // payout, so the order's own record is the one in force.
  const block = buyerMoneyBlockOf(
    row({
      refundStatus: "pending",
      caseRefundStatus: "decided",
      refundedMinor: 40000,
      refundSettledMinor: 15000,
    }),
    {
      kind: "status",
      status: "pending",
      label: "Refund pending",
      line: "We have not been able to confirm this refund yet.",
      caveat: null,
    },
  );

  expect(block.lines.find((line) => line.kind === "owed")).toBeUndefined();
  expect(block.lines.find((line) => line.kind === "remaining")).toEqual({
    kind: "remaining",
    label: BUYER_MONEY_LABEL.notYetBack,
    value: "250.00 EGP",
  });
});

it("suppresses the recorded figure when the order says refunded and the case says a person owes it", () => {
  // The disagreement the precedence rule exists for, at the marker: the order's column was closed
  // out as refunded when the case took the money over, and the case says it has not been sent. The
  // recorded figure is a settlement of the order, not of the buyer's money - printing "Refunded
  // 500.00 EGP" beside a sentence saying a person will send it is the contradiction this block stops.
  const block = buyerMoneyBlockOf(
    row({
      // The page's own shape: `refundStatus` is the state in force (`refundStatusInForce` answered
      // it), and the order's column is beside it. A case that fed the order's column here instead
      // would pass while the page's call went on printing the figure - which is exactly what it did.
      refundStatus: "manual_pending",
      orderRefundStatus: "refunded",
      caseRefundStatus: "manual_pending",
      refundedMinor: 50000,
      refundSettledMinor: 50000,
    }),
    {
      kind: "status",
      status: "manual_pending",
      label: "Refund by hand",
      line: "Our team will send this refund to you.",
      caveat: null,
    },
  );

  expect(block.lines.find((line) => line.kind === "returned")).toBeUndefined();
  expect(block.lines.find((line) => line.kind === "owed")).toBeUndefined();
  expect(block.lines.map((line) => line.kind)).toEqual(["cost"]);
  expect(block.sentence).toBe("Our team will send this refund to you.");
});

it("suppresses the figure and prints the debt when the disagreement is only part settled", () => {
  // The same disagreement with 300 of 500 settled: the recorded figure is still the order's, so it is
  // still suppressed, and the debt the case records is what the buyer reads.
  const block = buyerMoneyBlockOf(
    row({
      refundStatus: "manual_pending",
      orderRefundStatus: "refunded",
      caseRefundStatus: "manual_pending",
      refundedMinor: 50000,
      refundSettledMinor: 30000,
    }),
    {
      kind: "partial",
      amount: 300,
      label: "Refund partly issued",
      line: "300.00 EGP of the 500.00 EGP order total has been refunded.",
      stateLine: "300.00 EGP of the 500.00 EGP order total has been refunded.",
      caveat: null,
    } as RefundView,
  );

  expect(block.lines.find((line) => line.kind === "returned")).toBeUndefined();
  expect(block.lines.find((line) => line.kind === "owed")).toEqual({
    kind: "owed",
    label: BUYER_MONEY_LABEL.owed,
    value: "200.00 EGP",
  });
});

it("reaches the hand arm from a null column, and prices the debt the case records", () => {
  // The row the fallback alone could not reach with a sentence to match: the order's column carries
  // nothing, the case carries the hand payout, and 150 of 500 has settled.
  const block = buyerMoneyBlockOf(
    row({
      refundStatus: null,
      caseRefundStatus: "manual_pending",
      refundedMinor: 50000,
      refundSettledMinor: 15000,
    }),
    {
      kind: "status",
      status: "manual_pending",
      label: "Refund by hand",
      line: "Our team will send this refund to you.",
      caveat: null,
    },
  );

  expect(block.lines.find((line) => line.kind === "returned")).toEqual({
    kind: "returned",
    label: BUYER_MONEY_LABEL.returned,
    value: "150.00 EGP",
  });
  expect(block.lines.find((line) => line.kind === "owed")).toEqual({
    kind: "owed",
    label: BUYER_MONEY_LABEL.owed,
    value: "350.00 EGP",
  });
});

it("prints the owed line on a hand row before it consults the case, and says so", () => {
  // The one place the case is bypassed, pinned. A person has already been told to send this money
  // and the case may be about something else, so the debt is the answer that cannot mislead - and it
  // is the same figure the remainder would have carried.
  const block = buyerMoneyBlockOf(
    row({
      refundStatus: "manual_pending",
      refundedMinor: 40000,
      refundSettledMinor: 15000,
      caseState: "open",
    }),
    {
      kind: "status",
      status: "manual_pending",
      label: "Refund by hand",
      line: "150.00 EGP of the 500.00 EGP order total has been refunded.",
      caveat: null,
    },
  );

  expect(block.lines.find((line) => line.kind === "owed")).toEqual({
    kind: "owed",
    label: BUYER_MONEY_LABEL.owed,
    value: "250.00 EGP",
  });
  expect(block.lines.some((line) => line.kind === "remaining")).toBe(false);
});

it("prints no remainder when the row records no obligation", () => {
  // The buyer kept the rest of the goods: nothing is owed, so no line. This is the shape the old
  // block printed as "Remaining 350.00" - and then as "Still with the shop", which was true but was
  // a third label for the order's own arithmetic. Both arms suppress it now, so the partial and the
  // status arm cannot disagree about the same economics.
  const block = buyerMoneyBlockOf(row({ refundSettledMinor: 15000 }), {
    kind: "partial",
    label: "Partially refunded",
    amount: 150,
    stateLine: PART_REFUND_STATE_SENTENCE,
    line: null,
    note: null,
    caveat: null,
  });

  expect(block.lines.map((line) => line.kind)).toEqual(["cost", "returned"]);
  expect(JSON.stringify(block.lines)).not.toContain("Remaining");
  expect(JSON.stringify(block.lines)).not.toContain("Still with the shop");
});

it("leaves a settled view with no figure without a Refunded line", () => {
  // A record that says the whole payment came back and carries no amount: the sentence describes
  // it and no figure is invented for it.
  const block = buyerMoneyBlockOf(row({ refundStatus: "refunded", refundSettledMinor: 0 }), {
    kind: "settled",
    label: "Refunded",
    line: "The refund has been issued to your payment method.",
  });

  expect(block.lines.map((line) => line.kind)).toEqual(["cost"]);
  expect(block.sentence).not.toBeNull();
});

it("keeps the cash line on the arm a cash order lands in, with no refund sentence beside it", () => {
  const block = buyerMoneyBlockOf(
    row({ paymentMethod: "Cash on Delivery", refundStatus: null, cashOwed: "You'll pay the courier 500.00 EGP when it arrives." }),
    SILENT,
  );

  expect(block.lines).toEqual([
    { kind: "cost", label: "Total Paid:", value: "500.00 EGP", method: "Cash on Delivery" },
    { kind: "cash", sentence: "You'll pay the courier 500.00 EGP when it arrives." },
  ]);
  expect(block.sentence).toBeNull();
});

it("prints no refund figure on a row the fold calls refunded and the column says 0", () => {
  // THE LIMIT, PINNED SO IT CANNOT BE QUIETLY REMOVED. The block reads the row's own figures and
  // never the fold's, so a row whose log says the money came back and whose settled column is still
  // 0 prints no "Refunded" line. That is deliberate: when the column and the log disagree, the
  // disagreement is a writer problem, and a block that reached for the fold would make the page
  // right while leaving the data wrong and invisible.
  //
  // This case is what reds the day someone "fixes" the missing figure by reading the projection.
  // It is a limit and not a bug only while no production row is in this shape; if one is, the fix
  // is the writer that did not set the column, not this block.
  //
  // It asserts an ABSENCE, and the absence is only honest because the fact is not missing from the
  // screen: the sentence below still tells the buyer the money came back, in the state's own words.
  // A reader who finds the figure gone should look one line down rather than conclude the block
  // dropped it - and a future author who deletes the sentence has now made this case assert
  // silence, which is the red this comment is here to make legible.
  const block = buyerMoneyBlockOf(
    row({ refundStatus: "refunded", refundedMinor: 50000, refundSettledMinor: 0, moneyState: "refunded" }),
    {
      kind: "status",
      status: "refunded",
      label: "Refund issued",
      line: "The refund is complete: it has gone back to your payment method.",
      caveat: null,
    },
  );

  expect(block.lines.map((line) => line.kind)).toEqual(["cost"]);
  expect(block.lines.some((line) => line.kind === "returned")).toBe(false);
  // The sentence still says the money came back - that is the state's own line, and it is true of
  // the log. What is missing is the figure, which the row has not recorded.
  expect(block.sentence).toContain("The refund is complete");
});

it("carries a refusal with no figure at all", () => {
  const block = buyerMoneyBlockOf(row({ refundStatus: "pending" }), {
    kind: "refused",
    label: "No refund",
    line: "Our team looked at this order and decided no refund is due.",
    caveat: null,
  });

  expect(block.lines.map((line) => line.kind)).toEqual(["cost"]);
  expect(block.sentence).toBe("Our team looked at this order and decided no refund is due.");
});

it("answers every kind in the union, and the switch has no default arm that returns", () => {
  // The closure. A kind added to `RefundView` without an arm fails the type check at
  // `assertNever(view)`, and this table is what says the build was asked the question at all.
  const every: RefundView[] = [
    { kind: "silent" },
    { kind: "refused", label: "No refund", line: "No refund.", caveat: null },
    { kind: "status", status: "pending", label: "Refund pending", line: "Pending.", caveat: null },
    { kind: "settled", label: "Refunded", line: "Refunded." },
    { kind: "partial", label: "Partially refunded", amount: 10, stateLine: "Part.", line: null, note: null, caveat: null },
    { kind: "failed", label: "Refund failed", line: "Failed." },
  ];

  for (const view of every) {
    const block = buyerMoneyBlockOf(row({ refundStatus: "manual_pending", refundedMinor: 5000, refundSettledMinor: 1000 }), view);
    expect(block.lines[0].kind).toBe("cost");
  }

  const source = fs.readFileSync(path.join(__dirname, "../../packages/utils/buyer-money-block.ts"), "utf8");
  // The exhaustive tail, and no `default:` arm: a default that returned a block would print a
  // plausible line for a kind nobody decided, which is worse than a red build.
  expect(source).toContain("return assertNever(view);");
  expect(source).not.toMatch(/default:\s*\n\s*return\s*\{/);
  // Every label the block prints is written here, not by a caller.
  expect(source).not.toContain('"Total Paid"');
});

describe("the buyer's block says the unattributable-refund fact", () => {
  // The mark is money that moved with no amount recorded. The block had no arm for it: a row that
  // carries it has no refund state to say it in, so it landed in the silent case and the buyer's
  // page printed nothing about it at all. These three cases are the arm, its absence, and the rule
  // that keeps it from printing beside another sentence about the same money.

  const SENTENCE =
    "A refund was recorded on this order without an amount, so how much came back is not shown here.";

  it("prints the sentence in the silent case when the mark is set", () => {
    const block = buyerMoneyBlockOf(row({ refundUnattributed: true }), SILENT);

    expect(block.sentence).toBe(SENTENCE);
    // The cost line is the only one: the block says the fact, not a figure it cannot know.
    expect(block.lines).toHaveLength(1);
    expect(block.lines[0].kind).toBe("cost");
  });

  it("prints nothing in the silent case without the mark", () => {
    expect(buyerMoneyBlockOf(row(), SILENT).sentence).toBeNull();
  });

  it("does not add a second sentence about the same money", () => {
    // A row whose refund state already writes a sentence keeps that one. Two sentences about one
    // sum is how a buyer is told two things at once, which is the defect this block exists to stop.
    const withState = buyerMoneyBlockOf(
      row({ refundUnattributed: true, refundStatus: "failed", refundedMinor: 50000 }),
      { kind: "refused", label: "Refund blocked", line: REFUND_UNVERIFIED_SENTENCE, caveat: null } as RefundView,
    );

    expect(withState.sentence).toBe(REFUND_UNVERIFIED_SENTENCE);
  });
});
