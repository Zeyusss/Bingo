// The words a money screen refuses in, held to one rule.
//
// The words are pinned here, as literals, including the gateway's three, and the wiring is pinned
// where they are sent. Both are
// needed and neither is enough alone. A table built from the module compares the module to itself:
// reword a sentence into something untrue and this file stays green, which is what the money
// reviewer measured on the first version of this sweep. A literal table reds on any reword. The
// site cases - withdrawals.ts, checkout.ts, payment.ts, orders.ts, cases.ts, analytics.ts,
// wallet.ts, payout-destinations.ts, seller-payments.ts, reconciliation.ts - each assert the
// constant their handler answers with, so a handler moved onto the wrong sentence still reds.
//
// What the rest of this file holds is the rule those cases cannot see one at a time: that none of
// the sentences is written in our objects' names, that each says what did not change, and that none
// of them points at a support route or a person who does not exist.
//
// The list comes from the module the handlers send from, so a sentence added there is covered
// by these cases the moment it is written, and a site added to the table below without a
// sentence in the module (or the other way round) fails.
import { MONEY_REFUSALS, MONEY_REFUSAL_SENTENCES } from "@packages/utils/money-refusal-copy";
import { EDGE_REFUSALS } from "../../apps/api-gateway/src/utils/edge-refusal-copy";

/**
 * Every site, and the sentence it sends.
 *
 * The count is part of the pin: a new refusal is a new line here, so the ban below cannot be
 * widened away by adding a sentence nobody looked at.
 */
const SITES: { site: string; sentence: string }[] = [
  { site: "withdrawals.ts - a request stopped because the shop's history cannot be read in full", sentence: "We cannot work out how much you can ask for right now: part of this shop's payment history cannot be read yet, and we will not quote a figure we cannot stand behind. Nothing was requested and nothing was changed. This is ours to repair, and the amount will be available once it is." },
  { site: "checkout.ts and payment.ts - the checkout was started by a different account", sentence: "This checkout was started from a different account, so it cannot be used here. Nothing was charged from this page. Sign in with the account you started it with." },
  { site: "withdrawals.ts - a repeated request from this shop that asks for something different", sentence: "This did not go through: it repeats an earlier withdrawal you asked for, but with a different amount or destination. Nothing new was created and nothing was changed. Start the request again from this page." },
  { site: "withdrawals.ts - another shop's request is holding the id this one sent", sentence: "This request was not created and nothing was changed. Start it again from this page." },
  { site: "checkout.ts and payment.ts - the request carried no checkout to act on", sentence: "We could not tell which checkout this was, so nothing was charged and no order was placed. Go back to your cart and start the checkout again." },
  { site: "payment.ts - the same on the route that reports whether a payment went through", sentence: "We could not tell which checkout this is, so this page cannot confirm whether your payment went through. Check your orders, where the order shows whether it did. If that does not make it clear, use the contact page and tell us when you paid." },
  { site: "withdrawals.ts - another request from this shop is in flight", sentence: "Another withdrawal from this shop is in progress right now, so this one was not started and nothing was changed. Try again in a moment." },
  { site: "cases.ts - a buyer's report met another change to the order at the same moment", sentence: "Something else changed this order while your report was on its way, so the report was not filed and nothing was changed. Send it again, and add the photos again if you attached any." },
  { site: "orders.ts - the delivery-step update arrived without the order or the step", sentence: "We could not tell which order or which step this was for, so nothing was changed. Open the order again and set the step." },
  { site: "checkout.ts - the checkout has no order waiting to be placed", sentence: "There is no order waiting to be placed for this checkout, so this click placed nothing and nothing was charged. If you have already placed it, it is on your orders page. Otherwise start again from your cart." },
  { site: "withdrawals.ts - the account has no shop, on the route that asks for money", sentence: "We could not find a shop on this account, so nothing was requested. Finish setting up your shop, or sign in with the account that sells." },
  { site: "withdrawals.ts, wallet.ts, analytics.ts, cases.ts, orders.ts, payout-destinations.ts, seller-payments.ts - the account has no shop, on a read", sentence: "We could not find a shop on this account, so there is nothing to show here. Finish setting up your shop, or sign in with the account that sells." },
  { site: "withdrawals.ts and orders.ts - the same, where a request or a cancellation was being made", sentence: "We could not find a shop on this account, so this request was not cancelled and nothing was changed. Finish setting up your shop, or sign in with the account that sells." },
  { site: "payout-destinations.ts - the same, where a destination was being saved", sentence: "We could not find a shop on this account, so nothing was saved. Finish setting up your shop, or sign in with the account that sells." },
  { site: "payout-destinations.ts - the same, where a destination was being removed", sentence: "We could not find a shop on this account, so nothing was removed. Finish setting up your shop, or sign in with the account that sells." },
  { site: "cases.ts - the same, where a seller was answering a help request", sentence: "We could not find a shop on this account, so your answer was not sent. Finish setting up your shop, or sign in with the account that sells." },
  { site: "checkout.ts and orders.ts - the order being read is on a different account", sentence: "This order is on a different account, so there is nothing to show here. Sign in with the account you placed it with." },
  { site: "checkout.ts - an operator reached the order's WhatsApp link, which belongs to the buyer and the shop", sentence: "This link belongs to the buyer and the shop on the order, so there is nothing to show here." },
  { site: "orders.ts - the same, where the caller asked to cancel it", sentence: "This order is on a different account, so it was not cancelled and nothing was changed. Sign in with the account you placed it with." },
  { site: "checkout.ts and orders.ts - the order is not the seller's own shop's, on a read", sentence: "This order is not from your shop, so there is nothing to show here. If you sell under more than one account, sign in with the one that sold it." },
  { site: "orders.ts - the same, where a delivery step was being moved or an order cancelled", sentence: "This order is not from your shop, so nothing was changed. If you sell under more than one account, sign in with the one that sold it." },
  { site: "orders.ts - the account's role is none of buyer, seller or operator, on a read", sentence: "We could not tell what kind of account this is, so there is nothing to show here." },
  { site: "orders.ts - the same, where something was being changed", sentence: "We could not tell what kind of account this is, so nothing was changed." },
  { site: "orders.ts - a buyer reached the uncollected-COD close, which is the shop's step", sentence: "This step belongs to the shop, so nothing was changed. If something is wrong with the delivery, open a case from your order." },
  { site: "orders.ts and reconciliation.ts - an operator-only action reached without an operator account", sentence: "Only an operator account can do this, so nothing was changed. Sign in with one." },
  { site: "withdrawals.ts - the cancel route arrived without a request to cancel", sentence: "We could not tell which request this was, so nothing was changed. Open the request from the list and try again." },
  { site: "orders.ts - the earning a delivery reversal removes changed under it", sentence: "Something else changed the seller's money for this delivery while the step was being undone, so the step was left as it was and nothing was changed. Open the order again and check the delivery step." },
  { site: "orders.ts - a delivery reversal on an order that names no shop", sentence: "We could not find the shop this order belongs to, so the delivery step was left as it was and nothing was changed. This is ours to repair, and the step can be undone once the order names its shop." },
  { site: "reconciliation.ts - the lost-chargeback close met another change to the order at the same moment", sentence: "Another change to this order was saved at the same moment as this close, so nothing was changed by this click and the loss is not recorded by it. Open the order again: if the loss is on it, the other change recorded it and there is nothing left to do; if it is not, close it again." },
  { site: "checkout.ts - a cash-on-delivery order for a shop that delivers with its own courier", sentence: "This shop delivers its own orders, so cash on delivery is not available for it. Nothing was charged and nothing was placed. Pay online to order from this shop." },
];

