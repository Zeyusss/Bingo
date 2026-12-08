/**
 * Where a seller can be paid, and how much of their balance they can ask for, without a
 * database.
 *
 * The rail sends money to an issuer plus that issuer's identifiers, and it refuses a
 * payout for reasons a screen should have caught first: a wallet number of the wrong
 * length, a bank payout with no bank code, an amount under the channel's minimum, a
 * recipient who has already taken their daily or monthly cap. Each of those is a case
 * here, because the seller reads the answer before the money is asked for rather than
 * after the rail refuses it.
 */
import {
  BANK_ISSUERS,
  COUNTED_TOWARD_CAPS,
  MINIMUM_MINOR_BY_ISSUER,
  PAYOUT_ISSUERS,
  WALLET_CAP_MINOR,
  WALLET_ISSUERS,
  identifierOf,
  isBankIssuer,
  isPayoutIssuer,
  isWalletIssuer,
  payoutMethodRefusal,
  payoutMethodSummary,
  payoutReadinessRefusal,
  settlementForIssuer,
  withdrawalAmountRefusal,
} from "../../packages/utils/seller-withdrawal";

const wallet = {
  issuer: "vodafone",
  holderName: "Zeyad Mohamed",
  label: "My Vodafone",
  msisdn: "01012345678",
};

const bank = {
  issuer: "bank_card",
  holderName: "Zeyad Mohamed",
  label: "CIB account",
  bankCardNumber: "EG380019000500000000263180002",
  bankCode: "0019",
  bankTransactionType: "NEXT_DAY",
};

const post = {
  issuer: "post",
  holderName: "Zeyad Mohamed",
  label: "Post office",
  nationalId: "29810011234567",
};

describe("the seven issuers", () => {
  it("are the rail's own names, split into wallets and banks", () => {
    expect([...PAYOUT_ISSUERS]).toEqual([
      "vodafone",
      "etisalat",
      "orange",
      "bank_wallet",
      "bank_card",
      "instant_bank",
      "post",
    ]);
    expect([...WALLET_ISSUERS]).toEqual(["vodafone", "etisalat", "orange", "bank_wallet"]);
    expect([...BANK_ISSUERS]).toEqual(["bank_card", "instant_bank"]);
    expect(isWalletIssuer("bank_wallet")).toBe(true);
    expect(isWalletIssuer("bank_card")).toBe(false);
    expect(isBankIssuer("instant_bank")).toBe(true);
    expect(isPayoutIssuer("instapay")).toBe(false);
  });
});

describe("a destination has to be complete enough to send to", () => {
  it("accepts a wallet number of 11 digits starting with 0", () => {
    expect(payoutMethodRefusal(wallet)).toBeNull();
  });

  it("refuses a wallet number that is short, or does not start with 0", () => {
    expect(payoutMethodRefusal({ ...wallet, msisdn: "1012345678" })).toBe(
      "Enter the wallet number as 11 digits starting with 0.",
    );
    expect(payoutMethodRefusal({ ...wallet, msisdn: "+201012345678" })).toBe(
      "Enter the wallet number as 11 digits starting with 0.",
    );
  });

  it("accepts a bank payout with an IBAN, a bank code and a transaction type", () => {
    expect(payoutMethodRefusal(bank)).toBeNull();
  });

  it("refuses a bank payout that is missing any of its three identifiers", () => {
    expect(payoutMethodRefusal({ ...bank, bankCardNumber: "1234567890" })).toBe(
      "Enter the account number or IBAN: EG followed by 27 digits.",
    );
    expect(payoutMethodRefusal({ ...bank, bankCode: "" })).toBe("Enter the bank code.");
    expect(payoutMethodRefusal({ ...bank, bankTransactionType: "" })).toBe(
      "Choose the bank payout type.",
    );
  });

  it("accepts a Post payout with a 14-digit national ID", () => {
    expect(payoutMethodRefusal(post)).toBeNull();
    expect(payoutMethodRefusal({ ...post, nationalId: "2981001123456" })).toBe(
      "Enter the 14-digit national ID.",
    );
  });

  it("requires a holder name and a label whatever the issuer", () => {
    expect(payoutMethodRefusal({ ...wallet, holderName: "  " })).toBe(
      "Enter the full name on the account.",
    );
    expect(payoutMethodRefusal({ ...wallet, label: "" })).toBe(
      "Give this destination a name you will recognise.",
    );
    expect(payoutMethodRefusal({ ...wallet, issuer: "instapay" })).toBe(
      "Choose where the money should go.",
    );
  });
});

describe("what a person reads before sending, and what the request keeps", () => {
  it("names the holder and the identifier the money goes to", () => {
    expect(identifierOf(wallet)).toBe("01012345678");
    expect(identifierOf(bank)).toBe("EG380019000500000000263180002");
    expect(identifierOf(post)).toBe("29810011234567");
    expect(payoutMethodSummary(wallet)).toBe("Zeyad Mohamed - vodafone 01012345678");
  });

  it("refuses to pay an archived or unverified destination, in words", () => {
    expect(payoutReadinessRefusal({ verifiedStatus: "verified" })).toBeNull();
    expect(payoutReadinessRefusal({ verifiedStatus: "unverified" })).toBe(
      "This destination is still being verified.",
    );
    expect(payoutReadinessRefusal({ verifiedStatus: "verified", archivedAt: new Date() })).toBe(
      "This destination has been removed. Choose another one.",
    );
    expect(payoutReadinessRefusal({ verifiedStatus: "rejected" })).toBe(
      "This destination could not be verified. Add another one.",
    );
  });
});

