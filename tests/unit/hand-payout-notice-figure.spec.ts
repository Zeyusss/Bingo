// The bell and the order page describe one hand payout. They already shared the formatter, the
// state and the sentence around it, and the notice still printed "100.00 EGP EGP" because a
// literal " EGP" was spliced onto a figure that already ends with the currency. Sharing a
// formatter is not the same as using it once, which is the part worth pinning: the next sentence
// built around a formatted figure can make the same mistake.
import { handPayoutRecordedCopy } from "../../apps/order-service/src/utils/buyer-refund-copy";
import { refundedAmountSentence } from "@packages/utils/refund-copy";
import { formatEgp } from "@packages/utils/currency";

const AMOUNT_MINOR = 10000; // 100.00 EGP, the figure the live drive showed doubled

describe("the hand-payout notice prints the payout's figure once", () => {
  const notice = handPayoutRecordedCopy({ amountMinor: AMOUNT_MINOR });

  it("carries the same figure the order page prints, not a second currency beside it", () => {
    // The page's own line for this state, built the way the page builds it.
    const pageFigure = formatEgp(AMOUNT_MINOR / 100);
    expect(refundedAmountSentence(pageFigure)).toBe("100.00 EGP has been refunded.");

    expect(notice.message).toContain(`A refund of ${pageFigure} was agreed for this order`);
    // The defect itself: two currencies, whatever the formatter later returns.
    expect(notice.message).not.toMatch(/EGP\s+EGP/);
    expect(notice.message.match(/EGP/g) ?? []).toHaveLength(1);
  });

  it("keeps the rest of the notice it was sent with", () => {
    // The fix is one literal; the title and the paid-back clause are not part of it.
    expect(notice.title).toBeTruthy();
    expect(notice.title).toBe("Your refund was handed back");
    expect(notice.message).toContain(
      "Our team has paid this refund back to you, rather than through your payment method.",
    );
  });
});