/**
 * The sentences the gateway writes itself.
 *
 * They are not in `MONEY_REFUSALS` because they are sent from another app, and the module that
 * holds them lives where the gateway can import it without reaching into the order service. The
 * ban below covers them too: a ban that stopped at the module would be one a gateway sentence
 * could walk around, and the gateway is exactly where a body that fails to parse on a money
 * route lands.
 */
const EDGE_SITES: { site: string; sentence: string }[] = [
  { site: "main.ts - the request body could not be parsed", sentence: "We could not read this request, so nothing was done with it. Try that again." },
  { site: "main.ts - the request body was over the parser's limit", sentence: "This request was too large, so none of it was acted on. If you attached a file, send a smaller one and try again." },
  { site: "main.ts - an error the gateway did not expect", sentence: "Something went wrong on our side before this request went anywhere, so nothing was done with it. Try again in a moment." },
];

/**
 * The vocabulary that made these read as a machine talking.
 *
 * A seller has never seen a ledger, a row, a request id, a session id or a write lock, and
 * "Forbidden" and "Internal" are words for a log rather than for a person. Matched
 * case-insensitively and as whole phrases, because the point is the words a person reads.
 */
const BANNED = [
  "ledger",
  "row(s)",
  "request id",
  "session id",
  "being written",
  "write lock",
  "forbidden",
  "internal",
];

/** What each sentence must say happened to the thing the person asked for. */
const NOTHING_CHANGED = [
  "nothing was requested",
  "nothing was charged",
  "nothing was changed",
  "nothing new was created",
  // A placement and a read need their own clause: "nothing was placed" is the half that stops a
  // buyer retrying a checkout in a panic, and a route that only lists has nothing to change.
  "nothing was placed",
  "nothing to show",
  "nothing was done",
  // The edge's too-large arm says what did not happen to the body rather than to the order, which
  // is the only claim the parser can support: none of it reached a handler.
  "none of it was acted on",
  // The sweep of the deferred sites added clauses that name the thing rather than the change: a
  // destination saved or removed, and an answer that never left. Each is the same property in the
  // person's terms, and the list is where that property is spelled out.
  "nothing was saved",
  "nothing was removed",
  "was not sent",
];

