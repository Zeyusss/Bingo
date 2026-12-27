// The buyer's order list prints one short label per refund state, and the row this came from was
// filed because that label was the whole story on the screen a buyer scans: "Refund by hand" was
// true of a cash dispute, a queued hand payout and a provider refusal alike. The sentence fix
// reached the order page and the case page; the list kept the old phrase.
//
// Asserted as the distinction rather than the words: the thing that was wrong is that the three
// shared a label, so a later copy change that keeps them apart stays green.
import { refundLabelFor } from "../../packages/utils/refund-copy";
import { adminRefundStateWord } from "../../apps/admin-ui/src/utils/order-refund-state";

describe("the refund label a buyer scans", () => {
  it("does not give a provider refusal the same word as the other two hand refunds", () => {
    const hand = refundLabelFor("manual");
    const queued = refundLabelFor("manual_pending");
    const refused = refundLabelFor("manual_refused");

    expect(refused).not.toBe(hand);
    expect(refused).not.toBe(queued);
    // The two hand states stay one word with each other: they are the same fact about the money.
    expect(queued).toBe(hand);
    // No assertion on the refused word's own text: this case used to require `/refus/i`, which is
    // the word the cut removed because nothing was refused about the refund - the request to read
    // the provider was. What the case promises, distinctness from the other two, is above.
  });

  it("gives the admin screen a word for the derived state rather than the raw value", () => {
    // The admin reads `refundStatusOf`'s answer, which can be the derived state; the guard in that
    // file is keyed to REFUND_STATES, which does not hold it, so without its own list the refused
    // order printed "manual_refused" as though it were a word.
    expect(adminRefundStateWord("manual_refused")).toBe(refundLabelFor("manual_refused"));
  });
});
