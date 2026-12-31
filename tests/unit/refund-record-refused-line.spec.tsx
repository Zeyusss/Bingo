/**
 * @jest-environment jsdom
 */
// The admin's line for a refund the provider answered and this order refused to record.
//
// The event exists on the order's log (`refund_record_refused`) and no column carries it, so this
// line is the only place an admin sees it. Two ways it can fail a reader: it can read as a refund
// this order made, which is the opposite of the fact, and it can blur the three provider outcomes
// into one sentence, which leaves the person reconciling the order without the one thing they need
// to know - whether the money was sent, accepted and not paid out, or never sent at all.
import { render, screen, cleanup } from "@testing-library/react";
import { refundNotRecordedLine } from "../../apps/admin-ui/src/utils/order-refund-state";
import RefundRecordRefusals from "../../apps/admin-ui/src/app/order/[id]/RefundRecordRefusals";

afterEach(cleanup);

const refused = (
  over: Partial<{
    amountMinor: number | null;
    refundOutcome: string | null;
    reason: string;
    refusedStatus: string | null;
  }> = {},
) => ({
  amountMinor: 25_000,
  refundOutcome: "refunded" as string | null,
  reason: "settled_elsewhere",
  // The state the write's re-read found, carried on the event since this cut. The default is the
  // one the sentence above was always about, so the cases that predate the field keep their meaning.
  refusedStatus: "refunded" as string | null,
  ...over,
});

