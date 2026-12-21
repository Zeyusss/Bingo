// A refusal sentence may name only what the screen that prints it offers.
//
// The case-open route's sentences are read on the case page: the page posts the open, prints the
// answer as the toast, and its waiting panel prints the same reason's sentence from
// `BUYER_REASON_SENTENCES`. The case page has no "Message the seller" control in any state - the
// message form lives on the order page and renders only while `canMessageSeller` holds there
// (`page.tsx:992-998`) - so a sentence that tells the buyer to press it sends them to a button
// that is not on the screen they are reading. Three of these sentences did exactly that, in states
// where the buyer had already sent the one message the button sends.
//
// Row 3019 is the same defect in this route's note refusal. Its two sentences were recut to the
// contact page; this file holds the rest of the file to that standard, and holds the standard
// itself: no refusal here carries the imperative form that names the control.
import { CASE_OPEN_REFUSALS } from "../../apps/order-service/src/utils/case-open-refusals";
import { BUYER_REASON_SENTENCES } from "../../apps/order-service/src/utils/case-rules";
import { CASE_NOTE_TOO_SHORT_TO_OPEN } from "@packages/utils/case-note";

// The control's own label, as the order page renders it (`page.tsx:1214`), in the imperative.
// "after you first message the seller" is a statement about the rule and does not match: the
// pattern needs a sentence boundary or a comma before the verb, which is what an instruction has.
const NAMES_THE_CONTROL = /(?:^|[.!?,]\s+)(?:and\s+)?message the seller/i;

const everySentence: Array<[string, string]> = [
  ...Object.entries(CASE_OPEN_REFUSALS).map(([reason, sentence]) => [`CASE_OPEN_REFUSALS.${reason}`, sentence] as [string, string]),
  ...Object.entries(BUYER_REASON_SENTENCES).map(([reason, sentence]) => [`BUYER_REASON_SENTENCES.${reason}`, sentence] as [string, string]),
  ["CASE_NOTE_TOO_SHORT_TO_OPEN", CASE_NOTE_TOO_SHORT_TO_OPEN],
];

describe("a case refusal names only what the case page offers", () => {
  it.each(everySentence)("%s does not instruct the buyer to press a control the page lacks", (_name, sentence) => {
    expect(sentence).not.toMatch(NAMES_THE_CONTROL);
  });

  it("sends the buyer to the contact page where it used to send them to the message form", () => {
    // The three that named the control, and the two that already named a destination: each now
    // names the page every screen reaches at both widths.
    for (const sentence of [
      BUYER_REASON_SENTENCES.no_estimate,
      BUYER_REASON_SENTENCES.in_transit,
      CASE_NOTE_TOO_SHORT_TO_OPEN,
    ]) {
      expect(sentence).toMatch(/contact page/i);
    }
  });

  it("keeps one sentence per reason, so the route cannot drift from the page that shows it", () => {
    // `no_help_request` used to have a second copy in this route's own map, worded for the order
    // page where the button does exist. The route reads the shared one now.
    for (const reason of ["no_help_request", "no_estimate", "in_transit"]) {
      expect(Object.keys(CASE_OPEN_REFUSALS)).not.toContain(reason);
      expect(BUYER_REASON_SENTENCES[reason as keyof typeof BUYER_REASON_SENTENCES]).toBeTruthy();
    }
    expect(BUYER_REASON_SENTENCES.no_help_request).toMatch(/48 hours after you first message the seller/i);
  });
});
