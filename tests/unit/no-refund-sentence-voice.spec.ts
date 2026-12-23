// One decision, one sentence. The order page and the case page both describe a
// no_refund decision, and they read the words from the same function so a buyer who
// opens both screens cannot tell two people wrote them.
import fs from "node:fs";
import path from "node:path";
import { NO_REFUND_REASONS, noRefundSentence } from "@packages/utils/refund-copy";
import { caseRefusedLine } from "../../apps/user-ui/src/shared/refund-status";

const PLAIN = "Your case was reviewed and no refund is due on this order.";

describe("the no-refund sentence", () => {
  it("is the plain sentence when the decision recorded no reason", () => {
    expect(noRefundSentence(null)).toBe(PLAIN);
    expect(noRefundSentence(undefined)).toBe(PLAIN);
    expect(noRefundSentence("")).toBe(PLAIN);
  });

  it("is the plain sentence for a reason this build does not know", () => {
    // A row written by a later build must not read as half a sentence here.
    expect(noRefundSentence("seller_answered")).toBe(PLAIN);
  });

  it("appends the reason's clause, and only that clause", () => {
    expect(noRefundSentence("outside_policy")).toBe(
      "Your case was reviewed and no refund is due on this order: this order is not covered by the return policy it was sold under."
    );
    expect(noRefundSentence("claim_not_supported")).toBe(
      "Your case was reviewed and no refund is due on this order: what the case said could not be shown for this order."
    );
    expect(noRefundSentence("already_made_whole")).toBe(
      "Your case was reviewed and no refund is due on this order: this order has already been put right."
    );
  });

  it("is the same sentence the order page renders, for every reason there is", () => {
    const decided = (reasonCode: string | null) => ({
      caseDecision: { outcome: "no_refund", decidedAt: "2026-12-03T10:00:00.000Z", reasonCode },
    });
    expect(caseRefusedLine(decided(null))).toBe(noRefundSentence(null));
    for (const reason of NO_REFUND_REASONS) {
      expect(caseRefusedLine(decided(reason))).toBe(noRefundSentence(reason));
    }
  });

  it("is read from the shared module by the closed-case copy, not written again there", () => {
    // The page's sentences moved into packages/utils/case-closed-sentence.ts when a closed row
    // stopped meaning a decided one; the sentence is still built from the one function rather than
    // from a string of its own, and the check follows it rather than the file it used to live in.
    const copy = fs.readFileSync(path.resolve(__dirname, "../../packages/utils/case-closed-sentence.ts"), "utf8");
    const page = fs.readFileSync(
      path.resolve(__dirname, "../../apps/user-ui/src/app/(routes)/order/[orderId]/case/page.tsx"),
      "utf8"
    );
    // The older sentence this page used for the same decision.
    expect(page).not.toContain("The decision is that no refund is owed");
    expect(copy).not.toContain("The decision is that no refund is owed");
    // And it builds the answer from the one function rather than its own string.
    expect(copy).toContain("noRefundSentence(reasonCode)");
    expect(copy).not.toContain(PLAIN);
    // The page itself no longer carries the sentence at all.
    expect(page).not.toContain("noRefundSentence");
    expect(page).not.toContain(PLAIN);
  });
});
