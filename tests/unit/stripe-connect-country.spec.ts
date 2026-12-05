// The signup form sends "Egypt"; Stripe needs "EG". Every Connect account
// creation failed, so no seller could ever take card payments.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { sellers: { findUnique: jest.fn(), update: jest.fn() } },
}));
jest.mock("../../apps/auth-service/src/controllers/auth/shared", () => ({
  logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn() },
  stripe: {
    accounts: { create: jest.fn(), retrieve: jest.fn() },
    accountLinks: { create: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { stripe } from "../../apps/auth-service/src/controllers/auth/shared";
import {
  normalizeCountryCode,
  countryNameFor,
  STRIPE_CONNECT_COUNTRIES,
} from "@packages/libs/validation/country";
import { createStripeConnectLink } from "../../apps/auth-service/src/controllers/auth/seller";

const db = prisma as any;
const stripeMock = stripe as any;

beforeEach(() => jest.clearAllMocks());
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

describe("normalizeCountryCode", () => {
  it("maps country names to ISO codes", () => {
    expect(normalizeCountryCode("Egypt")).toBe("EG");
    expect(normalizeCountryCode("  egypt ")).toBe("EG");
    expect(normalizeCountryCode("United States")).toBe("US");
    expect(normalizeCountryCode("Germany")).toBe("DE");
  });

  it("accepts codes in either case", () => {
    expect(normalizeCountryCode("EG")).toBe("EG");
    expect(normalizeCountryCode("eg")).toBe("EG");
  });

  it("returns null for things that are not countries", () => {
    expect(normalizeCountryCode("Atlantis")).toBeNull();
    expect(normalizeCountryCode("")).toBeNull();
    expect(normalizeCountryCode(null)).toBeNull();
    expect(normalizeCountryCode("ZZ")).toBeNull();
  });

  it("knows which countries Stripe can pay out to", () => {
    expect(STRIPE_CONNECT_COUNTRIES.has("US")).toBe(true);
    expect(STRIPE_CONNECT_COUNTRIES.has("EG")).toBe(false);
    expect(countryNameFor("EG")).toBe("Egypt");
  });
});

describe("createStripeConnectLink", () => {
  it("normalizes a legacy country name before talking to Stripe", async () => {
    db.sellers.findUnique.mockResolvedValue({
      id: "s1",
      email: "s@example.com",
      country: "Germany",
      stripeId: null,
    });
    stripeMock.accounts.create.mockResolvedValue({ id: "acct_1" });
    stripeMock.accountLinks.create.mockResolvedValue({ url: "https://stripe.test/x" });

    const res = makeRes();
    await createStripeConnectLink({ seller: { id: "s1" } } as any, res, jest.fn());

    expect(stripeMock.accounts.create).toHaveBeenCalledWith(
      expect.objectContaining({ country: "DE" }),
      // Keyed on the seller and the body: a retry after a timeout replays the
      // account Stripe already created, and a corrected attempt (a different
      // body) gets a different key so it is not refused as an idempotency
      // conflict.
      { idempotencyKey: expect.stringMatching(/^connect-account-s1-[0-9a-f]{16}$/) },
    );
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("says plainly that Stripe cannot pay out to an unsupported country", async () => {
    db.sellers.findUnique.mockResolvedValue({
      id: "s1",
      email: "s@example.com",
      country: "Egypt",
      stripeId: null,
    });
    const next = jest.fn();

    await createStripeConnectLink({ seller: { id: "s1" } } as any, makeRes(), next);

    expect(stripeMock.accounts.create).not.toHaveBeenCalled();
    expect(next.mock.calls[0][0].message).toMatch(/not available in Egypt/);
  });

  it("surfaces a Stripe failure instead of pretending it worked", async () => {
    db.sellers.findUnique.mockResolvedValue({
      id: "s1",
      email: "s@example.com",
      country: "US",
      stripeId: null,
    });
    stripeMock.accounts.create.mockRejectedValue(new Error("invalid capability"));
    const next = jest.fn();

    await createStripeConnectLink({ seller: { id: "s1" } } as any, makeRes(), next);

    expect(next.mock.calls[0][0].message).toMatch(/invalid capability/);
  });
});
