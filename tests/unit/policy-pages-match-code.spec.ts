// The policy pages state rules the code enforces. Each case here pins one sentence
// that was wrong about the code, so a rewrite that brings the old promise back
// fails here instead of being found by a buyer. The page text is read as source on
// purpose: the pages are client components, and what matters is the words printed.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { CASE_WINDOW_DAYS, DECISION_OUTCOMES } from "../../apps/order-service/src/utils/case-rules";
import { REFUND_LIMIT_DAYS } from "../../packages/utils/return-window";
import { checkoutPaymentMethods } from "../../packages/utils/payment-method";

const dir = join(__dirname, "../../apps/user-ui/src/app/(routes)/policies");
const page = (name: string) => readFileSync(join(dir, name, "page.tsx"), "utf8");
// Row 325: the buyer policy route is a server wrapper now (it reads the deploy's cash switch), so
// the prose this file asserts against lives in the client body beside it. The subject of these
// cases is what the page states to a buyer, not which file holds the default export, so the read
// follows the statement rather than the route file.
const buyer = readFileSync(join(dir, "buyer-policy", "BuyerPolicyClient.tsx"), "utf8");
const cases = page("cases");
const sellers = page("seller-policy");

describe("policy pages match what the code does", () => {
  it("does not promise coverage with no protection state behind it", () => {
    expect(sellers).not.toMatch(/automatically covered/i);
  });

  it("states that COD orders may qualify for cases without promising a refund", () => {
    expect(buyer).toContain("Cash on delivery orders may qualify for a case, subject to the same eligibility rules.");
    expect(buyer).not.toContain("Cash on delivery orders are covered.");
    // The eligibility rule has no payment-method exclusion; case outcomes are
    // separately decided and can be a partial refund, no refund, or replacement.
    expect([...DECISION_OUTCOMES]).toEqual(expect.arrayContaining([
      "full_refund", "partial_refund", "no_refund", "replacement",
    ]));
  });

  it("keeps the COD rule in the prose under the exclusions list, not in the list", () => {
    // The list now sits under a real heading, which made the COD sentence read as
    // one more exclusion. It is not one: it says COD orders qualify under the same
    // eligibility rules. So the list is checked as a region, and the paragraph
    // after it is checked for both sentences byte for byte.
    const listStart = buyer.indexOf('<ul className="mt-4', buyer.indexOf("Unless required by law"));
    const listEnd = buyer.indexOf("</ul>", listStart);
    expect(listStart).toBeGreaterThan(-1);
    const exclusions = buyer.slice(listStart, listEnd);
    expect(exclusions).not.toContain("Cash on delivery orders may qualify");
    expect(exclusions).not.toContain("Wherever a qualifying case is escalated");
    expect(exclusions).toContain("<li>Disputes covered by local warranty or return laws applicable to a seller or their product.</li>");
    // The item ends at one full stop, like the six above it: the run-on left the
    // last bullet open and then carried on inside it.
    expect(exclusions).not.toMatch(/their product\s*\n/);

    const paragraphStart = buyer.indexOf('<p className="text-gray-500  ml-2 mt-4">', listEnd);
    expect(paragraphStart).toBeGreaterThan(listEnd);
    expect(paragraphStart).toBeLessThan(buyer.indexOf("Requesting a Cancellation"));
    const paragraphEnd = buyer.indexOf("</p>", paragraphStart);
    expect(buyer.slice(paragraphStart, paragraphEnd)).toBe(
      '<p className="text-gray-500  ml-2 mt-4">Cash on delivery orders may qualify for a case, subject to the same eligibility rules. Wherever a qualifying case is escalated for Bingo\u2019s review, we will evaluate the claim to the best of our ability. Please be prepared to supply additional documentation if requested.'
    );
  });

  it("lists the payment methods checkout takes, from the same list the cart panel reads", () => {
    expect(checkoutPaymentMethods(true, true).map((method) => method.id)).toEqual(["card", "cash"]);
    // The page names the list the deploy builds, not a constant: with cash off the sentence names
    // the card alone, which is what the same list gives the panel and the footer.
    //
    // Asserted as the list the sentence is built from, not as the call's spelling. Row 3403 made the
    // call two arguments, and a case pinning `checkoutPaymentMethods(cashEnabled)` red a correct cut
    // over a comma - the page agreeing with the code is the claim, not how the call is written.
    expect(buyer).toContain('{checkoutMethods.map((method) => method.label).join(" or ")}');
    // Neither label is written into the page: the sentence is built from the list, so a deploy that
    // takes one method cannot print the other. ("Cash on delivery" does appear in the policy's own
    // case paragraph, which is why the labels are checked as the method's label and not the words.)
    expect(buyer).not.toContain("Card payment (Stripe)");
    expect(buyer).not.toContain('label: "Cash on delivery"');
    for (const gone of ["PayPal", "Apple Pay", "Google Pay", "Vodafone", "bank transfer", "authorize a payment with"]) {
      expect(buyer).not.toContain(gone);
    }
  });

  it("does not say only sellers may cancel, since a buyer can cancel a paid order", () => {
    expect(buyer).not.toMatch(/only sellers may cancel/i);
    expect(buyer).toMatch(/buyer can cancel a paid order/i);
    // The server refuses from Packed, one step before shipping
    // (NON_CANCELLABLE_DELIVERY_STATUSES in packages/utils/delivery-status.ts), so the
    // page must not name a later step as where the buyer's window ends.
    expect(buyer).toMatch(/until the seller packs it/);
    expect(buyer).not.toMatch(/until the seller starts shipping/);
  });

  it("does not send a buyer to the seller for a cancellation nobody can perform after packing", () => {
    // Past Packed the buyer's route refuses and so does the admin's, because both run the
    // same body and the same guard (isCancellableDeliveryStatus, orders.ts:5474), and the
    // seller service has no cancel route at all. "Ask a seller to cancel" named an action
    // no one on the other end could take.
    expect(buyer).not.toMatch(/ask a seller to cancel/i);
    expect(buyer).toMatch(/Once the seller has packed the order, it can no longer be cancelled/);
    expect(buyer).toMatch(/open a case/);
  });

  it("does not say a buyer will receive a full refund, since a decision has four outcomes", () => {
    expect([...DECISION_OUTCOMES].sort()).toEqual(
      ["full_refund", "no_refund", "partial_refund", "replacement"],
    );
    expect(cases).not.toMatch(/will receive a full refund/i);
    for (const text of [cases, buyer]) {
      expect(text).toMatch(/full refund, a partial refund, no refund, or a replacement/);
    }
  });

  it("renders the ineligible-transactions heading as a heading, not as the tail of a sentence", () => {
    // The words were the last line of the paragraph above them, so they rendered as running
    // text after "...at Bingo's discretion." and the list of exclusions below had no heading
    // at all. The paragraph keeps its own last sentence; only the heading moves out.
    expect(buyer).not.toMatch(/Ineligible Transactions\s*<\/p>/);
    expect(buyer).toMatch(/<h3[^>]*>Ineligible Transactions<\/h3>/);
    expect(buyer).toMatch(/program exclusion at Bingo\u2019s discretion\./);
  });

  it("ends the ineligible-transactions bullet at one full stop", () => {
    expect(buyer).toContain("<li>Items that are returned without a return agreement.</li>");
    expect(buyer).not.toMatch(/return agreement\.\./);
  });

  it("states the case window the code enforces - both clocks and the ceiling - in both places", () => {
    expect(CASE_WINDOW_DAYS).toBe(30);
    expect(REFUND_LIMIT_DAYS).toBe(180);
    // The window is the later of the estimate plus 30 days and the arrival plus
    // the product's own return window, capped at the refund limit
    // (apps/order-service/src/utils/case-rules.ts:265-297). The pages used to
    // state one clock and the earlier date, which told a buyer whose parcel
    // arrived late that their right had expired while the route still took the
    // case. Both pages now name both clocks and the ceiling, and take the two
    // numbers from the constants: a retyped 30 is how the last version drifted.
    for (const [name, text] of [["cases", cases], ["buyer", buyer]] as const) {
      expect([name, text.includes("{CASE_WINDOW_DAYS}")]).toEqual([name, true]);
      expect([name, text.includes("{REFUND_LIMIT_DAYS}")]).toEqual([name, true]);
      expect([name, /within 30 days after the order/.test(text)]).toEqual([name, false]);
      expect([name, /30 days after the order’s estimated delivery date\. After that/.test(text)]).toEqual([name, false]);
    }
  });
});
