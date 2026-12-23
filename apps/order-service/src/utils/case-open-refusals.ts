/**
 * What a buyer is told when a case cannot open, one sentence per reason.
 *
 * Every one of these is read on the case page: the page posts the open and prints the answer as
 * the toast, and the waiting panel prints the same reason's sentence from `BUYER_REASON_SENTENCES`
 * on the order page. So a sentence here may name only what the case page itself offers - the
 * contact page, which every screen reaches at both widths - and never the "Message the seller"
 * button, which lives on the order page and only renders while `canMessageSeller` holds
 * (`page.tsx:992-998`: no support link, no open report, and a refund limit on the order). Three of
 * these sentences named it anyway, in states where the buyer had already sent the one message the
 * button sends, so the sentence sent them back to a control that was not there. Row 3019 is the
 * same defect in this route's note refusal, and its sentences were recut to the contact page; this
 * is the rest of the file catching up.
 *
 * Four reasons are deliberately absent - `no_help_request`, `no_estimate`, `in_transit` and
 * `order_partially_refunded` - and each is answered from `BUYER_REASON_SENTENCES` instead. The
 * partial-refund one is here for the same reason as the other three: it prints on the order page
 * beside the button that performs the message and on the case page's waiting panel, so it has one
 * copy and that copy states the rule and names the contact page. Two copies of one buyer-facing sentence is how
 * the two drift apart (row 834), and these three print on both surfaces: the order page beside the
 * button that performs the message, and the case page's waiting panel, where there is no message
 * control at all. The shared copy is the one that has to be true on both, so it states the rule and
 * names the contact page, and the route reads it rather than keeping a second.
 */
export const CASE_OPEN_REFUSALS: Record<string, string> = {
  locked: "This case unlocks 48 hours after your first message, or once the parcel was due.",
  past_window: "The window for opening a case on this order has closed.",
  past_refund_limit:
    "This order is past the 180 days in which a refund can be paid, so a case on it could not end in one.",
  order_cancelled: "This order was cancelled, so there is nothing to claim for.",
  case_already_open: "This order already has a case open.",
  funds_frozen: "This order already has money held for a case.",
  // "or stops updating it" used to be here, and nothing implements it: no sweep
  // watches a shipment for a carrier that went quiet, so the clause promised a
  // transition no code produces. On the one state it describes - a parcel that
  // shipped and never arrived - it told the buyer to wait for something that
  // would not happen. The stall detector is its own row; the sentence does not
  // outlive the mechanism.
};
