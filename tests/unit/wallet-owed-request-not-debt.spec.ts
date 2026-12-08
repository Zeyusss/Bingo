// Row 1183: the owed figure counted a request nobody had paid as a debt.
//
// A shop with a matured 1,000 credit, a 1,000 request nobody has decided and a 1,000 hold on
// that same order read as 1,000 in debt - on the seller's own page and in the admin queue -
// because `owedMinor` was derived as "how far availableMinor is under zero", and availableMinor
// subtracts the pending request. The 1,000 was counted twice: once as the request, once as the
// freeze. The truth in that state is 0 available, 0 owed, 1,000 frozen.
//
// The figure now has one definition, in walletBalanceOf: every debit, plus a hold with no credit
// left behind it, less the credits. A request lowers what can be asked for and never adds a
// debt. `availableMinor`, the request cap and the pay guard are untouched, so the cases below
// assert owedMinor and, where it matters, that availableMinor did not move with it.
import { walletBalanceOf, SELLER_ENTRY } from "@packages/utils/seller-ledger";

const NOW = new Date("2026-12-09T00:00:00.000Z");
const PAST = new Date("2026-12-01T00:00:00.000Z");

const earning = (orderId: string, amountMinor: number) => ({
  orderId,
  entryType: SELLER_ENTRY.earning,
  direction: "credit",
  amountMinor,
  availableAt: PAST,
});

const chargeback = (orderId: string, amountMinor: number) => ({
  orderId,
  entryType: SELLER_ENTRY.chargeback,
  direction: "debit",
  amountMinor,
});

/** A coupon took the order to zero, so its fee share is money the shop owes, not a movement. */
const feeOwed = (orderId: string, amountMinor: number) => ({
  orderId,
  entryType: SELLER_ENTRY.earning,
  direction: "debit",
  amountMinor,
});

const owedOf = (
  rows: Array<Record<string, unknown>>,
  options: { heldMinor?: number; pendingRequestMinor?: number; refundReservedMinor?: number } = {},
) =>
  walletBalanceOf(rows as any, {
    now: NOW,
    heldMinor: options.heldMinor ?? 0,
    pendingRequestMinor: options.pendingRequestMinor ?? 0,
    refundReservedMinor: options.refundReservedMinor ?? 0,
  });

