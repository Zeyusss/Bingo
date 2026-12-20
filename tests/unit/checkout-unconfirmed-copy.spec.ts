// One state, two files: the server refuses a verification request that carried no checkout, and the
// page shows its own sentence when its URL carries no session id. They describe the same thing to
// the same person, so they are held equal here rather than left to drift apart in two directories.
import fs from "node:fs";
import path from "node:path";
import { CHECKOUT_UNCONFIRMED } from "../../apps/user-ui/src/utils/checkout-unconfirmed-copy";
import { MONEY_REFUSALS } from "../../apps/order-service/src/utils/money-refusal-copy";

const PAGE = path.join(__dirname, "../../apps/user-ui/src/app/(routes)/checkout/CheckoutClient.tsx");

describe("the sentence for a checkout this page cannot identify", () => {
  it("is the same sentence on the page and on the server", () => {
    expect(MONEY_REFUSALS.checkoutNotIdentifiedOnVerify).toBe(CHECKOUT_UNCONFIRMED);
  });

  it("does not claim nothing changed, because the payment may have gone through", () => {
    // The state is a read of a payment, not a stopped request. "Nothing was changed" would be a
    // false reassurance about money, which is the one thing this sentence may not do.
    expect(CHECKOUT_UNCONFIRMED).not.toMatch(/nothing (was|has been) changed/i);
    expect(CHECKOUT_UNCONFIRMED).not.toMatch(/nothing was charged/i);
    expect(CHECKOUT_UNCONFIRMED).toMatch(/cannot confirm whether your payment went through/i);
  });

  it("sends the buyer to the two places that can answer, and both exist", () => {
    expect(CHECKOUT_UNCONFIRMED).toContain("Check your orders");
    expect(CHECKOUT_UNCONFIRMED).toContain("contact page");
    // Named routes, not promises: the orders list is the profile's own tab and the contact page is
    // a page in this app that posts to /api/contact. A sentence naming a page we do not render is
    // the defect this whole class of work exists to stop.
    const profile = fs.readFileSync(path.join(__dirname, "../../apps/user-ui/src/app/(routes)/profile/page.tsx"), "utf8");
    expect(profile).toContain("My Orders");
    expect(fs.existsSync(path.join(__dirname, "../../apps/user-ui/src/app/(routes)/contact/page.tsx"))).toBe(true);
  });

  it("is what the page's own branch shows when the URL carries no session id", () => {
    const source = fs.readFileSync(PAGE, "utf8");
    // The branch the buyer actually reaches. It used to set "Invalid session. Please try again."
    // and never call the API, so the server's sentence for this state was never the one they saw.
    expect(source).toMatch(/if\(!sessionId\)\{[\s\S]{0,80}setUnconfirmed\(true\)/);
    expect(source).not.toContain("Invalid session. Please try again.");
    expect(source).toContain("{CHECKOUT_UNCONFIRMED}");
  });
});
