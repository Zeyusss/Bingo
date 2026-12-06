// Card payments: the checks that run before a payment intent is created.
jest.mock("stripe", () => {
  return class StripeMock {
    webhooks = { constructEvent: jest.fn() };
    accounts = {
      retrieve: jest.fn(async () => ({
        id: "acct_mock",
        charges_enabled: true,
        payouts_enabled: true,
      })),
    };
    paymentIntents = {
      create: jest.fn().mockResolvedValue({ id: "pi_1", client_secret: "secret_123" }),
      retrieve: jest.fn(),
      update: jest.fn(),
    };
    constructor() {
      // the controller builds one client at import time; keep it for assertions
      (globalThis as any).__stripe = this;
    }
  };
}, { virtual: true });


jest.mock("../../apps/order-service/src/utils/resolve-cart-pricing", () => {
  const actual = jest.requireActual(
    "../../apps/order-service/src/utils/resolve-cart-pricing",
  );
  return {
    ...actual,
    revalidateSessionTotal: jest.fn().mockResolvedValue(undefined),
  };
});

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn(), expire: jest.fn() },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    products: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
    },
    cart_items: { findMany: jest.fn().mockResolvedValue([]), delete: jest.fn(), update: jest.fn(), deleteMany: jest.fn() },
    productAnalytics: { upsert: jest.fn() },
    userAnalytics: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    shops: { findMany: jest.fn() },
    notifications: { create: jest.fn() },
    users: { findFirst: jest.fn() },
  },
}));

jest.mock("@packages/mail", () => ({
  sendEmail: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }),
}));

import redis from "@packages/libs/redis";
import { createPaymentIntent } from "../../apps/order-service/src/controllers/order";
import { revalidateSessionTotal, PriceChangedError } from "../../apps/order-service/src/utils/resolve-cart-pricing";

const mockedRedis = redis as any;

