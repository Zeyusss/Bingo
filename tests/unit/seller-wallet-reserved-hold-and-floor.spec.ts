/**
 * Two wallet terms that nothing has ever measured: the reserved-refund hold, and the
 * floor under the shortfall.
 *
 * Found by mutation: with `- refundReservedMinor` deleted from `availableMinor` in
 * `walletBalanceOf`, and again with the `Math.max(0, ...)` around `owedMinor` deleted,
 * the whole unit suite stayed green - 66 of 66 across seller-ledger,
 * seller-held-netting, seller-ledger-direction and seller-wallet-wait-split. Every one
 * of the ten specs that names `refundReservedMinor` passes 0, and the one spec that
 * carries a real figure (seller-withdrawals-page-shortfall) serves a canned payload to a
 * component and never calls the function. A term that decides whether a seller can
 * withdraw money a committed refund is about to take was exercised only where it was
 * zero, which is a guarantee nobody had tested.
 *
 * So these cases assert the terms themselves, with the figures a person can check by
 * hand, and each one goes red when its term is removed.
 */
import { SELLER_ENTRY, walletBalanceOf } from "../../packages/utils/seller-ledger";

const now = new Date("2026-12-08T00:00:00Z");

/** An order's earning, already released: money the wallet counts as available. */
const earning = (amountMinor: number) => ({
  entryType: SELLER_ENTRY.earning,
  direction: "credit",
  amountMinor,
  availableAt: new Date("2026-12-07T00:00:00Z"),
});

describe("the reserved-refund hold", () => {
  it("takes the seller's share of a committed refund off what is available", () => {
    // 450.00 earned and released, 180.00 of it the share a refund that has been
    // committed will take back. The buyer does not have that money yet, so it is not a
    // debit - but the seller cannot ask for it either, or the reversal lands on a wallet
    // that has already sent it out.
    const balance = walletBalanceOf([earning(45000)], { now, refundReservedMinor: 18000, heldMinor: 0, pendingRequestMinor: 0});

    expect(balance.availableMinor).toBe(27000);
    // Echoed, so a screen can name where the missing money is rather than leaving the
    // seller to compare two numbers and guess.
    expect(balance.refundReservedMinor).toBe(18000);
    // Not a movement: it is still the seller's money if the case is released, so it is
    // neither in the earned figure nor in what the shop owes.
    expect(balance.grossEarnedMinor).toBe(45000);
    expect(balance.owedMinor).toBe(0);
  });

  it("lets available go negative rather than reporting a debt the seller does not owe", () => {
    // The refund is larger than anything left in the wallet - the payout already went
    // out. Available is negative because the money really is short, and the shortfall is
    // deliberately not in `owedMinor`: a reserved refund is money that has not gone back
    // to the buyer yet, and a case that is released means nothing was owed at all. A
    // shortfall figure here would put a debt on the seller's page that no one can pay.
    const balance = walletBalanceOf([earning(10000)], { now, refundReservedMinor: 30000, heldMinor: 0, pendingRequestMinor: 0});

    expect(balance.availableMinor).toBe(-20000);
    expect(balance.owedMinor).toBe(0);
    expect(balance.refundReservedMinor).toBe(30000);
  });
});

describe("the floor under the shortfall", () => {
  it("reports no shortfall when the wallet is in credit", () => {
    // A debit of 100.00 against 450.00 available: the arithmetic of `owedMinor` alone
    // would answer -350.00, and a screen printing that reads as money owed to the
    // seller by the platform rather than as a shop that owes nothing.
    const balance = walletBalanceOf(
      [earning(45000), { entryType: SELLER_ENTRY.withdrawal, direction: "debit", amountMinor: 10000, availableAt: null }],
      { now, heldMinor: 0, pendingRequestMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */},
    );

    expect(balance.availableMinor).toBe(35000);
    expect(balance.owedMinor).toBe(0);
  });

  it("still reports the shortfall the seller does owe", () => {
    // The other side of the same floor, so a test cannot pass by answering zero: 450.00
    // earned against 500.00 paid out leaves 50.00 the shop owes, and the floor must not
    // swallow it.
    const balance = walletBalanceOf(
      [earning(45000), { entryType: SELLER_ENTRY.withdrawal, direction: "debit", amountMinor: 50000, availableAt: null }],
      { now, heldMinor: 0, pendingRequestMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */},
    );

    expect(balance.availableMinor).toBe(-5000);
    expect(balance.owedMinor).toBe(5000);
  });
});
