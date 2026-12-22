// The floor under a withdrawal request, and the one distinction it must keep: a stored zero is a
// decision, an absent value is not.
//
// The commission rate on the same row answers both with a default, and that is right there - a rate
// of zero is not a rate anybody means. A minimum is the opposite case: an admin who decides there
// is no floor sets 0, and if that collapses into "never set" they get 100 EGP back with nothing on
// screen to explain it. So both states are driven here, and the sentence is checked for saying
// which one a seller is up against.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    site_config: { findFirst: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { decideWithdrawalRequest } from "../../apps/order-service/src/controllers/order/withdrawals";
import { currentWithdrawalMinimum } from "../../apps/order-service/src/utils/withdrawal-minimum";
import { PLATFORM_WITHDRAWAL_MINIMUM_MINOR } from "@packages/utils/withdrawal-minimum";

const NOW = new Date("2026-12-10T12:00:00Z");

const base = (overrides: Record<string, any> = {}) => ({
  now: NOW,
  shopId: "shop_1",
  sellerId: "seller_1",
  idempotencyKey: "wd-key-0001",
  currency: "EGP",
  amountMinor: 50_000,
  destination: {
    id: "pm_1",
    type: "manual_bank_transfer",
    masked: "•••• 5678",
    identifierHash: "hash_5678",
    payableAfter: new Date("2026-12-09T12:00:00Z"),
    archivedAt: null,
  },
  existingForKey: null,
  availableMinor: 5_000_000,
  sentTodayMinor: 0,
  sentThisMonthMinor: 0,
  withdrawalsOpen: true,
  ...overrides,
});

const refusalOf = (overrides: Record<string, any> = {}) => {
  const decision = decideWithdrawalRequest(base(overrides));
  return decision.ok ? null : { status: decision.status, message: decision.message };
};

describe("the floor a request is checked against", () => {
  it("refuses below the platform default, and says the figure is the platform's own", () => {
    // 50 EGP against a 100 EGP default, on the manual rail - the one with no per-channel minimum
    // of its own, which is how a one-piastre request reached a person typing it into a bank.
    const refusal = refusalOf({ amountMinor: 5_000, withdrawalMinimumMinor: undefined });
    expect(refusal?.status).toBe(400);
    expect(refusal?.message).toContain("100.00");
    expect(refusal?.message).toContain("the platform's default minimum");
    expect(refusal?.message).toContain("50.00");
  });

  it("names the platform's payment settings when an admin set the figure", () => {
    const refusal = refusalOf({ amountMinor: 40_000, withdrawalMinimumMinor: 50_000, withdrawalMinimumConfigured: true });
    expect(refusal?.status).toBe(400);
    expect(refusal?.message).toContain("500.00");
    expect(refusal?.message).toContain("set in the platform's payment settings");
  });

  it("does not refuse at the floor or above it", () => {
    expect(refusalOf({ amountMinor: 50_000, withdrawalMinimumMinor: 50_000, withdrawalMinimumConfigured: true })).toBeNull();
    expect(refusalOf({ amountMinor: 60_000, withdrawalMinimumMinor: 50_000, withdrawalMinimumConfigured: true })).toBeNull();
  });

  it("does not fire at all when an admin set the floor to zero", () => {
    // The decision, not the absence: zero means there is no minimum, and a request for one piastre
    // is the seller's to make. This is the case the commission rate's rule would have broken.
    const decision = decideWithdrawalRequest(
      base({ amountMinor: 1, withdrawalMinimumMinor: 0, withdrawalMinimumConfigured: true }),
    );
    expect(decision).toMatchObject({ ok: true, status: 201 });
  });

  it("still refuses an amount of zero itself, whatever the floor says", () => {
    const refusal = refusalOf({ amountMinor: 0, withdrawalMinimumMinor: 0, withdrawalMinimumConfigured: true });
    expect(refusal?.status).toBe(400);
    expect(refusal?.message).toContain("greater than zero");
  });
});

describe("what the setting reads as", () => {
  const stored = (value: unknown) => (prisma as any).site_config.findFirst.mockResolvedValueOnce({ withdrawalMinimumMinor: value });

  it("answers the platform default when nobody has set one", async () => {
    stored(null);
    await expect(currentWithdrawalMinimum()).resolves.toEqual({
      minimumMinor: PLATFORM_WITHDRAWAL_MINIMUM_MINOR,
      configured: false,
    });
  });

  it("answers zero as a setting, and says it was configured", async () => {
    stored(0);
    await expect(currentWithdrawalMinimum()).resolves.toEqual({ minimumMinor: 0, configured: true });
  });

  it("answers the platform default for a stored value that is not a minimum", async () => {
    // A bad row is not a decision. Reading it as "no minimum" moves money by hand for a figure
    // nobody meant; reading it as a figure nobody meant refuses every request.
    stored(-5);
    await expect(currentWithdrawalMinimum()).resolves.toEqual({
      minimumMinor: PLATFORM_WITHDRAWAL_MINIMUM_MINOR,
      configured: false,
    });
  });

  it("answers a stored figure that is a real setting", async () => {
    stored(250_000);
    await expect(currentWithdrawalMinimum()).resolves.toEqual({ minimumMinor: 250_000, configured: true });
  });
});