/**
 * The sentences that may not say what did not change, and why this one is the exception.
 *
 * Every other refusal here answers a request that was stopped before it happened, so the half that
 * stops a panic is "nothing was charged". This one answers a read of a payment that may already
 * have gone through: claiming nothing changed would be the false reassurance the sentence exists
 * to avoid. It says what it can - this page cannot confirm - and where the answer is instead.
 */
// Annotated, not inferred: a one-element literal infers the sentence's literal type, and the
// property case below tests `string` membership against it, which does not compile.
const MAY_HAVE_CHANGED: string[] = [MONEY_REFUSALS.checkoutNotIdentifiedOnVerify];

describe("the refusals a money screen sends", () => {
  it("is the set the sites send, not a list kept beside them", () => {
    // Literals on the left, the module on the right. The equality is the pin: a sentence reworded
    // in the module, or one added there without a line here, reds. The table used to reference the
    // same constants, which compared the module to itself and stayed green through any rewording.
    expect(SITES.map((entry) => entry.sentence)).toEqual(MONEY_REFUSAL_SENTENCES);
    // Thirty sentences: the shared ones are shared because the condition is the same, and a
    // copy that drifted apart would be two answers to one question.
    expect(MONEY_REFUSAL_SENTENCES).toHaveLength(30);
    expect(new Set(MONEY_REFUSAL_SENTENCES).size).toBe(30);
  });

  it("names none of our objects", () => {
    for (const { site, sentence } of SITES) {
      const lower = sentence.toLowerCase();
      for (const word of BANNED) {
        expect({ site, word, has: lower.includes(word) }).toEqual({ site, word, has: false });
      }
    }
  });

  it("says what did not change, in every one it is true of", () => {
    for (const { site, sentence } of SITES.filter((entry) => !MAY_HAVE_CHANGED.includes(entry.sentence))) {
      const lower = sentence.toLowerCase();
      expect({ site, said: NOTHING_CHANGED.some((clause) => lower.includes(clause)) }).toEqual({
        site,
        said: true,
      });
    }
  });

  it("points at no support route and promises no person", () => {
    // There is no seller-side support route yet, so a sentence that offers one is a second
    // dead end, and one that promises a person is a promise this path does not keep.
    for (const { sentence } of [...SITES, ...EDGE_SITES]) {
      expect(sentence).not.toMatch(/support|contact us|our team|a person|an agent/i);
    }
  });

  it("sends the reader to a control, not to a reload", () => {
    // The class this holds: an instruction that cannot change the state that produced it. A
    // refusal is answered on a page that has already read what it read, so "reload the page and
    // try again" is either a no-op - the page re-reads the same URL and lands on the same screen,
    // which is exactly what the checkout does with its session id - or a second telling of a
    // control that is already on the screen. Each of these three now names the thing that does
    // something: the cart on the checkout, the action the reader just took on the gateway, and
    // the seller's own panel on the admin repair.
    //
    // Out of this set's reach, and answered in its own module: `CASE_NOTE_UNRECOGNISED_STATUS`
    // in `apps/order-service/src/controllers/order/cases.ts` used to tell a buyer to reload a
    // case whose status this build does not recognise. Nothing notifies anyone on that arm, so
    // the sentence now says the fact, says nothing was written, and names the contact page - a
    // destination the buyer has - instead of promising a person had been told. It is not in
    // `MONEY_REFUSALS` or `EDGE_REFUSALS`, so this ban still does not cover it; widening the ban
    // to the whole tree is a different cut, because the two sets are what a site can be added to
    // without looking.
    for (const { site, sentence } of [...SITES, ...EDGE_SITES]) {
      expect({ site, reload: /reload|refresh the page/i.test(sentence) }).toEqual({
        site,
        reload: false,
      });
    }
  });
});

describe("the refusals the gateway writes itself", () => {
  it("is the set the gateway sends", () => {
    expect(Object.values(EDGE_REFUSALS)).toHaveLength(3);
    expect(EDGE_SITES.map((entry) => entry.sentence)).toEqual(Object.values(EDGE_REFUSALS));
  });

  it("names none of our objects", () => {
    for (const { site, sentence } of EDGE_SITES) {
      const lower = sentence.toLowerCase();
      for (const word of BANNED) {
        expect({ site, word, has: lower.includes(word) }).toEqual({ site, word, has: false });
      }
    }
  });

  it("says what did not change, in every one", () => {
    // No allowance here, and that is a decision rather than an oversight. The catch-all arm was
    // drafted to say it could not tell whether the request went through, which would have needed a
    // named exception; the mounts answer their own upstream failures, so what reaches that arm was
    // thrown before anything was sent, and the sentence can say nothing was done. If cut B finds an
    // arm that genuinely cannot say it, the exception comes back with its reason beside it.
    for (const { site, sentence } of EDGE_SITES) {
      const said = NOTHING_CHANGED.some((clause) => sentence.toLowerCase().includes(clause));
      expect({ site, said }).toEqual({ site, said: true });
    }
  });
});