describe("the admin's words for a refused refund record", () => {
  it("says the order did not record the refund, and why", () => {
    const line = refundNotRecordedLine(refused({ reason: "write_failed", refusedStatus: null }));
    // The figure that was refused, and the fact that the order does not carry it.
    expect(line).toContain("250");
    expect(line).toContain("This order never recorded it");
    // The instruction is only true on this reason: nothing was recorded, so the provider's answer
    // needs a home.
    expect(line).toContain("Write it down from the payment record");
    // And it does not read as a refund this order made.
    expect(line).not.toMatch(/\brefunded\b/i);
  });

  it("keeps the three provider outcomes apart", () => {
    expect(refundNotRecordedLine(refused({ refundOutcome: "refunded" }))).toContain("The payment provider sent");
    // Accepted and not paid out is not the same fact as sent, and an admin acting on this has to
    // know which of the two they are looking at.
    const pending = refundNotRecordedLine(refused({ refundOutcome: "pending" }));
    expect(pending).toContain("accepted");
    expect(pending).toContain("has not paid it out");
    expect(refundNotRecordedLine(refused({ refundOutcome: "manual" }))).toContain(
      "Nothing at the payment provider sent",
    );
    // An outcome this build does not know says so rather than borrowing one of the three.
    // `disputed` has its own arm now - it was the unknown-outcome example before the provider's
    // answer was kept on that arm - so the fallback is driven with a value this build does not know.
    const unknown = refundNotRecordedLine(refused({ refundOutcome: "something_new" }));
    expect(unknown).toContain("is not on this order");
    expect(unknown).not.toContain("The payment provider sent");
  });

  it("names no figure where the write refused one it could not price", () => {
    const line = refundNotRecordedLine(refused({ amountMinor: null }));
    expect(line).toContain("a refund");
    expect(line).not.toMatch(/[0-9]/);
  });

  it("says the reason it has, and says so when it has none", () => {
    expect(refundNotRecordedLine(refused({ reason: "row_moved" }))).toContain("the order changed while the record was being written");
    expect(refundNotRecordedLine(refused({ reason: "write_failed" }))).toContain("the write to the order failed");
    expect(refundNotRecordedLine(refused({ reason: "unknown" }))).toContain("does not say why the write was refused");
  });

  it("draws one line per refused record, and nothing when there are none", () => {
    const { rerender } = render(
      <RefundRecordRefusals
        refusals={[
          {
            at: "2026-12-22T08:00:00.000Z",
            amountMinor: 25_000,
            refundOutcome: "refunded",
            reason: "settled_elsewhere",
            refusedStatus: "refunded",
          },
          { at: "2026-12-22T09:00:00.000Z", amountMinor: null, refundOutcome: "manual", reason: "write_failed" },
        ]}
      />,
    );
    const lines = screen.getByTestId("refund-record-refusals").querySelectorAll("p");
    expect(lines).toHaveLength(2);
    expect(lines[0].textContent).toContain("it is already marked refunded");
    expect(lines[1].textContent).toContain("Nothing at the payment provider sent");

    rerender(<RefundRecordRefusals refusals={[]} />);
    expect(screen.queryByTestId("refund-record-refusals")).toBeNull();
  });

  /* The block is drawn directly under the card's own `Refunded:` row, which prints the figure the
   * order does carry. On a seeded 250.00 refusal with 90.00 already settled the two numbers sat one
   * line apart and nothing said they were about different money, so the block read as a settlement
   * of the refund above it - the one reading that is false. The heading is what separates them, and
   * it is a sentence nothing held: no case asserted it, so an edit could drop it and every test
   * still passed. This holds the heading and the order it is read in.
   *
   * Not covered here: the `Refunded:` row itself lives in the page (`order/[id]/page.tsx`,
   * `refundedRowText`), not in this component, so this case cannot and does not assert what that row
   * prints. It asserts only that the block announces itself as a separate refund before its line. */
  it("announces itself as a separate refund, above the line it labels", () => {
    render(<RefundRecordRefusals refusals={[refused({ amountMinor: 25_000 })]} />);
    const block = screen.getByTestId("refund-record-refusals");
    const heading = block.firstElementChild;
    // The heading is not one of the lines: the lines are `<p>`s, one per refused record.
    expect(heading?.tagName).not.toBe("P");
    expect(heading?.textContent).toMatch(/separate refund/i);
    expect(heading?.textContent).toMatch(/did not record/i);
    const line = block.querySelector("p");
    if (!heading || !line) throw new Error("the block drew no heading, or no line under it");
    expect(line.textContent).toContain("The payment provider sent");
    // Above it, not below: a label read after the line has already been read as the refund's own.
    expect(heading.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  /* The block exists to show what the payment provider answered, and the answer is the one fact
   * that does not change with the state that refused the write: `refunded`, `disputed` and
   * `manual_pending` are three different reasons the record was refused, not three different
   * answers. A drive reported the answer falling to "is not on this order" on the two states that
   * are not a plain refund - the sentence a block built for the provider's answer must never print
   * while it has one. Driven across the states and the answers rather than asserted on one pair,
   * because the failure was exactly one arm being wired to the wrong input. */
  it("keeps the provider's answer on every state that refused the write", () => {
    const answer: Record<string, string> = {
      refunded: "The payment provider sent",
      pending: "accepted a refund of 250.00 EGP and has not paid it out",
      manual: "Nothing at the payment provider sent",
    };
    for (const refusedStatus of ["refunded", "disputed", "manual_pending"]) {
      for (const [refundOutcome, expected] of Object.entries(answer)) {
        const line = refundNotRecordedLine(refused({ refusedStatus, refundOutcome }));
        expect(line).toContain(expected);
        expect(line).not.toContain("is not on this order");
      }
    }
    // The fallback belongs to the row that has no answer recorded, and only there.
    for (const refusedStatus of ["refunded", "disputed", "manual_pending"]) {
      expect(refundNotRecordedLine(refused({ refusedStatus, refundOutcome: null }))).toContain(
        "is not on this order",
      );
    }
  });
});

/* ------------------------------------------------------------------------------------------- *
 * The reason names the state that refused the write.
 *
 * `settled_elsewhere` is the answer for three different states, and the line used to say "it
 * already records a settled refund" for all three - true of `refunded`, false of a hand payout
 * queued and not sent, and false of a dispute the bank is still deciding. Driven from the fact, not
 * the sentence: each case asserts the word the state is about and the absence of the claim that is
 * wrong for it, so a copy edit that keeps the fact reds nothing.
 * ------------------------------------------------------------------------------------------- */
describe("the reason for a refusal names the state that refused it", () => {
  it("says the order is marked refunded, and claims no figure for it", () => {
    // The status is what this line knows: the function is given the state that refused the write and
    // nothing about the settled column, so a sentence asserting a settled refund asserted a figure it
    // could not see. On a row the provider refunded with that column empty it printed one line above
    // the card's own "Refunded: None recorded on the order".
    const line = refundNotRecordedLine(refused({ refusedStatus: "refunded" }));
    expect(line).toContain("already marked refunded");
    expect(line).not.toContain("settled refund");
  });

  it("says a dispute is open, and does not claim anything was settled", () => {
    const line = refundNotRecordedLine(refused({ refusedStatus: "disputed" }));
    expect(line).toMatch(/dispute/i);
    expect(line).not.toContain("settled refund");
  });

  it("says a hand payout is queued and not sent, and does not claim anything was settled", () => {
    const line = refundNotRecordedLine(refused({ refusedStatus: "manual_pending" }));
    expect(line).toMatch(/hand payout/i);
    expect(line).toMatch(/not been sent/i);
    expect(line).not.toContain("settled refund");
  });

  it("falls back rather than borrowing a state it was not told", () => {
    for (const refusedStatus of [null, undefined, "some_future_state"]) {
      const line = refundNotRecordedLine(refused({ refusedStatus } as any));
      // The frame says the order is not the record, which is true for every `settled_elsewhere`
      // arm, and the fallback names no settled refund it was not told about.
      expect(line).not.toContain("settled refund");
      expect(line).toContain("This order is not the record");
    }
  });
});

describe("the provider's answer survives on every outcome", () => {
  it("keeps the unknown-answer fallback for an outcome this build does not know", () => {
    expect(refundNotRecordedLine(refused({ refundOutcome: "something_new" }))).toContain(
      "is not on this order"
    );
  });
});

/* ------------------------------------------------------------------------------------------- *
 * The closing clause follows the reason, not the function.
 *
 * Every `settled_elsewhere` arm refuses because something already owns the record, so "this order
 * never recorded it" and "write it down" are false exactly there - and true on the other two
 * reasons, where the order really has no record. One sentence for all five said both.
 * ------------------------------------------------------------------------------------------- */
describe("what to do next follows the reason", () => {
  it("tells an admin there is nothing to write when the order already records the refund", () => {
    const line = refundNotRecordedLine(refused({ refusedStatus: "refunded" }));
    expect(line).toContain("This order is not the record");
    expect(line).toContain("Nothing here to write");
    expect(line).not.toContain("Write it down from the payment record");
  });

  it("tells an admin nothing can be written until the bank decides", () => {
    const line = refundNotRecordedLine(refused({ refusedStatus: "disputed" }));
    expect(line).toMatch(/nothing to write until that decision lands/i);
    expect(line).not.toContain("Write it down from the payment record");
  });

  it("points at the queued hand payout instead of asking for a second record", () => {
    const line = refundNotRecordedLine(refused({ refusedStatus: "manual_pending" }));
    expect(line).toMatch(/settle that payout/i);
    expect(line).toContain("This order is not the record");
    expect(line).not.toContain("Write it down from the payment record");
  });

  it("keeps the instruction where the order really has no record", () => {
    for (const reason of ["row_moved", "write_failed"]) {
      const line = refundNotRecordedLine(refused({ reason, refusedStatus: null }));
      expect(line).toContain("This order never recorded it");
      expect(line).toContain("Write it down from the payment record");
    }
  });
});

describe("the next step does not restate the reason", () => {
  // Read aloud, each of these said the same thing twice: the why clause established the state and
  // the next clause repeated it. The case is about the repetition rather than the wording, so it
  // splits the sentence and asserts the reason's own phrase appears once.
  const repeats = (refusedStatus: string, phrase: RegExp) => {
    const line = refundNotRecordedLine(refused({ refusedStatus }));
    const halves = line.split("This order is not the record:");
    expect(halves).toHaveLength(2);
    const rest = halves[1];
    const why = rest.split(". ")[0];
    const next = rest.slice(why.length + 2);
    expect(why).toMatch(phrase);
    expect(next.toLowerCase()).not.toMatch(phrase);
  };

  it("does not say the bank decides twice", () => repeats("disputed", /bank/));
  it("does not say the hand payout twice", () => repeats("manual_pending", /hand payout/));
  it("does not say the order is marked refunded twice", () => repeats("refunded", /marked refunded/));
});

describe("a settled figure the order's entries cannot explain", () => {
  // Row 4394: the provider's refund failed after the order counted it as settled, and no entry on
  // the order names that refund. The settled figure is too high and nothing in the code can take it
  // off, because a release has to name the entry it releases.
  //
  // The fallback sentence for this family is "write it down from the payment record", and on this row
  // writing it down RAISES a figure that is already too high - so the arm exists for the action, not
  // for the wording: the person has to be told to lower the figure.
  const fact = () => ({
    amountMinor: 5_000,
    refundOutcome: "refunded" as string | null,
    reason: "settled_marker_unexplained",
    refusedStatus: null,
  });

  it("names the excess as the money nothing explains, and never as the refund's size", () => {
    const line = refundNotRecordedLine(fact());

    // The figure on this event is the EXCESS, not the refund's amount - on a failed refund the two
    // differ, and a sentence calling the excess "a refund of 50.00" would be right about what to take
    // off and wrong about the refund. So the assertion is that no refund size appears at all, not
    // only that the number is right.
    expect(line).toBe(
      "A refund failed at the payment provider, and this order counts 50.00 EGP as settled that no entry on it names, so nothing here can take it off. Take that amount off this order's settled figure from the payment record.",
    );
    expect(line).not.toContain("refund of");
    expect(line).toContain("Take that amount off this order's settled figure");
    // The family's fallback would raise a figure that is already too high, and the never-recorded
    // reading says the money is missing rather than counted.
    expect(line).not.toContain("Write it down");
    expect(line).not.toContain("never recorded it");
  });

  it("reads without a figure, for an event that could not price the refund", () => {
    const line = refundNotRecordedLine({ ...fact(), amountMinor: null });

    expect(line).toBe(
      "A refund failed at the payment provider, and this order counts money as settled that no entry on it names, so nothing here can take it off. Take that amount off this order's settled figure from the payment record.",
    );
    expect(line).not.toContain("null");
  });
});

describe("a movement the release could not identify", () => {
  // The provider sent the money back and this order counts movements of that amount with no refund
  // id on them, so the release refuses rather than guess. The admin is the person who decides, and
  // the line has to give them the amount, the entries it counted and where each landed - and it has
  // to say what is known about the money rather than what is unknown about the bookkeeping.
  const fact = () => ({
    amountMinor: 30_000,
    refundOutcome: "refunded" as string | null,
    reason: "unidentified_movement",
    refusedStatus: null,
    candidates: [
      { amountMinor: 30_000, landedMinor: 30_000, paymentIntentId: "pi_1" },
      { amountMinor: 30_000, landedMinor: 12_000, paymentIntentId: null },
    ],
  });

  it("names the amount, the entries it counted and where they landed, and asks for the entry", () => {
    const line = refundNotRecordedLine(fact());

    // The refund's own figure, from the failure.
    expect(line).toContain("300");
    // How many entries it counted, and where each landed - the two facts the person picks from.
    expect(line).toContain("2 settled movements");
    expect(line).toContain("120");
    // What to do: release the refund from the entry it belongs to.
    expect(line).toContain("Release the refund from the entry it belongs to");
    // Not the sentence for a row that never recorded it: this row recorded the money twice, which is
    // the whole reason the release could not choose.
    expect(line).not.toContain("never recorded it");
    // And no accusation of the provider or the buyer: the word for our bookkeeping stays off it.
    expect(line.toLowerCase()).not.toContain("unidentified");
  });

  it("reads without the candidates, for an event written before they were carried", () => {
    const line = refundNotRecordedLine({ ...fact(), candidates: null });

    expect(line).toContain("settled movements of that amount");
    // No empty pair of brackets where the list would be.
    expect(line).not.toContain("()");
    expect(line).toContain("Release the refund from the entry it belongs to");
  });
});
