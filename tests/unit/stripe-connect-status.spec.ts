// A seller came back from Stripe and the site told them "success" no matter
// what Stripe said about the account. These cover the status the payout page
// now reads, and that the onboarding links land there instead of on a stub.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { sellers: { findUnique: jest.fn(), update: jest.fn() } },
}));
jest.mock("../../apps/auth-service/src/controllers/auth/shared", () => ({
  logger: { error: jest.fn(), info: jest.fn() },
  stripe: {
    accounts: { create: jest.fn(), retrieve: jest.fn() },
    accountLinks: { create: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { stripe } from "../../apps/auth-service/src/controllers/auth/shared";
import {
  summarizeStripeAccount,
  buildOnboardingUrls,
} from "../../apps/auth-service/src/utils/stripe-connect-status";
import {
  createStripeConnectLink,
  getStripeConnectStatus,
} from "../../apps/auth-service/src/controllers/auth/seller";

const db = prisma as any;
const stripeMock = stripe as any;

beforeEach(() => jest.clearAllMocks());

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

describe("summarizeStripeAccount", () => {
  it("reports no account when the seller has not started", () => {
    const status = summarizeStripeAccount(null);
    expect(status.connected).toBe(false);
    expect(status.canTakePayments).toBe(false);
    expect(status.message).toMatch(/no Stripe account/i);
    expect(status.message).not.toMatch(/card payments/i);
  });

  it("counts an account as payable only when charges and payouts are both on", () => {
    const ready = summarizeStripeAccount({
      charges_enabled: true,
      payouts_enabled: true,
      details_submitted: true,
      requirements: { currently_due: [], disabled_reason: null },
    });
    expect(ready.canTakePayments).toBe(true);
    expect(ready.message).toMatch(/done checking/i);
    expect(ready.message).not.toMatch(/card payments/i);

    const chargesOnly = summarizeStripeAccount({
      charges_enabled: true,
      payouts_enabled: false,
      details_submitted: true,
      requirements: { currently_due: [] },
    });
    expect(chargesOnly.canTakePayments).toBe(false);
  });

  it("names what Stripe is still waiting for", () => {
    const status = summarizeStripeAccount({
      charges_enabled: false,
      payouts_enabled: false,
      details_submitted: true,
      requirements: {
        currently_due: ["external_account", "individual.verification.document"],
      },
    });
    expect(status.canTakePayments).toBe(false);
    expect(status.requirementsDue).toHaveLength(2);
    expect(status.message).toContain("external account");
    expect(status.message).toContain("individual verification document");
    expect(status.message).not.toMatch(/card payments/i);
  });

  it("treats a paused account as unable to take payments", () => {
    const status = summarizeStripeAccount({
      charges_enabled: true,
      payouts_enabled: true,
      details_submitted: true,
      requirements: { currently_due: [], disabled_reason: "requirements.past_due" },
    });
    expect(status.canTakePayments).toBe(false);
    expect(status.message).toMatch(/paused/i);
    expect(status.message).not.toMatch(/card payments/i);
  });

  it("does not claim card payments are blocked when onboarding was not finished", () => {
    const status = summarizeStripeAccount({
      charges_enabled: false,
      payouts_enabled: false,
      details_submitted: false,
      requirements: { currently_due: [] },
    });
    expect(status.message).toMatch(/onboarding was not finished/i);
    expect(status.message).not.toMatch(/card payments/i);
  });

  it("does not claim card payments are blocked while Stripe is reviewing", () => {
    const status = summarizeStripeAccount({
      charges_enabled: false,
      payouts_enabled: false,
      details_submitted: true,
      requirements: { currently_due: [], disabled_reason: null },
    });
    expect(status.message).toMatch(/still reviewing/i);
    expect(status.message).not.toMatch(/card payments/i);
  });

  // Every message this function can return, so a later edit cannot quietly
  // restore the claim that a seller's Connect account gates card payments.
  it("never says a Connect account decides card payments", () => {
    const inputs = [
      null,
      { charges_enabled: true, payouts_enabled: true, details_submitted: true, requirements: { currently_due: [] } },
      { charges_enabled: true, payouts_enabled: true, details_submitted: true, requirements: { currently_due: [], disabled_reason: "requirements.past_due" } },
      { charges_enabled: false, payouts_enabled: false, details_submitted: true, requirements: { currently_due: ["external_account"] } },
      { charges_enabled: false, payouts_enabled: false, details_submitted: false, requirements: { currently_due: [] } },
      { charges_enabled: false, payouts_enabled: false, details_submitted: true, requirements: { currently_due: [], disabled_reason: null } },
    ];
    const messages = inputs.map((input) => summarizeStripeAccount(input).message);
    expect(new Set(messages).size).toBe(inputs.length);
    for (const message of messages) {
      expect(message).not.toMatch(/card payments/i);
    }
  });
});

describe("buildOnboardingUrls", () => {
  it("sends both Stripe callbacks to the payout settings page", () => {
    const { refreshUrl, returnUrl } = buildOnboardingUrls("https://shop.example.com/");
    expect(refreshUrl).toBe("https://shop.example.com/settings/payments?stripe=refresh");
    expect(returnUrl).toBe("https://shop.example.com/settings/payments?stripe=return");
    expect(refreshUrl).not.toMatch(/\/success/);
    expect(returnUrl).not.toMatch(/\/success/);
  });
});

describe("createStripeConnectLink", () => {
  it("hands Stripe the payout page links, not the old success stub", async () => {
    db.sellers.findUnique.mockResolvedValue({
      id: "seller-1",
      email: "seller@example.com",
      country: "US",
      stripeId: "acct_123",
    });
    stripeMock.accounts.retrieve.mockResolvedValue({ id: "acct_123" });
    stripeMock.accountLinks.create.mockResolvedValue({ url: "https://connect.stripe.com/x" });

    const res = makeRes();
    await createStripeConnectLink({ seller: { id: "seller-1" } } as any, res, jest.fn());

    const args = stripeMock.accountLinks.create.mock.calls[0][0];
    expect(args.refresh_url).toContain("/settings/payments?stripe=refresh");
    expect(args.return_url).toContain("/settings/payments?stripe=return");
    expect(args.account).toBe("acct_123");
  });
});

describe("getStripeConnectStatus", () => {
  it("answers without a Stripe account when the seller never connected one", async () => {
    db.sellers.findUnique.mockResolvedValue({ id: "seller-1", stripeId: null });
    const res = makeRes();
    await getStripeConnectStatus({ seller: { id: "seller-1" } } as any, res, jest.fn());
    expect(stripeMock.accounts.retrieve).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].stripe.connected).toBe(false);
  });

  it("returns the live Stripe state for a connected seller", async () => {
    db.sellers.findUnique.mockResolvedValue({ id: "seller-1", stripeId: "acct_123" });
    stripeMock.accounts.retrieve.mockResolvedValue({
      id: "acct_123",
      charges_enabled: true,
      payouts_enabled: true,
      details_submitted: true,
      requirements: { currently_due: [], disabled_reason: null },
    });
    const res = makeRes();
    await getStripeConnectStatus({ seller: { id: "seller-1" } } as any, res, jest.fn());
    const body = res.json.mock.calls[0][0];
    expect(stripeMock.accounts.retrieve).toHaveBeenCalledWith("acct_123");
    expect(body.stripe.canTakePayments).toBe(true);
  });

  it("does not claim the shop is connected when Stripe no longer knows the account", async () => {
    db.sellers.findUnique.mockResolvedValue({ id: "seller-1", stripeId: "acct_gone" });
    stripeMock.accounts.retrieve.mockRejectedValue(new Error("No such account"));
    const res = makeRes();
    await getStripeConnectStatus({ seller: { id: "seller-1" } } as any, res, jest.fn());
    const body = res.json.mock.calls[0][0];
    expect(body.stripe.connected).toBe(false);
    expect(body.stripe.message).toMatch(/can no longer be found/i);
  });
});
