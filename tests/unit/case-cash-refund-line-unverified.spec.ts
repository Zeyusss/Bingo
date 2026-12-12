// The buyer's page prints one line about the money from the case row's own refund status, and only
// for a cash order. `unverified` is the state the order service writes when the provider call threw
// and nobody can say whether the refund went through. It had no line, so the page printed the label
// and nothing about the money - the same silence this map was built to close for manual_pending.
//
// WHAT THIS FILE DOES NOT PROVE, said here rather than implied by a green run: no buyer reaches this
// line today. A cash order's provider answers "manual", so its case lands on manual_pending and can
// never be unverified; the orders that can be unverified are card orders, and their page reads the
// ORDER's refundStatus, which the failure path never writes. The line exists because the map is total
// over the case row's states, and the card buyer's silence is a row of its own - so a test here
// passing is not evidence that anyone was told anything.
//
// The sentence is the 502's own: nothing counts as refunded until the provider confirms it. It must
// not say the refund failed (nobody answered) and must not say the money came back (nobody knows).
import { caseCashRefundLine, caseCashRefundLineFor } from "@packages/utils/refund-copy";

describe("the cash line for a refund the provider never confirmed", () => {
  it("gives unverified a sentence instead of leaving the map with a hole", () => {
    const line = caseCashRefundLineFor("unverified");

    expect(line).toBe(caseCashRefundLine.unverified);
    expect(line).not.toBeNull();
  });

  it("never says the refund failed, never says the money came back, and promises nothing the path does not do", () => {
    const line = caseCashRefundLineFor("unverified")!;

    expect(line).not.toMatch(/fail/i);
    expect(line).not.toMatch(/paid to you|refunded to you|went through/i);
    // The two facts the 502 already states.
    expect(line).toMatch(/could not confirm the last refund attempt/i);
    expect(line).toMatch(/nothing counts as refunded until the provider confirms it/i);
    // No promise that someone has been told. The provider-failure record writes the case and its
    // event and calls no notifier - the hand-refund arm is the one that does - so the manual promise
    // every other owed-refund line carries would be a promise this path does not keep.
    expect(line).not.toMatch(/our team|been told|will review|still be refunded/i);
  });

  it("still answers null for a status a case row does not carry", () => {
    // The guard, not only the new entry: a token outside the map draws no line rather than a guess.
    expect(caseCashRefundLineFor("none")).toBeNull();
    expect(caseCashRefundLineFor(null)).toBeNull();
  });
});
