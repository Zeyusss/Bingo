// One answer to "is this a cash on delivery order", for every path that has to
// decide whether money moved. The label is written by the order service, but a
// row from an older build or a hand edit can say "COD" or "Cash-on-Delivery",
// and a second test for the same question is how a cash order ends up in the
// card refund path, or a placed cash order reads as unconfirmed on the page that
// returns the buyer from checkout.
//
// This lives in the shared package so the service that writes the label and the
// screens that read it cannot drift apart again: the order service re-exports
// it, and user-ui and admin-ui import it from here.
// The pattern is private: the label-to-channel mapping is single, and `channelOf` is the only place
// a label is spelled out. The cash test is still exported, because 45 call sites in 23 files ask it
// directly - and the order service asks it under the alias `isCashOnDeliveryOrder` - and this cut
// does not move any of them. They become `isCod(channelOf(...))` in the next one, and the export
// goes with them; until then this comment is a statement about the mapping, not about the callers.
const CASH_ON_DELIVERY = /cash[\s_-]*on[\s_-]*delivery|\bcod\b/i;

export const isCashOnDelivery = (paymentMethod?: string | null): boolean =>
  CASH_ON_DELIVERY.test(paymentMethod ?? "");

// The channels money can arrive through, named once. These are what a writer stores and what a
// reader compares against: the label on a row is a legacy spelling of one of these, never a value
// of its own.
export const CHANNELS = { CARD: "card", COD: "cod", PAYMOB: "paymob" } as const;
export type Channel = (typeof CHANNELS)[keyof typeof CHANNELS];

// The card spellings the tree has written: the checkout option id, the label the paid-intent arm
// writes, and the adapter name an older row can carry.
const CARD_LABEL = /^credit[\s_-]*card$|^card$|^stripe$/i;
const PAYMOB_LABEL = /^paymob$/i;

/**
 * The channel an order's payment method label names, or null when the label names none.
 *
 * Null is an answer, not a failure: a row with no method recorded, or one carrying a spelling this
 * module does not know, is an order nobody can refund through a provider - and a default of `card`
 * would send it to Stripe to refund something that was never charged there. The cash test is the
 * shared one, so every spelling the tree has ever written for cash lands on `cod`.
 */
export const channelOf = (order: { paymentMethod?: string | null }): Channel | null => {
  const label = order?.paymentMethod ?? "";
  if (isCashOnDelivery(label)) return CHANNELS.COD;
  if (PAYMOB_LABEL.test(label)) return CHANNELS.PAYMOB;
  if (CARD_LABEL.test(label)) return CHANNELS.CARD;
  return null;
};

/**
 * Whether a channel is the cash one. `null` is deliberately false: an unreadable label must never
 * take the cash arm implicitly, which is the arm that moves money without a provider.
 */
export const isCod = (channel: Channel | null): boolean => channel === CHANNELS.COD;

// Every spelling a query may have to match, beside the value a writer stores.
//
// A predicate that matched only the canonical value would go dark on every row written before the
// writers moved; one that matched only the legacy literal goes dark on every row written after. The
// four queries that filter on this column take their spellings from here so the two cannot drift -
// and so a writer and the query that reads it move in the same commit, which is the only order that
// leaves neither of them dark.
export const CARD_METHOD_LABELS = [CHANNELS.CARD, "Credit Card"] as const;
export const COD_METHOD_LABELS = [CHANNELS.COD, "Cash on Delivery"] as const;

// What checkout can actually take: a card through Stripe, or cash on delivery
// (see the checkout page's two paths). The cart panel advertises these, so the
// list lives beside the cash test rather than in the copy of one screen - a
// panel that names a method checkout cannot take is the same class of drift as
// two regexes for the same question.
//
// Row 325: the list was a constant, and cash is a deploy switch - the order service refuses a cash
// placement when ENABLE_COD is "false" (checkout.ts). A deploy that turned cash off still had three
// screens advertising it, so a buyer picked it and was refused at the last step. The flag is read on
// the server and passed down
// (apps/user-ui/src/shared/components/homepage/cash-flag-context.tsx), and the list is built from it
// here, so the screens and the door answer one question.
//
// Row 3403: card is a deploy switch in exactly the same way, and this list said so about neither
// half. A deployment with card turned off still printed "Card payment (Stripe)" on the checkout,
// the cart's panel, the footer and the policy page, and still placed a card order. Both switches
// build this list now, and the order service refuses a card placement when CARD_PAYMENT_ENABLED is
// "false" - the same shape as its cash refusal, at the doors that start a card payment.
export const CARD_PAYMENT_METHOD = { id: "card", label: "Card payment (Stripe)" } as const;
export const CASH_ON_DELIVERY_METHOD = { id: "cash", label: "Cash on delivery" } as const;

export type CheckoutPaymentMethod =
  | typeof CARD_PAYMENT_METHOD
  | typeof CASH_ON_DELIVERY_METHOD;

/**
 * The methods a deploy's checkout takes, in the order the screens print them.
 *
 * Cash last, because it is the one that can be off.
 *
 * Both switches are required. A default here would be the defect this row exists to fix, one
 * argument over: a call site that forgot the card switch would compile and would advertise a method
 * the order service refuses. Required, forgetting it is a type error. A deployment takes nothing
 * only if it says both are off, and then this list is empty rather than naming a method nobody can
 * pick.
 */
export const checkoutPaymentMethods = (
  cashEnabled: boolean,
  cardEnabled: boolean,
): readonly CheckoutPaymentMethod[] => {
  const methods: CheckoutPaymentMethod[] = [];
  if (cardEnabled) methods.push(CARD_PAYMENT_METHOD);
  if (cashEnabled) methods.push(CASH_ON_DELIVERY_METHOD);
  return methods;
};

/**
 * The deploy's cash switch, as the order service reads it.
 *
 * One comparison, in one place: the order service refuses a cash placement only when the value is
 * exactly "false", so a screen that treated an unset or misspelled value as "off" would hide a
 * method checkout takes, and one that treated "false" as "on" advertises a method it refuses.
 */
export const cashOnDeliveryEnabled = (value: string | undefined | null): boolean =>
  value !== "false";

/**
 * The deploy's card switch, as the order service reads it.
 *
 * One comparison, in one place, and the same default as the cash switch: unset, empty or misspelled
 * is ON. That direction is the one this switch has to default in. Every deployment that exists takes
 * card today, so a value nobody set must not take a payment method away from any of them; a
 * deployment that means it sets CARD_PAYMENT_ENABLED=false, and then the order service refuses a
 * card placement before it reaches the provider.
 */
export const cardPaymentEnabled = (value: string | undefined | null): boolean =>
  value !== "false";