describe("owedMinor counts a debt, not a promise", () => {
  // C 1000, P 1000, no hold. Unchanged, and the case that shows a request alone is not a debt.
  it("is zero when a request is all that stands against the earnings", () => {
    const balance = owedOf([earning("o1", 100000)], { pendingRequestMinor: 100000 });
    expect(balance.owedMinor).toBe(0);
    expect(balance.availableMinor).toBe(0);
  });

  // C 1000, H 1000, P 1000. The defect: this read 1000 because the hold and the request were
  // both subtracted from available and the whole subtraction was then reported as debt.
  it("is zero when a request and a hold are the same money", () => {
    const balance = owedOf([earning("o1", 100000)], {
      heldMinor: 100000,
      pendingRequestMinor: 100000,
    });
    expect(balance.owedMinor).toBe(0);
    // The balance itself is unchanged by this row: what can be asked for is still nothing.
    expect(balance.availableMinor).toBe(-100000);
  });

  // C 1000, H 1000, no request. Unchanged: a hold against a credit is not a debt.
  it("is zero when a hold sits against a credit of the same size", () => {
    expect(owedOf([earning("o1", 100000)], { heldMinor: 100000 }).owedMinor).toBe(0);
  });

  // C 1000, H 2500. Unchanged, and must not move: the hold is larger than the credit.
  it("is the excess when a hold is larger than the credit behind it", () => {
    expect(owedOf([earning("o1", 100000)], { heldMinor: 250000 }).owedMinor).toBe(150000);
  });

  // C 2000, H 1000, P 1000.
  it("is zero when a request and a hold fit inside the credits", () => {
    const balance = owedOf([earning("o1", 200000)], {
      heldMinor: 100000,
      pendingRequestMinor: 100000,
    });
    expect(balance.owedMinor).toBe(0);
  });

  // C 2000, H 1000, P 1500. Was 500: the request was counted as debt.
  it("is zero when the request is larger than the hold but still inside the credits", () => {
    const balance = owedOf([earning("o1", 200000)], {
      heldMinor: 100000,
      pendingRequestMinor: 150000,
    });
    expect(balance.owedMinor).toBe(0);
    expect(balance.availableMinor).toBe(-50000);
  });

  // C 1000, D 1000, H 1000: paid out and then frozen (row 1182). Unchanged.
  it("keeps the debit as a debt even while the same order is held", () => {
    expect(
      owedOf([earning("o1", 100000), chargeback("o1", 100000)], { heldMinor: 100000 }).owedMinor,
    ).toBe(100000);
  });

  // C 1000, D 200, H 1000. Unchanged.
  it("counts the debit and not the part of the hold the credit covers", () => {
    expect(
      owedOf([earning("o1", 100000), chargeback("o1", 20000)], { heldMinor: 100000 }).owedMinor,
    ).toBe(20000);
  });

  // C 1000, H 2500, P 500. Was 2000: subtracting the request from the shortfall was the fix's
  // easy version, and it would have made this state wrong in the other direction.
  it("is the hold excess, not the hold excess plus the request", () => {
    const balance = owedOf([earning("o1", 100000)], {
      heldMinor: 250000,
      pendingRequestMinor: 50000,
    });
    expect(balance.owedMinor).toBe(150000);
    expect(balance.availableMinor).toBe(-200000);
  });

  // C 1000, R 1000 reserved for a refund that has not gone back to the buyer, H 200 on another
  // order. Reserved money is not a debt of the shop's: the credit matured and the hold floors at
  // zero, so nothing is owed and the reserved line is where that money sits.
  //
  // The hold is what makes this case able to notice a regression rather than merely describing
  // the state: adding refundReservedMinor to the definition leaves owed at 0 when the reserved
  // figure equals the credits, because the clamp hides it, but with 200 of hold in the sum the
  // mutated figure is 200 and this reds.
  it("keeps money reserved for a refund out of the debt", () => {
    const balance = owedOf([earning("o1", 100000)], { refundReservedMinor: 100000, heldMinor: 20000 });
    expect(balance.owedMinor).toBe(0);
    // And the reserved money does move the figure it belongs in, so the case cannot pass by
    // nothing happening: availableMinor is 1000 - 200 held - 1000 reserved, which the route
    // clamps to zero on the way out rather than here.
    expect(balance.availableMinor).toBe(-20000);
  });

  // C 0, D 500, a coupon fee. Unchanged: the fee is a debit row and a real debt.
  it("keeps a coupon fee with no earnings behind it as a debt", () => {
    expect(owedOf([feeOwed("o1", 50000)]).owedMinor).toBe(50000);
  });
});

// The invariant, rather than a table: a request the route would allow never changes owedMinor,
// for any credits, debits and hold. The route caps a request at availableMinor
// (apps/order-service/src/controllers/order/withdrawals.ts:197), so every request in this loop
// is one a seller could actually have made.
it("never counts a request the route would allow as a debt, for any balance", () => {
  let checked = 0;
  for (const credits of [0, 50000, 100000, 250000]) {
    for (const debits of [0, 20000, 100000]) {
      for (const held of [0, 100000, 250000]) {
        const rows = [...(credits ? [earning("o1", credits)] : []), ...(debits ? [chargeback("o1", debits)] : [])];
        const base = owedOf(rows, { heldMinor: held });
        const roomToAsk = Math.max(0, base.availableMinor);
        for (const requested of [0, Math.floor(roomToAsk / 2), roomToAsk]) {
          const withRequest = owedOf(rows, { heldMinor: held, pendingRequestMinor: requested });
          expect(withRequest.owedMinor).toBe(base.owedMinor);
          // And the request does move the figure it is supposed to move, so the case is not
          // passing because nothing happened.
          expect(withRequest.availableMinor).toBe(base.availableMinor - requested);
          checked += 1;
        }
      }
    }
  }
  expect(checked).toBe(4 * 3 * 3 * 3);
});
