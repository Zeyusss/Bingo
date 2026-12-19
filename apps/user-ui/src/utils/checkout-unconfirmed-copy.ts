/**
 * What the checkout page tells a buyer when it cannot tell which checkout it is looking at.
 *
 * The page used to say "Invalid session. Please try again." for a URL with no session id, which is
 * the one state where the buyer most needs an answer: the payment may already have gone through,
 * and "try again" invites a second one. It must not say "nothing was changed" either - the whole
 * point is that this page cannot tell whether something did.
 *
 * The order row is written at checkout and completed by the webhook from this same session id, so
 * the buyer's own orders page is the place that can answer what this page cannot. And because the
 * contact page is a real page (`apps/user-ui/src/app/(routes)/contact/page.tsx`, which posts to
 * `/api/contact`), the sentence can name it: a buyer who cannot read their orders has somewhere to
 * go that is not this dead end.
 *
 * The server sends the same sentence on `/verify-payment-session` (`money-refusal-copy.ts`,
 * `checkoutNotIdentifiedOnVerify`), because it is the same state seen from the other side.
 * `tests/unit/checkout-unconfirmed-copy.spec.ts` holds the two equal: two files, one sentence.
 */
export const CHECKOUT_UNCONFIRMED =
  "We could not tell which checkout this is, so this page cannot confirm whether your payment went through. Check your orders, where the order shows whether it did. If that does not make it clear, use the contact page and tell us when you paid.";
