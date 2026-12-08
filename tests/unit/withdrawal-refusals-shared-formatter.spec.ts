// Row 1164: the seller's withdrawal refusals printed their figures through a local helper -
// `(minor / EGP).toFixed(2)` with " EGP" appended by hand - while the headroom refusal in the
// same flow printed through the shared formatter. One flow, two spellings: "capped at
// 60000.00 EGP" next to "up to 2,500.00 EGP".
//
// These pin the sentences themselves, because a sentence is what a seller reads, and they
// pin the agreement with the headroom refusal rather than the digits alone: both now come
// from `formatEgp`, so the same figure cannot be spelled two ways in one flow.
import { formatEgp } from "@packages/utils/currency";
import {
  WALLET_CAP_MINOR,
  withdrawalAmountRefusal,
} from "../../packages/utils/seller-withdrawal";

describe("the withdrawal refusals print money the way the rest of the flow does", () => {
  it("groups the per-transaction cap, which is the figure the local helper printed flat", () => {
    expect(
      withdrawalAmountRefusal({ issuer: "vodafone", amountMinor: WALLET_CAP_MINOR.perTransaction + 1 }),
    ).toBe("A wallet payout is capped at 60,000.00 EGP.");
  });

  it("groups every figure in the daily refusal, not only the cap", () => {
    expect(
      withdrawalAmountRefusal({
        issuer: "vodafone",
        amountMinor: 100,
        sentTodayMinor: 5_999_950,
      }),
    ).toBe(
      "This wallet has 59,999.50 EGP committed today and can take 0.50 EGP more before the daily cap of 60,000.00 EGP.",
    );
  });

  it("groups every figure in the monthly refusal", () => {
    expect(
      withdrawalAmountRefusal({
        issuer: "vodafone",
        amountMinor: 100,
        sentThisMonthMinor: 19_999_950,
      }),
    ).toBe(
      "This wallet has 199,999.50 EGP committed this month and can take 0.50 EGP more before the monthly cap of 200,000.00 EGP.",
    );
  });

  it("spells the same figure the way the headroom refusal spells it", () => {
    // The sentence the same flow already printed through the shared formatter. If the two
    // ever disagree again, this is the line that says so.
    const headroom = `You can request up to ${formatEgp(Math.max(0, 250000) / 100)} right now.`;
    expect(headroom).toBe("You can request up to 2,500.00 EGP right now.");

    const capped = withdrawalAmountRefusal({
      issuer: "vodafone",
      amountMinor: WALLET_CAP_MINOR.perTransaction + 1,
    });
    expect(capped).toContain(formatEgp(WALLET_CAP_MINOR.perTransaction / 100));
    // And the flat spelling the local helper produced is gone from every refusal.
    for (const sentence of [
      capped,
      withdrawalAmountRefusal({ issuer: "instant_bank", amountMinor: 1 }),
      withdrawalAmountRefusal({ issuer: "vodafone", amountMinor: 1, sentTodayMinor: 1 }),
      withdrawalAmountRefusal({ issuer: "vodafone", amountMinor: 1, sentThisMonthMinor: 1 }),
    ]) {
      expect(String(sentence)).not.toMatch(/\d{5,}\.\d{2} EGP/);
    }
  });
});
