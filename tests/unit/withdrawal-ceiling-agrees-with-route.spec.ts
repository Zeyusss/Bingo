// The seller's screen states a ceiling on each destination and the request route refuses above it.
// Both are built from the same sums - `capsCommittedFor` reads what the recipient has taken today
// and this month, `remainingCapsOf` turns it into the room left, and `withdrawalAmountRefusal`
// refuses a request that would pass the cap - but nothing drove the two together. A comparison that
// became `>=`, a remaining figure that stopped clamping at zero, or a page that offered the day's
// total instead of the remainder would keep both suites green while the screen offered an amount the
// route refuses. That is the dead end this case exists to prevent, and it is worth having before a
// seller ever sees a live form.
//
// The ceiling is taken from the same function the destinations payload uses (payout-destinations.ts),
// and the route's answer from the function the request route uses, so neither side is re-implemented
// here: what is asserted is that the two agree at the boundary and one piastre past it.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import { decideWithdrawalRequest } from "../../apps/order-service/src/controllers/order/withdrawals";
import { remainingCapsOf } from "../../apps/order-service/src/utils/withdrawal-caps";
import { WALLET_CAP_MINOR } from "@packages/utils/seller-withdrawal";
import { formatEgp } from "@packages/utils/currency";

const EGP = 100;

const destination = (over: Record<string, any> = {}) => ({
  id: "pm_1",
  type: "vodafone",
  masked: "•••• 5678",
  identifierHash: "hash_5678",
  payableAfter: null,
  archivedAt: null,
  ...over,
});

const request = (amountMinor: number, committed: { sentTodayMinor: number; sentThisMonthMinor: number }) =>
  decideWithdrawalRequest({
    now: new Date("2026-12-20T12:00:00Z"),
    shopId: "shop_1",
    sellerId: "seller_1",
    idempotencyKey: "wd-key-0001",
    currency: "EGP",
    amountMinor,
    destination: destination(),
    existingForKey: null,
    // More than the day's cap, so the balance is never what refuses here: the cap is the bound
    // under test, and a case that could be refused for the balance would prove nothing about it.
    availableMinor: WALLET_CAP_MINOR.perMonth,
    pendingRequestMinor: 0,
    sentTodayMinor: committed.sentTodayMinor,
    sentThisMonthMinor: committed.sentThisMonthMinor,
    heldMinor: 0,
    refundReservedMinor: 0,
    withdrawalMinimumMinor: 0,
    withdrawalMinimumConfigured: true,
    withdrawalsOpen: true,
  } as any);

describe("the ceiling the screen states and the amount the route accepts", () => {
  it("offers the remainder, and accepts exactly that figure", () => {
    const committed = { sentTodayMinor: 10_000 * EGP, sentThisMonthMinor: 10_000 * EGP };
    const ceiling = remainingCapsOf("vodafone", committed).remainingTodayMinor as number;
    expect(ceiling).toBe(WALLET_CAP_MINOR.perDay - committed.sentTodayMinor);

    const accepted = request(ceiling, committed);
    expect(accepted).toMatchObject({ ok: true, status: 201 });
  });

  it("refuses one piastre past the ceiling it offered, and names the same room", () => {
    const committed = { sentTodayMinor: 10_000 * EGP, sentThisMonthMinor: 10_000 * EGP };
    const ceiling = remainingCapsOf("vodafone", committed).remainingTodayMinor as number;

    const refused = request(ceiling + 1, committed);
    expect(refused).toMatchObject({ ok: false, status: 400 });
    // The sentence states the room the screen stated: the same remainder, to the piastre - asserted
    // against the ceiling rather than a literal, so a cap that moves keeps this case honest.
    expect(String((refused as any).message)).toContain(`${formatEgp(ceiling / 100)} more`);
  });

  it("offers nothing when the day is spent, and refuses any amount at all", () => {
    // The zero arm is where a page that forgot to clamp would offer a negative or a full day, and a
    // route that forgot its own guard would accept a one-piastre request against a spent cap.
    //
    // One piastre OVER the day, not exactly at it. At exactly `perDay` the remainder is already zero
    // without the clamp, so the case would pass with `Math.max(0, ...)` deleted and pin nothing; a
    // piastre over makes the unclamped answer -1, which reds.
    const committed = {
      sentTodayMinor: WALLET_CAP_MINOR.perDay + 1,
      sentThisMonthMinor: 30_000 * EGP,
    };
    const ceiling = remainingCapsOf("vodafone", committed).remainingTodayMinor as number;
    expect(ceiling).toBe(0);

    const refused = request(1, committed);
    expect(refused).toMatchObject({ ok: false, status: 400 });
  });
});
