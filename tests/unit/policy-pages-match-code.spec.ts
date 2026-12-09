// The policy pages state rules the code enforces. Each case here pins one sentence
// that was wrong about the code, so a rewrite that brings the old promise back
// fails here instead of being found by a buyer. The page text is read as source on
// purpose: the pages are client components, and what matters is the words printed.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { CASE_WINDOW_DAYS, DECISION_OUTCOMES } from "../../apps/order-service/src/utils/case-rules";
import { CHECKOUT_PAYMENT_METHODS } from "../../packages/utils/payment-method";

const dir = join(__dirname, "../../apps/user-ui/src/app/(routes)/policies");
const page = (name: string) => readFileSync(join(dir, name, "page.tsx"), "utf8");
const buyer = page("buyer-policy");
const cases = page("cases");
const sellers = page("purchies");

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

  it("lists the payment methods checkout takes, from the same list the cart panel reads", () => {
    expect(CHECKOUT_PAYMENT_METHODS.map((method) => method.id)).toEqual(["card", "cash"]);
    expect(buyer).toContain("CHECKOUT_PAYMENT_METHODS");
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

  it("states the one case window the code enforces, in both places, and no longer one", () => {
    expect(CASE_WINDOW_DAYS).toBe(30);
    const window = `${CASE_WINDOW_DAYS} days after the order’s estimated delivery date`;
    expect(cases).toContain(window);
    expect(buyer).toContain(window);
    expect(buyer).not.toMatch(/180[ -]day/);
  });
});
