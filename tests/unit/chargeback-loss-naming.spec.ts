// One fact, one name, on the three surfaces that print a lost chargeback.
//
// The defect these cases pin: the reconciliation panel promised "this figure is what will be recorded"
// over the number the operator typed, which is what the BANK took, while the row records the SHOP'S
// LOSS - 380.00 typed and 28.31 recorded on the order this was found on. The seller's payments page
// carried a third confusion: a pill called "Chargeback losses" over a revenue effect summed from the
// orders the filter matched, beside a wallet that had really debited a different figure.
import {
  chargebackBankMinorOf,
  chargebackBankTookLine,
  chargebackPanelAmountSentence,
  chargebackRevenueEffectLine,
  chargebackShopLossLine,
  chargebackWalletTakenLine,
} from "@packages/utils/chargeback-close-copy";

jest.mock("@packages/utils/currency", () => ({
  formatEgp: (value: number) => `${value} EGP`,
}));

describe("the panel's line before the press", () => {
  it("names the typed figure as the bank's and the record as the shop's loss", () => {
    const sentence = chargebackPanelAmountSentence("380.00");

    // The typed figure is what it is, and it is named as the bank's.
    expect(sentence).toContain("This is what the bank took: 380.00 EGP.");
    // What the press writes is the shop's loss, and the sentence says the cap is the shop's earning -
    // the row carries no earning, so a sentence naming a number here would be inventing one.
    expect(sentence).toContain("What the order records is the shop's loss");
    expect(sentence).toContain("up to what the shop earned on this order");
    expect(sentence).toContain("can be less than this figure");
    // And it never claims the typed figure is what gets recorded, which was the defect.
    expect(sentence).not.toContain("what will be recorded");
  });

  it("says the same thing for a figure above and below the shop's earning, because it cannot know which", () => {
    // The panel has no earning on the row, so the two states it cannot tell apart must read the same:
    // a sentence that changed shape with the figure would be claiming knowledge it does not have.
    expect(chargebackPanelAmountSentence("28.31")).toBe(chargebackPanelAmountSentence("380.00").replace("380.00", "28.31"));
  });
});

describe("the order page's two figures", () => {
  it("names what the bank took and the shop's loss separately", () => {
    const facts = { bankMinor: 38000, shopLossMinor: 2831 };

    expect(chargebackBankTookLine(facts)).toBe("The bank took 380 EGP.");
    expect(chargebackShopLossLine(facts)).toBe("The shop's loss on this order: 28.31 EGP.");
  });

  it("says a figure nobody recorded was not recorded, rather than printing a zero", () => {
    // A close that recorded a loss with no provider amount is a real state, and "0 EGP" over it would
    // be a claim about the buyer's money that nothing on the row holds.
    expect(chargebackBankTookLine({ bankMinor: null, shopLossMinor: 2831 })).toBe(
      "The bank's figure was not recorded on this dispute.",
    );
    expect(chargebackShopLossLine({ bankMinor: 38000, shopLossMinor: null })).toBe(
      "No loss has been recorded on this order.",
    );
  });

  it("takes the bank's figure from the dispute row, a person's record winning over the provider's", () => {
    expect(chargebackBankMinorOf({ lostMinor: 38000, providerAmountMinor: 39000 })).toBe(38000);
    expect(chargebackBankMinorOf({ lostMinor: null, providerAmountMinor: 39000 })).toBe(39000);
    expect(chargebackBankMinorOf({ lostMinor: null, providerAmountMinor: null })).toBeNull();
    expect(chargebackBankMinorOf(null)).toBeNull();
  });
});

describe("the seller's two figures", () => {
  it("names what was taken from the wallet as the wallet's own figure", () => {
    expect(chargebackWalletTakenLine(386038)).toBe(
      "Taken from your wallet by chargebacks: 3860.38 EGP.",
    );
  });

  it("names the pill as a revenue effect, not money taken", () => {
    // The pill is `refunded - reported` summed over the orders the page matched. A row whose fold
    // revenue is already zero contributes nothing to it, which is why it can read 306.00 beside a
    // wallet that states 3,860.38 and be right about both.
    const line = chargebackRevenueEffectLine(306);

    expect(line).toContain("Chargeback losses on these orders");
    expect(line).toContain("a revenue effect, not money taken");
    expect(line).toContain("306 EGP");
  });

  it("never lets the two seller figures share a name", () => {
    // The whole defect in one assertion: the wallet's figure and the revenue effect must not be able
    // to be read as the same quantity.
    const taken = chargebackWalletTakenLine(386038);
    const effect = chargebackRevenueEffectLine(306);

    expect(taken).not.toContain("Chargeback losses on these orders");
    expect(effect).not.toContain("Taken from your wallet");
  });
});
