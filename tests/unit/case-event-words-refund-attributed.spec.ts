// `refund_attributed` is one kind carrying two directions, and the timeline printed one
// sentence for both: "A refund was matched to this order" over a figure being recorded and
// over a figure being withdrawn. An admin reading the log could not tell which had happened
// to the money, on the one screen that exists to answer that.
//
// The direction lives in the event's metadata, which the two routes write in opposite
// shapes: a set writes `from: null` to a figure, a clear writes the figure to `to: null`.
//
// The figures matter as much as the direction, and the first version of this cut got that
// wrong in a way its own cases could not see. A set carries two different quantities:
// `amountMinor`, the refund that was attributed, and `refundOwedMinor.to`, the figure the
// order still owes after it. The old fixtures used the same number for both, so a sentence
// that interpolated the owed figure and called it a refund read correctly in every case.
// The set fixtures below deliberately make the two numbers differ, and the case that pins
// the sentence against them is the one that would have caught it.

import { formatEgp } from "../../packages/utils/currency";
import {
  eventWords,
  refundAttributedFigure,
  refundAttributedWords,
} from "../../apps/admin-ui/src/utils/case-words";

const NEUTRAL = "A refund was matched to this order";

// A refund of 500.00 attributed against an order that still owes 200.00 - the shape the
// routes actually write, and the shape in which conflating the two quantities shows.
const setEvent = { amountMinor: 50000, metadata: { refundOwedMinor: { from: null, to: 20000 } } };
// A clear of the 200.00 the order had recorded as still owed.
const clearEvent = { amountMinor: null, metadata: { refundOwedMinor: { from: 20000, to: null } } };

describe("eventWords for refund_attributed", () => {
  it("reads a set as the refund amount recorded on the order", () => {
    const words = eventWords("refund_attributed", setEvent);
    expect(words).toBe(`A refund of ${formatEgp(500)} was recorded on this order`);
    expect(words).not.toBe(NEUTRAL);
  });

  it("names the refund and not the figure the order still owes", () => {
    // The regression this case exists for: the sentence called refundOwedMinor.to a refund,
    // so it read "A refund of 200.00 EGP" above a note naming a 500.00 EGP refund.
    const words = refundAttributedWords(setEvent);
    expect(words).toContain(formatEgp(500));
    expect(words).not.toContain(formatEgp(200));
  });

  it("reads a clear as the amount withdrawn and the order no longer recording an amount owed", () => {
    const words = eventWords("refund_attributed", clearEvent);
    expect(words).toBe(
      `The ${formatEgp(200)} this order recorded as still owed was withdrawn, and the order no longer records an amount owed`,
    );
    expect(words).not.toBe(NEUTRAL);
  });

  it("renders two different sentences for a set and a clear on the same order", () => {
    const setWords = refundAttributedWords(setEvent);
    const clearWords = refundAttributedWords(clearEvent);
    expect(setWords).not.toBe(clearWords);
    // Each direction names its own quantity: the set names the refund attributed, the clear
    // names the owed figure withdrawn. They are not the same number here, by construction.
    expect(setWords).toContain(formatEgp(500));
    expect(clearWords).toContain(formatEgp(200));
  });

  it("keeps the neutral sentence for an event written before the metadata existed", () => {
    expect(eventWords("refund_attributed")).toBe(NEUTRAL);
    expect(eventWords("refund_attributed", {})).toBe(NEUTRAL);
    expect(eventWords("refund_attributed", { amountMinor: 50000 })).toBe(NEUTRAL);
    expect(eventWords("refund_attributed", { amountMinor: 50000, metadata: null })).toBe(NEUTRAL);
  });

  it("keeps the neutral sentence for metadata that names no direction", () => {
    const bothNull = { metadata: { refundOwedMinor: { from: null, to: null } } };
    const bothFigures = { metadata: { refundOwedMinor: { from: 50000, to: 20000 } } };
    const notAnObject = { metadata: { refundOwedMinor: 5000 } };
    const unreadable = { metadata: { refundOwedMinor: { from: "5000", to: null } } };
    for (const event of [bothNull, bothFigures, notAnObject, unreadable]) {
      expect(refundAttributedWords(event)).toBe(NEUTRAL);
    }
  });

  it("keeps the neutral sentence when a set carries no refund figure to name", () => {
    // A set shape with no numeric amountMinor cannot name a refund, and naming the owed
    // figure instead is the defect this cut was re-made to remove.
    const noAmount = { metadata: { refundOwedMinor: { from: null, to: 20000 } } };
    // The string arrives from a document the type does not govern - a Mongo row written
    // outside the app - so the cast states that rather than letting the type stand in for a
    // check. The case is the one that proves a non-numeric amount cannot name a refund and
    // that the owed figure beside it is not promoted into one; the type cannot prove it.
    const stringAmount = {
      amountMinor: "50000" as unknown as number,
      metadata: { refundOwedMinor: { from: null, to: 20000 } },
    };
    expect(refundAttributedWords(noAmount)).toBe(NEUTRAL);
    expect(refundAttributedWords(stringAmount)).toBe(NEUTRAL);
  });

  it("keeps the neutral sentence on the clear route's none-attributed row", () => {
    // The clear route's own message tells an admin to send amountMinor 0 when none of the
    // refund belonged to the order, and it writes the set shape with it. A sentence keyed to
    // any number read "A refund of 0.00 EGP was recorded on this order" directly above that
    // route's note saying none of the refund was attributed.
    const noneAttributed = { amountMinor: 0, metadata: { refundOwedMinor: { from: null, to: 20000 } } };
    expect(eventWords("refund_attributed", noneAttributed)).toBe(NEUTRAL);
    expect(refundAttributedFigure(noneAttributed)).toBe(null);
    // And a zero on the clear shape stays a withdrawal of the recorded figure.
    const cleared = { amountMinor: 0, metadata: { refundOwedMinor: { from: 20000, to: null } } };
    expect(eventWords("refund_attributed", cleared)).toBe(
      `The ${formatEgp(200)} this order recorded as still owed was withdrawn, and the order no longer records an amount owed`,
    );
  });

  it("reports the refund figure a set recorded, and nothing for a clear", () => {
    // The panel prints its own amount line for every other kind. This is what keeps a set
    // from printing the same figure twice, and it must be the refund figure so the sentence
    // and the line it suppresses agree.
    expect(refundAttributedFigure(setEvent)).toBe(50000);
    expect(refundAttributedFigure(clearEvent)).toBe(null);
    expect(refundAttributedFigure({ metadata: { refundOwedMinor: { from: null, to: 20000 } } })).toBe(null);
    expect(refundAttributedFigure({ amountMinor: 50000 })).toBe(null);
    expect(refundAttributedFigure(null)).toBe(null);
  });

  it("leaves every other kind's words untouched", () => {
    expect(eventWords("refund_settled")).toBe("Refund settled");
    expect(eventWords("reopened")).toBe("Case reopened");
    expect(eventWords("something_new")).toBe("something new");
    expect(eventWords(null)).toBe("An entry with no kind");
  });
});
