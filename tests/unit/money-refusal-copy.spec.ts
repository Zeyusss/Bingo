// The words a money screen refuses in, held to one rule.
//
// The sentences themselves are pinned where they are sent: each site's own case asserts the
// whole string the handler answers with (withdrawals.ts, checkout.ts, payment.ts, orders.ts).
// What this file holds is the rule those cases cannot see one at a time - that none of them
// is written in our objects' names, that each says what did not change, and that none of them
// points at a support route or a person who does not exist.
//
// The list comes from the module the handlers send from, so a sentence added there is covered
// by these cases the moment it is written, and a site added to the table below without a
// sentence in the module (or the other way round) fails.
import {
  MONEY_REFUSALS,
  MONEY_REFUSAL_SENTENCES,
} from "../../apps/order-service/src/utils/money-refusal-copy";
import { EDGE_REFUSALS } from "../../apps/api-gateway/src/utils/edge-refusal-copy";

/**
 * Every site, and the sentence it sends.
 *
 * The count is part of the pin: a new refusal is a new line here, so the ban below cannot be
 * widened away by adding a sentence nobody looked at.
 */
const SITES: { site: string; sentence: string }[] = [
  { site: "withdrawals.ts - a request stopped because the shop's history cannot be read in full", sentence: MONEY_REFUSALS.historyUnreadable },
  { site: "checkout.ts and payment.ts - the checkout was started by a different account", sentence: MONEY_REFUSALS.checkoutOtherAccount },
  { site: "withdrawals.ts - a repeated request from this shop that asks for something different", sentence: MONEY_REFUSALS.requestRepeatsAnother },
  { site: "withdrawals.ts - another shop's request is holding the id this one sent", sentence: MONEY_REFUSALS.requestKeyHeldElsewhere },
  { site: "checkout.ts and payment.ts - the request carried no checkout to act on", sentence: MONEY_REFUSALS.checkoutNotIdentified },
  { site: "payment.ts - the same on the route that reports whether a payment went through", sentence: MONEY_REFUSALS.checkoutNotIdentifiedOnVerify },
  { site: "withdrawals.ts - another request from this shop is in flight", sentence: MONEY_REFUSALS.withdrawalInProgress },
  { site: "cases.ts - a buyer's report met another change to the order at the same moment", sentence: MONEY_REFUSALS.problemReportRacedAnotherChange },
  { site: "orders.ts - the delivery-step update arrived without the order or the step", sentence: MONEY_REFUSALS.deliveryStepNotIdentified },
  { site: "checkout.ts - the checkout has no order waiting to be placed", sentence: MONEY_REFUSALS.checkoutNoOrderToPlace },
  { site: "withdrawals.ts - the account has no shop, on the route that asks for money", sentence: MONEY_REFUSALS.withdrawalNoShopOnRequest },
  { site: "withdrawals.ts - the same on the route that lists them", sentence: MONEY_REFUSALS.withdrawalNoShopOnRead },
  { site: "withdrawals.ts - the same on the route that cancels one", sentence: MONEY_REFUSALS.withdrawalNoShopOnCancel },
  { site: "withdrawals.ts - the cancel route arrived without a request to cancel", sentence: MONEY_REFUSALS.withdrawalRequestNotNamed },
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
  { site: "main.ts - the request body could not be parsed", sentence: EDGE_REFUSALS.bodyUnreadable },
  { site: "main.ts - the request body was over the parser's limit", sentence: EDGE_REFUSALS.bodyTooLarge },
  { site: "main.ts - an error the gateway did not expect", sentence: EDGE_REFUSALS.unhandled },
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
];

describe("the refusals a money screen sends", () => {
  it("is the set the sites send, not a list kept beside them", () => {
    expect(SITES.map((entry) => entry.sentence)).toEqual(MONEY_REFUSAL_SENTENCES);
    // Fourteen sentences for nineteen call sites: the shared ones are shared because the condition
    // is the same, and a copy that drifted apart would be two answers to one question.
    expect(MONEY_REFUSAL_SENTENCES).toHaveLength(14);
    expect(new Set(MONEY_REFUSAL_SENTENCES).size).toBe(14);
  });

  it("names none of our objects", () => {
    for (const { site, sentence } of SITES) {
      const lower = sentence.toLowerCase();
      for (const word of BANNED) {
        expect({ site, word, has: lower.includes(word) }).toEqual({ site, word, has: false });
      }
    }
  });

  it("says what did not change, in every one", () => {
    for (const { site, sentence } of SITES) {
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
