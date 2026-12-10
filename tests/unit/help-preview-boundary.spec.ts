// The seller's notice quotes the buyer's words, and the preview was cut at
// character 197. For one real buyer text that landed inside a word, so the
// notice read as if the buyer had stopped mid-sentence before the platform's
// own sentence ("...so I" Answer within 48 hours...). These cases pin the cut
// to a boundary, and they are separate cases because the sentence that
// prompted the fix happens to carry a comma and would pass a cut that only
// looked for punctuation.

import {
  HELP_PREVIEW_MAX,
  helpNotificationBody,
  helpPreview,
} from "../../apps/order-service/src/utils/help-request-notify";

const ELLIPSIS = "...";

const words =
  "I ordered the linen shirt in size medium and it arrived with a tear along the seam near the collar " +
  "and two buttons missing from the front placket and I have photographs of all of it if you need them " +
  "and the shop has not answered either of the two messages I sent last week about this order at all";

describe("the buyer preview is cut at a boundary", () => {
  it("returns a text of exactly the cap untouched, with no ellipsis", () => {
    // The guard is `<= 200`, so the boundary itself takes the other branch. A
    // preview that appended an ellipsis here would be cutting text nobody asked
    // it to cut.
    const text = "a".repeat(HELP_PREVIEW_MAX - 11) + " ends here.";
    expect(text).toHaveLength(HELP_PREVIEW_MAX);

    expect(helpPreview(text)).toBe(text);
    expect(helpPreview(text).endsWith(ELLIPSIS)).toBe(false);
  });

  it("does not cut inside a word when the cap lands mid-word", () => {
    // Guard the fixture: character 196 (the last the old code kept) is not a
    // space, so this case really does exercise a mid-word cut.
    expect(words[196]).not.toBe(" ");
    expect(words.length).toBeGreaterThan(HELP_PREVIEW_MAX);

    const preview = helpPreview(words);
    const kept = preview.slice(0, -ELLIPSIS.length);

    expect(preview.endsWith(ELLIPSIS)).toBe(true);
    expect(words.startsWith(kept)).toBe(true);
    // The cut lands on a space in the original, so no word is halved.
    expect(words[kept.length]).toBe(" ");
    expect(preview.length).toBeLessThanOrEqual(HELP_PREVIEW_MAX);
  });

  it("cuts at a word boundary when the text carries no punctuation at all", () => {
    const noPunctuation =
      "the shirt arrived torn and the shop has not answered me and I would like a refund rather than a replacement " +
      "because the collar is split along the seam and two buttons are missing from the front placket of the shirt";
    expect(noPunctuation).not.toMatch(/[.?!]/);
    expect(noPunctuation.length).toBeGreaterThan(HELP_PREVIEW_MAX);

    const preview = helpPreview(noPunctuation);
    const kept = preview.slice(0, -ELLIPSIS.length);

    expect(preview.endsWith(ELLIPSIS)).toBe(true);
    expect(noPunctuation.startsWith(kept)).toBe(true);
    expect(noPunctuation[kept.length]).toBe(" ");
  });

  it("cuts to a sentence end that sits near the cap", () => {
    // The sentence ends inside the window the preview honours, so it wins over the
    // last word boundary even though the word boundary is a few characters later.
    const opener =
      "Hello there, I am writing about my order and the delivery I received yesterday ";
    const sentence =
      "The shirt arrived with a tear along the seam near the collar and two buttons missing from the front placket.";
    const text = `${opener}${sentence} I would like this sorted out please and I have photographs of it.`;
    const sentenceEnd = opener.length + sentence.length - 1; // the full stop itself

    expect(sentenceEnd).toBeGreaterThanOrEqual(HELP_PREVIEW_MAX - 3 - 40);
    expect(text.length).toBeGreaterThan(HELP_PREVIEW_MAX);

    const preview = helpPreview(text);

    // The full stop is absorbed by the ellipsis, so the preview never reads "....".
    expect(preview).toBe(`${text.slice(0, sentenceEnd)}${ELLIPSIS}`);
    expect(preview).not.toContain("....");
  });

  it("falls back to the word boundary when the only full stop sits near the start", () => {
    // The complaint's substance is in the run-on after "Yes.", and none of it
    // carries punctuation, so honouring that full stop would preview three
    // characters of a 250-character message.
    const text = `Yes. ${"the shirt arrived torn and the shop has not answered and I would like a refund ".repeat(3)}`;

    const preview = helpPreview(text);
    const kept = preview.slice(0, -ELLIPSIS.length);

    expect(preview.length).toBeGreaterThan(150);
    expect(text.startsWith(kept)).toBe(true);
    expect(text[kept.length]).toBe(" ");
  });

  it("drops punctuation left at the cut", () => {
    // The last space inside the cap falls just after a comma, so the comma is the
    // last thing kept: "replacement,..." reads like a broken string, "replacement..."
    // reads like a cut.
    const lead =
      "the shirt arrived torn and the shop has not answered me and I would like a refund rather than a replacement";
    const text = `${lead}, ${"z".repeat(120)}`;

    const preview = helpPreview(text);

    expect(preview).toBe(`${lead}${ELLIPSIS}`);
    expect(preview).not.toContain(",...");
  });

  it("drops a run of punctuation and the space it leaves", () => {
    const lead = "the shirt arrived torn and the shop has not answered me and I would like a refund rather than a";
    const text = `${lead},,, ${"z".repeat(120)}`;

    const preview = helpPreview(text);

    expect(preview).toBe(`${lead}${ELLIPSIS}`);
  });

  it("keeps the cap when a single token has no boundary to cut at", () => {
    const text = "x".repeat(300);

    const preview = helpPreview(text);

    expect(preview).toBe(`${"x".repeat(HELP_PREVIEW_MAX - ELLIPSIS.length)}${ELLIPSIS}`);
    expect(preview.length).toBe(HELP_PREVIEW_MAX);
  });
});

describe("the notice that carries the preview", () => {
  it("closes the quotation right after the preview and keeps the deadline", () => {
    const body = helpNotificationBody({
      orderId: "ORD-20261210-9F3K2",
      type: "refund",
      text: words,
    });

    expect(body).toContain(`${helpPreview(words)}"`);
    expect(body).toContain("Answer within 48 hours, or the buyer can open a case.");
  });
});
