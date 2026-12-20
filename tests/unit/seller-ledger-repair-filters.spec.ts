// The two bounds the earning arms select with, and the selection neither may lose.
//
// These are pure where clauses, so a wrong shape does not throw: it matches no rows and
// the arm silently does nothing, which is the failure mode the unset() rule in
// packages/libs/mongo/unset.ts exists for. What is pinned here is the scope, because each
// bound is a decision rather than a detail: the card arm's 30-day delivery window, the
// recent-touch skip on both earning arms, and the cash arm keeping the remittance test
// with no outer bound at all. Changing any of them changes what the sweep repairs, and
// the change should have to break a test that says so. The window the sweep itself asks for
// is not pinned here - a spec that calls the filter cannot see the call site - so that one
// lives in seller-ledger-card-arm-window.spec.ts, which drives the pass.
import {
  CARD_EARNING_WINDOW_DAYS,
  REPAIR_SETTLE_MS,
  cardEarningWindowStart,
  repairSettleCutoff,
  sellerLedgerCardEarningWhere,
  sellerLedgerCashEarningWhere,
  sellerLedgerReversalWhere,
  sellerLedgerUnknownDirectionWhere,
} from "../../apps/order-service/src/utils/seller-ledger-repair-filters";

const NOW = new Date("2026-12-08T12:00:00Z");

describe("the recent-touch skip", () => {
  it("is one schedule interval, measured back from the run's own clock", () => {
    expect(REPAIR_SETTLE_MS).toBe(30 * 60 * 1000);
    expect(repairSettleCutoff(NOW).toISOString()).toBe("2026-12-08T11:30:00.000Z");
  });
});

describe("the card arm's selection", () => {
  it("bounds the delivery at 30 days and skips anything touched inside the interval", () => {
    expect(CARD_EARNING_WINDOW_DAYS).toBe(30);
    expect(cardEarningWindowStart(NOW).toISOString()).toBe("2026-11-08T12:00:00.000Z");
    expect(sellerLedgerCardEarningWhere(NOW)).toEqual({
      isDeleted: false,
      status: "Paid",
      deliveryStatus: "Delivered",
      fundsHeldBy: "platform",
      deliveredAt: { gte: new Date("2026-11-08T12:00:00.000Z") },
      updatedAt: { lte: new Date("2026-12-08T11:30:00.000Z") },
      OR: [
        { refundStatus: { notIn: ["manual_pending", "pending", "manual", "unverified"] } },
        { refundStatus: null },
        { refundStatus: { isSet: false } },
      ],
    });
  });

  it("asks for the platform's money, which is the only card money that earns", () => {
    // A destination charge paid the seller directly. The writer refuses it, so an arm
    // that selected it would report a repair on every run and write nothing.
    expect(sellerLedgerCardEarningWhere(NOW).fundsHeldBy).toBe("platform");
  });
});

describe("the cash arm's selection", () => {
  it("keeps the remittance test and gains only the settle skip", () => {
    // `not: null` joined the remittance test with the row this case belongs to: a field
    // stored as an explicit null is not a remittance, and `isSet` alone selects it. The
    // assertion stays an exact object so any further widening of this arm reds here.
    expect(sellerLedgerCashEarningWhere(NOW)).toEqual({
      isDeleted: false,
      cashRemittedAt: { isSet: true, not: null },
      updatedAt: { lte: new Date("2026-12-08T11:30:00.000Z") },
    });
  });

  it("carries no outer bound on the order's age", () => {
    // The remittance is the evidence that the money is the seller's and nothing else
    // will ever write that row, so an old hole here is still a hole. A window would only
    // stop the pass from repairing it, silently.
    const where = sellerLedgerCashEarningWhere(NOW);
    expect(Object.keys(where)).not.toContain("deliveredAt");
    expect(Object.keys(where)).not.toContain("createdAt");
    expect(Object.keys(where)).not.toContain("cashRemittedAt_gte");
  });
});

describe("the reversal arm's selection", () => {
  it("is unchanged: the settled refund and the absent status, with no date term", () => {
    // The reversal arm repairs a refund the order record already proves, and a refund is
    // not aged out of the wallet: a debit nobody wrote is still a debit the seller owes.
    const where = sellerLedgerReversalWhere();
    expect(where.isDeleted).toBe(false);
    expect(where).not.toHaveProperty("updatedAt");
    expect(JSON.stringify(where)).toContain('"refundStatus":"refunded"');
    expect(JSON.stringify(where)).toContain('"refundedMinor":{"gt":0}');
  });
});

describe("the unknown-direction arm's selection", () => {
  it("names both values, so a row holding either is not selected", () => {
    const where: any = sellerLedgerUnknownDirectionWhere();
    expect(where.direction.notIn).toEqual(["credit", "debit"]);
  });

  it("carries no unset() arm, because an absent direction is a legitimate credit", () => {
    // The one selection in this file where notIn not matching an absent field is the
    // point rather than the bug: rows written before the column existed carry no
    // direction and the balance already reads them as credits. An unset() arm here
    // would report every one of them as corruption.
    const where: any = sellerLedgerUnknownDirectionWhere();
    expect(where).not.toHaveProperty("OR");
    expect(where).not.toHaveProperty("AND");
    expect(JSON.stringify(where)).not.toContain("isSet");
  });

  it("adds no other term: this arm reports, it does not select a population to repair", () => {
    const where: any = sellerLedgerUnknownDirectionWhere();
    expect(Object.keys(where)).toEqual(["direction"]);
  });
});

describe("the card window is a parameter, and the sweep's own answer is the constant", () => {
  it("reads the constant when no window is given, and the constant is thirty days", () => {
    const now = new Date("2026-12-08T12:00:00.000Z");
    expect(CARD_EARNING_WINDOW_DAYS).toBe(30);
    expect(cardEarningWindowStart(now).toISOString()).toBe("2026-11-08T12:00:00.000Z");
    expect((sellerLedgerCardEarningWhere(now).deliveredAt.gte as Date).toISOString()).toBe(
      "2026-11-08T12:00:00.000Z",
    );
  });

  it("lets a single-order repair name a window of its own without changing the sweep's", () => {
    const now = new Date("2026-12-08T12:00:00.000Z");
    expect((sellerLedgerCardEarningWhere(now, 1).deliveredAt.gte as Date).toISOString()).toBe(
      "2026-12-07T12:00:00.000Z",
    );
    expect((sellerLedgerCardEarningWhere(now).deliveredAt.gte as Date).toISOString()).toBe(
      "2026-11-08T12:00:00.000Z",
    );
  });
});
