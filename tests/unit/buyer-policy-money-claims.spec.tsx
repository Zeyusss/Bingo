/**
 * @jest-environment jsdom
 */
// Row 4319. The buyer policy is the page a buyer reads to find out what happens to their money,
// and nothing mounted it.
//
// The route is real and reachable - `/policies/buyer-policy` has its own page.tsx, and the policy
// index links to it from POLICY_PAGES, which the footer, the top bar and the mobile sidebar all
// reach. What was missing was a case that RENDERS the component: the one spec that mounts the page
// (`cash-flag-reaches-the-route.spec.tsx`) replaces this component with a mock, and the three that
// name the file read it as text. So every money sentence on the page could be reverted with the
// suite green, which is the hazard the row was filed on.
//
// This mounts the real component, with the deploy's cash switch on and off, and asserts the
// sentences a buyer acts on, in the page's own order.
//
// The two window figures are the part that needed a second pass. Asserting them against the modules'
// real values would not pin what this case claims to pin: a change to a constant moves the page and
// the expectation together, so a page that hard-coded today's 30 stayed green, and only a typed
// figure that differed from today's reddened - which is a mutation that separates because the number
// chosen was different, not because the case can see a typed number. So both modules are mocked with
// figures no sentence on this page carries (7 and 99 for the case window, 13 for the review window),
// and the assertions name those. Each figure is distinct from the others, so each window sentence is
// pinned to its own module: a page that reads the module prints that module's figure and passes, while
// a page that types 30, or 180, or 100 in, or that prints the other window's figure, reds. What this
// still does not do is pin the modules' real values - 30, 180 and 100 are a product decision held in
// `packages/utils`, and a change there is a change of policy rather than a defect this case should
// refuse.
jest.mock("next/navigation", () => ({
  usePathname: () => "/policies/buyer-policy",
}));

// No figure here is a number any sentence on this page carries, and no two are equal: 7 and 99 for the
// case window, 13 for the review window. Distinct on purpose. Both sentences are adjacent paragraphs
// about how long a buyer has, so with one figure standing for both, exchanging the two constants in
// the page left the suite green - each sentence printed the other window's number and matched. With
// them distinct, a sentence that prints another window's figure reds, which is what the two window
// cases below now pin.
// The rest of each module stays real, because the page's siblings import other members of both and a
// wholesale mock would make this case's environment a different one from the page's.
jest.mock("@packages/utils/return-window", () => ({
  ...jest.requireActual("@packages/utils/return-window"),
  CASE_WINDOW_DAYS: 7,
  REFUND_LIMIT_DAYS: 99,
}));
jest.mock("@packages/utils/review-window", () => ({
  ...jest.requireActual("@packages/utils/review-window"),
  REVIEW_WINDOW_DAYS: 13,
}));

import { render, cleanup } from "@testing-library/react";
import { CardFlagProvider } from "apps/user-ui/src/shared/components/homepage/cash-flag-context";
import BuyerPolicyClient from "../../apps/user-ui/src/app/(routes)/policies/buyer-policy/BuyerPolicyClient";

afterEach(cleanup);

// The page as a buyer reads it: one string, so an assertion is about the words on the page rather
// than about which element the words happen to sit in. The two switches arrive differently - cash is
// a prop from the route's server component, card comes from the layout's provider (row 3403) - and
// both decide the payment sentence, so both are driven here.
const pageText = (cashEnabled: boolean, cardEnabled = true): string => {
  const { container } = render(
    <CardFlagProvider value={cardEnabled}>
      <BuyerPolicyClient cashEnabled={cashEnabled} />
    </CardFlagProvider>,
  );
  return container.textContent ?? "";
};

describe("the buyer policy page, mounted", () => {
  it("names the payment methods this deploy takes, and the flag decides the list", () => {
    // The sentence the route's server component feeds. The labels come from the module that owns
    // them, so a method added there reaches this assertion without a second edit - and a page that
    // stopped reading the flag reds on the cash half.
    // The labels are written out here rather than read from the module: a sentence about money is
    // what this case is for, and a label read from the same source the page reads would pass a page
    // that printed the wrong one.
    // "Cash on delivery" appears elsewhere on the page whatever the flag says - the case system's
    // own paragraph names it - so the assertion is on the payment sentence and not on the phrase.
    const cardOnly = pageText(false);
    expect(cardOnly).toContain("buyers may pay with: Card payment (Stripe).");
    expect(cardOnly).not.toContain("buyers may pay with: Card payment (Stripe) or Cash on delivery.");

    const withCash = pageText(true);
    expect(withCash).toContain("buyers may pay with: Card payment (Stripe) or Cash on delivery.");
    expect(withCash).not.toContain("buyers may pay with: Card payment (Stripe).");

    // The card switch is the other half, and it reaches the same sentence from the provider rather
    // than from the prop. A deploy that turned card off must not be told the page takes it.
    const cashOnly = pageText(true, false);
    expect(cashOnly).toContain("buyers may pay with: Cash on delivery.");
    expect(cashOnly).not.toContain("Card payment (Stripe).");

    const both = pageText(true, true);
    expect(both).toContain("buyers may pay with: Card payment (Stripe) or Cash on delivery.");
  });

  it("says where a refund goes, in the sentence a buyer relies on", () => {
    // The one sentence on the page that says what happens to the money once Bingo decides.
    expect(pageText(false)).toContain(
      "Refunds issued by Bingo go back to your original form of payment.",
    );
  });

  it("names the case window in the figures the module gives it, not figures typed into the page", () => {
    // The figures a buyer plans around, and the ones a copy edit is most likely to leave behind.
    // The two numbers are the mock's (7 and 99), so the page has to be reading the module to print
    // them: the sentence around them is asserted too, because a page that read the module and then
    // dropped the clause would print neither number.
    const text = pageText(false);
    expect(text).toContain("A case can be opened up to 7 days after the order’s estimated delivery date");
    expect(text).toContain("never more than 99 days after you ordered");
  });

  it("says a cancelled paid order is refunded, and names the review window in the module's figure", () => {
    const text = pageText(false);
    expect(text).toContain("A cancelled paid order is refunded.");
    // 13 is the review module's mocked figure: a page that typed 100 in reds here for the same reason
    // the case above does, and a page that printed the case window's 7 in this sentence reds too,
    // because the two figures are not interchangeable.
    expect(text).toContain("You have 13 days from the day it was delivered");
  });
});
