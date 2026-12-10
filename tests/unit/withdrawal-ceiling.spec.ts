// The withdrawals page used to print "You can withdraw up to {available} right now" and
// enable the button, and the request route answered 400 for three reasons that sentence
// never mentioned: the channel's floor, the wallet caps, and a destination still cooling.
// A seller with a million available on a wallet read the million and was told the rail is
// capped at 60,000.
//
// So the ceiling is arithmetic, and arithmetic is where a silent error lives: a figure one
// penny over the cap is still a refusal, and a figure under the floor is an offer the
// screen makes and the server cannot honour. Every case below is a boundary, because the
// middle of a range was never the problem.
import { withdrawalCeiling } from "@packages/utils/seller-withdrawal-ceiling";

// Minor units throughout: 100 minor is one pound.
const EGP = 100;
const MIN_INSTANT_BANK = 112 * EGP;
const MIN_WALLET = 1 * EGP;
const PER_TRANSACTION = 60_000 * EGP;
const PER_DAY = 60_000 * EGP;
const PER_MONTH = 200_000 * EGP;

describe("withdrawalCeiling", () => {
  it("offers the balance exactly when the balance is exactly the channel's floor", () => {
    // The boundary that decides whether the floor is inclusive: 112.00 on a channel whose
    // smallest payout is 112.00 must be askable, or the screen refuses an amount the route
    // accepts.
    const ceiling = withdrawalCeiling({ issuer: "instant_bank", availableMinor: MIN_INSTANT_BANK });

    expect(ceiling.ceilingMinor).toBe(MIN_INSTANT_BANK);
    expect(ceiling.binding).toBe("balance");
    expect(ceiling.noun).toBe("available");
    expect(ceiling.sentence).toContain("up to");
  });

  it("stops at the per-request cap when the balance is over it", () => {
    // A million available on a wallet: before the fix the page said a million and the route
    // answered "A wallet payout is capped at 60,000.00".
    const ceiling = withdrawalCeiling({
      issuer: "vodafone",
      availableMinor: 1_000_000 * EGP,
      // The cap remainders the destinations list sends. On a wallet rail an absent one is read
      // as nothing left, which the last case below pins.
      remainingTodayMinor: PER_DAY,
      remainingThisMonthMinor: PER_MONTH,
    });

    expect(ceiling.ceilingMinor).toBe(PER_TRANSACTION);
    expect(ceiling.binding).toBe("transaction");
    expect(ceiling.sentence).toContain("60,000.00");
  });

  it("says so instead of offering anything when the balance is under the floor", () => {
    // 100.00 available, 112.00 the smallest payout on instant_bank.
    const ceiling = withdrawalCeiling({ issuer: "instant_bank", availableMinor: 100 * EGP });

    expect(ceiling.ceilingMinor).toBe(0);
    expect(ceiling.binding).toBe("minimum");
    // Both figures, because "you have 100.00 available" alone reads as an offer.
    expect(ceiling.sentence).toContain("100.00");
    expect(ceiling.sentence).toContain("112.00");
  });

  it("stops at what is left of the daily cap", () => {
    // The server has already taken 50,000.00 of the 60,000.00 day, so it sends ten thousand
    // left, whatever the balance says.
    const ceiling = withdrawalCeiling({
      issuer: "vodafone",
      availableMinor: 100_000 * EGP,
      remainingTodayMinor: 10_000 * EGP,
      remainingThisMonthMinor: PER_MONTH,
    });

    expect(ceiling.ceilingMinor).toBe(10_000 * EGP);
    expect(ceiling.binding).toBe("daily");
    expect(ceiling.sentence).toContain("daily cap");
    // The "More than ..." line is built from this noun, so it is pinned here rather than left
    // to the page: "payable to this destination right now" was accurate and too heavy to read
    // inside the refusal, and the shorter phrase is only correct while the ceiling is the
    // destination's own figure.
    expect(ceiling.noun).toBe("you can ask for right now");
    // The bound is named once and used by both lines, so the refusal cannot cite a different
    // reason from the sentence above it.
    expect(ceiling.reason).toContain("daily cap");
    expect(ceiling.sentence).toContain(ceiling.reason as string);
    expect(ceiling.refusal).toBe(
      "More than the 10,000.00 EGP you can ask for right now: this number can take that much more today before the 60,000.00 EGP daily cap.",
    );
  });

  it("stops at what is left of the monthly cap", () => {
    // 195,000.00 of the 200,000.00 month already committed, nothing today: five thousand
    // left, and that is under the per-request cap so the month is what binds.
    const ceiling = withdrawalCeiling({
      issuer: "orange",
      availableMinor: 100_000 * EGP,
      remainingTodayMinor: PER_DAY,
      remainingThisMonthMinor: 5_000 * EGP,
    });

    expect(ceiling.ceilingMinor).toBe(5_000 * EGP);
    expect(ceiling.binding).toBe("monthly");
    expect(ceiling.sentence).toContain("monthly cap");
  });

  it("offers nothing on a destination that is still cooling, and names the hour it opens", () => {
    const now = new Date("2026-12-10T08:00:00.000Z");
    const ceiling = withdrawalCeiling({
      issuer: "bank_card",
      availableMinor: 3_000 * EGP,
      payableAfter: new Date("2026-12-11T07:00:00.000Z"),
      now,
    });

    expect(ceiling.ceilingMinor).toBe(0);
    expect(ceiling.binding).toBe("cooling");
    // The rule and the opening instant, not "cannot be paid yet" on its own - and not the
    // duration either, which is the option's line to say so the card does not state one fact
    // three times.
    expect(ceiling.sentence).toContain("cannot be paid on the same day it is added");
    expect(ceiling.sentence).toContain("11 December 2026 at 09:00");
    expect(ceiling.sentence).not.toContain("23 hours");
  });

  it("offers nothing on a destination whose opening time does not parse", () => {
    // The page reaches this through the same composer, so a bad row has to arrive as a sentence
    // rather than as an exception on a screen a seller is looking at.
    const ceiling = withdrawalCeiling({
      issuer: "bank_card",
      availableMinor: 3_000 * EGP,
      payableAfter: "not-a-date",
    });

    expect(ceiling.ceilingMinor).toBe(0);
    expect(ceiling.binding).toBe("cooling");
    expect(ceiling.sentence).toContain("still being set up");
    expect(ceiling.sentence).not.toContain("Invalid Date");
  });

  it("applies no wallet cap on a bank channel", () => {
    // The caps are the wallet rails'. A bank transfer of 500,000.00 is not capped by them,
    // and applying them here would refuse money the route accepts.
    const ceiling = withdrawalCeiling({
      issuer: "bank_card",
      availableMinor: 500_000 * EGP,
      // The remainders the endpoint sends for a rail with no caps. Ignored, because a bank
      // transfer has no 60,000 limit to be out of.
      remainingTodayMinor: 0,
      remainingThisMonthMinor: 0,
    });

    expect(ceiling.ceilingMinor).toBe(500_000 * EGP);
    expect(ceiling.binding).toBe("balance");
  });

  it("offers nothing when a cap has left less than the channel's floor", () => {
    // Half a pound left of the day against a one-pound floor: an offer here is an amount the
    // route refuses, and the sentence names the cap rather than the balance.
    const ceiling = withdrawalCeiling({
      issuer: "vodafone",
      availableMinor: 10_000 * EGP,
      remainingTodayMinor: 50,
      remainingThisMonthMinor: PER_MONTH,
    });

    expect(ceiling.ceilingMinor).toBe(0);
    expect(ceiling.binding).toBe("minimum");
    expect(ceiling.sentence).toContain("0.50");
    expect(ceiling.sentence).toContain("1.00");
    expect(ceiling.minimumMinor).toBe(MIN_WALLET);
  });

  it("offers nothing on a wallet rail when the server sent no remainder at all", () => {
    // The safe direction. A ceiling this module cannot compute must not be one it overstates:
    // an absent remainder read as "no cap" is the defect this whole cut exists to close, one
    // payload change away from coming back.
    const ceiling = withdrawalCeiling({ issuer: "vodafone", availableMinor: 1_000_000 * EGP });

    expect(ceiling.ceilingMinor).toBe(0);
    expect(ceiling.binding).toBe("minimum");
  });
});