const session = {
  userId: "user-1",
  sellers: [{ stripeAccountId: "acct_1" }],
  totalAmount: 200,
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

const call = async (body: any, user: any = { id: "user-1" }) => {
  const res = makeRes();
  const next = jest.fn();
  await createPaymentIntent({ body, user } as any, res, next);
  return { res, next };
};

const validBody = {
  amount: 200,
  sellerStripeAccountId: "acct_1",
  sessionId: "session-1",
};

beforeEach(() => {
  jest.clearAllMocks();
  mockedRedis.get.mockResolvedValue(JSON.stringify(session));
});

describe("createPaymentIntent", () => {
  it("asks for a session id", async () => {
    const { res } = await call({ amount: 200, sellerStripeAccountId: "acct_1" });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockedRedis.get).not.toHaveBeenCalled();
  });

  it("asks the seller to finish Stripe onboarding first", async () => {
    const { res } = await call({ amount: 200, sessionId: "session-1" });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockedRedis.get).not.toHaveBeenCalled();
  });

  it("rejects a session that does not exist", async () => {
    mockedRedis.get.mockResolvedValue(null);

    const { res } = await call(validBody);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it("rejects a session that belongs to someone else", async () => {
    const { res } = await call(validBody, { id: "user-2" });

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it("rejects a seller that is not part of this checkout", async () => {
    const { res } = await call({ ...validBody, sellerStripeAccountId: "acct_other" });

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it("refuses a card payment for a cart from several shops", async () => {
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({
        ...session,
        sellers: [{ stripeAccountId: "acct_1" }, { stripeAccountId: "acct_2" }],
      }),
    );

    const { res } = await call(validBody);

    expect(res.status).toHaveBeenCalledWith(400);
    const stripeMock = (globalThis as any).__stripe;
    expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
  });

  it("answers 409 when prices changed since the session started", async () => {
    (revalidateSessionTotal as jest.Mock).mockRejectedValueOnce(new PriceChangedError());

    const { res, next } = await call(validBody);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(next).not.toHaveBeenCalled();
    expect((globalThis as any).__stripe.paymentIntents.create).not.toHaveBeenCalled();
  });

  it("rejects an amount the client made up", async () => {
    const { res } = await call({ ...validBody, amount: 1 });

    expect(res.status).toHaveBeenCalledWith(400);
    // The body carries a sentence a client can show, and a code it can act on.
    // The status stays 400: an amount the client made up is a malformed request,
    // not a conflict with the server's state (that is the 409 above, for a total
    // that changed under the buyer).
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message:
        "The amount does not match this checkout's total. Reload the checkout and try again.",
      code: "amount_mismatch",
    });
  });

  it("rejects a total below the minimum", async () => {
    mockedRedis.get.mockResolvedValue(JSON.stringify({ ...session, totalAmount: 20 }));

    const { res } = await call({ ...validBody, amount: 20 });

    expect(res.status).toHaveBeenCalledWith(400);
  });


  it("400s before creating an intent when the seller cannot take card payments", async () => {
    (globalThis as any).__stripe.accounts.retrieve.mockResolvedValueOnce({
      id: "acct_1",
      charges_enabled: false,
      payouts_enabled: false,
    });

    const { res } = await call(validBody);

    expect(res.status).toHaveBeenCalledWith(400);
    expect((globalThis as any).__stripe.paymentIntents.create).not.toHaveBeenCalled();
  });

  it("creates the intent for the session total with the platform fee", async () => {
    const { res } = await call(validBody);

    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_123" });
    expect((globalThis as any).__stripe.paymentIntents.create).toHaveBeenCalledWith(
      {
        amount: 20000,
        currency: "EGP",
        allowed_payment_method_types: ["card"],
        application_fee_amount: 2000,
        transfer_data: { destination: "acct_1" },
        metadata: { sessionId: "session-1", userId: "user-1" },
      },
      { idempotencyKey: "pi-session-1-20000" },
    );
    // the session remembers the intent so retries and the webhook can match it
    expect(mockedRedis.set).toHaveBeenCalledWith(
      "payment-session:session-1",
      expect.stringContaining('"paymentIntentId":"pi_1"'),
      "KEEPTTL",
    );
  });

  it("reuses the session's open intent instead of minting a second one", async () => {
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_existing" }),
    );
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_existing",
      status: "requires_payment_method",
      amount: 20000,
      client_secret: "secret_existing",
    });

    const { res } = await call(validBody);

    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_existing" });
    expect((globalThis as any).__stripe.paymentIntents.create).not.toHaveBeenCalled();
    expect((globalThis as any).__stripe.paymentIntents.update).not.toHaveBeenCalled();
  });

  it("updates the amount when the cart total changed on the same intent", async () => {
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_existing" }),
    );
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_existing",
      status: "requires_confirmation",
      amount: 15000,
      client_secret: "secret_existing",
    });

    const { res } = await call(validBody);

    expect((globalThis as any).__stripe.paymentIntents.update).toHaveBeenCalledWith(
      "pi_existing",
      { amount: 20000, application_fee_amount: 2000 },
    );
    expect((globalThis as any).__stripe.paymentIntents.create).not.toHaveBeenCalled();
    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_existing" });
  });

  it("mints a fresh intent when the stored one can no longer be paid", async () => {
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_canceled" }),
    );
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_canceled",
      status: "canceled",
    });

    const { res } = await call(validBody);

    expect((globalThis as any).__stripe.paymentIntents.create).toHaveBeenCalled();
    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_123" });
  });

  // Stripe answers a repeated idempotency key with the object it already holds.
  // Keyed only on session and amount, a replacement recomputed the dead intent's
  // key and Stripe handed back its secret: the buyer got a payment form that
  // could never be confirmed. The intent being replaced is what makes the key
  // new, and it is the only thing that can, because an intent id is minted once
  // and a session never points back at one it has left.
  it("keys a replacement on the intent it replaces", async () => {
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_canceled" }),
    );
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_canceled",
      status: "canceled",
    });

    await call(validBody);

    expect((globalThis as any).__stripe.paymentIntents.create).toHaveBeenCalledWith(
      expect.anything(),
      { idempotencyKey: "pi-session-1-20000-replacing-pi_canceled" },
    );
  });

  // Two requests can read the session before either writes its replacement. Both
  // compute the key from what the session stored, so both ask for the same one
  // and Stripe creates a single intent rather than two that could both be paid.
  it("computes the same key for a duplicate that raced the replacement", async () => {
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_canceled" }),
    );
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_canceled",
      status: "canceled",
    });

    await call(validBody);
    await call(validBody);

    const keys = (globalThis as any).__stripe.paymentIntents.create.mock.calls.map(
      (c: any[]) => c[1].idempotencyKey,
    );
    expect(keys).toEqual([
      "pi-session-1-20000-replacing-pi_canceled",
      "pi-session-1-20000-replacing-pi_canceled",
    ]);
  });
});
