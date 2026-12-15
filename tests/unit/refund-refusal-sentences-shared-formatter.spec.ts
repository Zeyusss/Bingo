// Two sentences that print money, both built with a local division and a flat spelling:
// the buyer's cash-refund sentence ("450.00 EGP was handed back...") and the admin's refund
// refusal ("This order has 450.00 EGP left to refund...", "...already has 450.00 EGP
// recorded as refunded"). The rest of the site prints through formatEgp, so a five-figure
// amount read as 123456.78 here and 123,456.78 everywhere else.
//
// These pin the sentences themselves - a person reads a sentence, not a number - and pin the
// flat five-digit spelling as absent rather than pinning one figure.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import { formatEgp } from "@packages/utils/currency";
import { refundedMinorRefusal } from "../../apps/order-service/src/utils/order-refund-record";
import { buyerRefundCopy } from "../../apps/order-service/src/utils/buyer-refund-copy";

describe("the refund refusal sentences print money the way the site does", () => {
  it("groups what is left to refund", () => {
    expect(refundedMinorRefusal({ reason: "amount_above_total", remaining: 12345678 })).toBe(
      "This order has 123,456.78 EGP left to refund, so a partial refund cannot be more than that.",
    );
  });

  it("groups what was already recorded", () => {
    expect(refundedMinorRefusal({ reason: "already_recorded", alreadyRefunded: 12345678 })).toBe(
      "This order already has 123,456.78 EGP recorded as refunded.",
    );
  });

  it("matches the shared formatter's own output for the same figure", () => {
    const sentence = refundedMinorRefusal({ reason: "amount_above_total", remaining: 12345678 });
    expect(sentence).toContain(formatEgp(12345678 / 100));
    expect(formatEgp(12345678 / 100)).toBe("123,456.78 EGP");
  });

  it("has no flat five-digit figure left in any of its arms", () => {
    for (const sentence of [
      refundedMinorRefusal({ reason: "amount_above_total", remaining: 12345678 }),
      refundedMinorRefusal({ reason: "already_recorded", alreadyRefunded: 12345678 }),
      refundedMinorRefusal({ reason: "nothing_left" }),
      refundedMinorRefusal({ reason: "conflict" }),
    ]) {
      expect(sentence).not.toMatch(/\d{5,}\.\d{2}/);
    }
  });
});

describe("the buyer's cash-refund sentence prints money the way the site does", () => {
  const cash = (amountMinor: number) =>
    buyerRefundCopy.refunded({ method: "cash", scope: "order", amountMinor, orderId: "order-1" })
      .message;

  it("groups the amount it names", () => {
    const sentence = String(cash(12345678));
    expect(sentence).toContain("123,456.78 EGP was");
    // The flat spelling the local division produced, absent from the sentence a buyer reads.
    expect(sentence).not.toMatch(/\d{5,}\.\d{2}/);
  });

  it("still says the money was paid back, and names no rail", () => {
    // The record holds no rail: `method` answers from how the buyer paid, and the settle route keeps
    // a free-text reference and nothing else, so "in cash" was a guess this sentence cannot make.
    const sentence = String(cash(45000));
    expect(sentence).toContain("450.00 EGP was paid back to you by our team");
    expect(sentence).not.toContain("in cash");
    expect(sentence).not.toContain("statement");
  });
});