describe("each channel promises its own speed", () => {
  it("says a wallet is final on the spot and a card takes working days", () => {
    expect(settlementForIssuer("vodafone").kind).toBe("instant");
    expect(settlementForIssuer("bank_wallet").kind).toBe("instant");
    expect(settlementForIssuer("bank_card")).toEqual({
      kind: "working_days",
      days: 3,
      label: "Arrives within 3 working days",
    });
    expect(settlementForIssuer("instant_bank").kind).toBe("hours");
  });

  it("gives Egypt Post its 2:00 PM cut-off instead of flattening it to a day count", () => {
    // A cut-off is not a duration: before 2:00 PM it is the next business day, after it the
    // channel takes two. Promising "next business day" to an afternoon request would be a
    // speed the rail does not keep.
    expect(settlementForIssuer("post")).toEqual({
      kind: "cutoff",
      cutoffHour: 14,
      label: "Submitted before 2:00 PM: next business day. After 2:00 PM: within 2 business days.",
    });
    expect(settlementForIssuer("post").days).toBeUndefined();
  });
});

describe("the channel's own minimums", () => {
  it("are 1 EGP on wallets, 5 on a card payout or a Post payout, and 112 on instant bank", () => {
    expect(MINIMUM_MINOR_BY_ISSUER.vodafone).toBe(100);
    expect(MINIMUM_MINOR_BY_ISSUER.bank_wallet).toBe(100);
    expect(MINIMUM_MINOR_BY_ISSUER.bank_card).toBe(500);
    expect(MINIMUM_MINOR_BY_ISSUER.post).toBe(500);
    expect(MINIMUM_MINOR_BY_ISSUER.instant_bank).toBe(11200);
    // Every issuer has a figure, so no channel falls through a missing minimum.
    for (const issuer of PAYOUT_ISSUERS) expect(MINIMUM_MINOR_BY_ISSUER[issuer]).toBeGreaterThan(0);
  });

  it("refuse an amount below them, with the figure in the message", () => {
    expect(
      withdrawalAmountRefusal({ issuer: "instant_bank", amountMinor: 11199 }),
    ).toBe("The smallest payout on this channel is 112.00 EGP.");
    expect(withdrawalAmountRefusal({ issuer: "instant_bank", amountMinor: 11200 })).toBeNull();
    expect(withdrawalAmountRefusal({ issuer: "bank_card", amountMinor: 499 })).toBe(
      "The smallest payout on this channel is 5.00 EGP.",
    );
    expect(withdrawalAmountRefusal({ issuer: "bank_card", amountMinor: 500 })).toBeNull();
    expect(withdrawalAmountRefusal({ issuer: "orange", amountMinor: 99 })).toBe(
      "The smallest payout on this channel is 1.00 EGP.",
    );
    expect(withdrawalAmountRefusal({ issuer: "post", amountMinor: 499 })).toBe(
      "The smallest payout on this channel is 5.00 EGP.",
    );
  });
});

describe("the wallet caps, which are per recipient and not per shop", () => {
  it("caps one payout at 60,000 EGP", () => {
    expect(WALLET_CAP_MINOR.perTransaction).toBe(6_000_000);
    expect(withdrawalAmountRefusal({ issuer: "vodafone", amountMinor: 6_000_001 })).toBe(
      "A wallet payout is capped at 60000.00 EGP.",
    );
    expect(withdrawalAmountRefusal({ issuer: "vodafone", amountMinor: 6_000_000 })).toBeNull();
  });

  it("counts what the recipient has already taken today", () => {
    expect(
      withdrawalAmountRefusal({
        issuer: "etisalat",
        amountMinor: 100,
        sentTodayMinor: 5_999_950,
      }),
    ).toBe(
      "This wallet has taken 59999.50 EGP today and can take 0.50 EGP more before the daily cap of 60000.00 EGP.",
    );
    // Exactly at the cap is allowed; one piastre more is not. 100 is the channel's own
    // 1 EGP minimum, so this is a payout the rail would otherwise accept.
    expect(
      withdrawalAmountRefusal({ issuer: "etisalat", amountMinor: 100, sentTodayMinor: 5_999_900 }),
    ).toBeNull();
  });

  it("counts the month as well, at 200,000 EGP", () => {
    expect(
      withdrawalAmountRefusal({
        issuer: "bank_wallet",
        amountMinor: 200,
        sentThisMonthMinor: 19_999_900,
      }),
    ).toBe(
      "This wallet has taken 199999.00 EGP this month and can take 1.00 EGP more before the monthly cap of 200000.00 EGP.",
    );
  });

  it("does not apply a wallet cap to a bank payout", () => {
    expect(
      withdrawalAmountRefusal({
        issuer: "bank_card",
        amountMinor: 20_000_000,
        sentTodayMinor: 20_000_000,
        sentThisMonthMinor: 80_000_000,
      }),
    ).toBeNull();
  });

  it("refuses a zero or negative amount before any channel rule", () => {
    expect(withdrawalAmountRefusal({ issuer: "vodafone", amountMinor: 0 })).toBe(
      "Enter an amount greater than zero.",
    );
    expect(withdrawalAmountRefusal({ issuer: "vodafone", amountMinor: -500 })).toBe(
      "Enter an amount greater than zero.",
    );
  });

  it("counts an approved payout toward the caps, because its money has left", () => {
    expect([...COUNTED_TOWARD_CAPS]).toEqual(["approved"]);
  });
});
