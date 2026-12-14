// Row 314, the HTTP half. #624 put the refusal in the resolver and its tests
// call the resolver directly with Prisma mocked, so nothing proved the refusal
// reaches a client as a 400 through the route. This mounts the real order router
// and the real error middleware on an express app and posts a crafted body at
// it, the way a script would.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(async () => null), set: jest.fn(), del: jest.fn() },
}));
jest.mock("@packages/libs/redis/rate-limit-store", () => ({
  RedisRateLimitStore: class {
    init() {}
    increment() {
      return { totalHits: 1, resetTime: new Date() };
    }
    decrement() {}
    resetKey() {}
  },
}));
jest.mock("@packages/libs/prisma", () => {
  const pass = jest.fn();
  const model = () => ({ findFirst: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn(), count: jest.fn() });
  const prisma: any = {
    address: model(),
    products: model(),
    orders: model(),
    shops: model(),
    users: model(),
    help_requests: model(),
    order_cases: model(),
    notifications: model(),
    $transaction: jest.fn(async (fn: any) => fn(prisma)),
  };
  prisma.__pass = pass;
  return { __esModule: true, default: prisma };
});
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({
    info: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    success: jest.fn(),
    debug: jest.fn(),
  }),
}));
// The session under test is about the cart, not about who is asking: the auth
// middleware is replaced by one that sets the buyer and lets the request through.
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.user = { id: "buyer-1" };
    next();
  },
}));
jest.mock("@packages/middleware/isAuthenticated", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.user = { id: "buyer-1" };
    next();
  },
}));
jest.mock("@packages/middleware/authorizeRoles", () => ({
  __esModule: true,
  hasUserAccount: (_req: any, _res: any, next: any) => next(),
  isAdmin: (_req: any, _res: any, next: any) => next(),
  isSeller: (_req: any, _res: any, next: any) => next(),
}));
jest.mock("@packages/middleware/closed-account-order-reads", () => ({
  allowClosedAccountOrderReads: (_req: any, _res: any, next: any) => next(),
}));
jest.mock("apps/order-service/src/middleware/rateLimiter", () => {
  const passthrough = (_req: any, _res: any, next: any) => next();
  return {
    ADMIN_CASE_ADDRESS_LIMIT: { windowMs: 60000, max: 120 },
    ADMIN_CASE_ADDRESS_KEY: () => "ip-test",
    ADMIN_CASE_ADDRESS_MESSAGE: "Too many requests from this network.",
    ADMIN_CASE_LIMIT: {},
    // The case limiters are constructed in the routes file now, so what this
    // module has to hand them is the constants, not the instances.
    CASE_BUYER_LIMIT: { prefix: "order-case-buyer", windowMs: 3_600_000, max: 30, message: "Too many case requests." },
    CASE_SELLER_LIMIT: { prefix: "order-case-seller", windowMs: 3_600_000, max: 60, message: "Too many help request actions." },
    // The admin's read bucket, added when the case read got one of its own. This factory
    // lists every constant the routes file reads at import time, so a new export that is
    // missing here does not fail an assertion - it fails the import, and the whole suite
    // does not run.
    CASE_ADMIN_READ_LIMIT: { prefix: "order-case-admin-read", windowMs: 3_600_000, max: 600, message: "Too many case reads from this account." },
    // The buyer's read bucket, split from the write one so a reload of a failing case screen
    // does not spend the allowance that stops a loop of case creations.
    CASE_BUYER_READ_LIMIT: { prefix: "order-case-buyer-read", windowMs: 3_600_000, max: 120, message: "Too many case page loads." },
    createRateLimiter: () => passthrough,
    couponRateLimiter: passthrough,
    caseAdminRateLimiter: passthrough,
  };
});

import express from "express";
import cookieParser from "cookie-parser";
import type { Server } from "http";
import prisma from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import { errorMiddleware } from "@packages/error-handler/error-middleware";
import router from "../../apps/order-service/src/routes/order.routes";
import { sessionFor } from "../helpers/csrf-session";

const db = prisma as any;

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
    app.use(express.json());
  app.use(cookieParser());
  app.use("/api", router);
  app.use(errorMiddleware);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as any;
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const post = (path: string, body: unknown) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...sessionFor("user").headers },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  jest.clearAllMocks();
  // The buyer owns the address they name.
  db.address.findFirst.mockResolvedValue({ id: "a".repeat(24) });
  // The mug the seller personalises, and the buyer sent no details for it.
  db.products.findMany.mockResolvedValue([
    {
      id: "product-1",
      title: "Personalised Mug",
      shopId: "shop-1",
      stock: 10,
      sale_price: 50,
      regular_price: 80,
      discount_codes: [],
      sizes: [],
      colors: [],
      personalizationEnabled: true,
      personalizationRequired: true,
    },
  ]);
});

describe("a crafted checkout request", () => {
  it("gets a 400 through the route when a required personalization is missing", async () => {
    const res = await post("/api/create-payment-session", {
      cart: [{ id: "product-1", quantity: 1 }],
      selectedAddressId: "a".repeat(24),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.status).toBe("error");
    expect(body.message).toMatch(/personalization details/);
  });

  it("gets a 400 for details that trim to nothing", async () => {
    const res = await post("/api/create-payment-session", {
      cart: [{ id: "product-1", quantity: 1, personalizationData: { text: "   " } }],
      selectedAddressId: "a".repeat(24),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).message).toMatch(/personalization details/);
  });

  it("refuses at cash-on-delivery confirmation when the seller made the details required after the session started", async () => {
    // The other half of the hole, through the real route. Cash on delivery
    // starts from the session route above, so a crafted request is refused
    // there; the confirmation step was a different story. confirmCashOnDelivery
    // re-prices the session through revalidateSessionTotal, and that re-price
    // used to skip the content check, so a session whose product had "required"
    // switched on after it was created still confirmed as an order with nothing
    // for the seller to make. Both callers of the re-price are about to create
    // an order, so the check belongs there. The refusal is a 409, not the 400
    // the first step answers: this session already exists and holds its stock,
    // so the buyer goes back and adds the text rather than restarting.
    (redis as any).get.mockResolvedValue(
      JSON.stringify({
        userId: "buyer-1",
        shippingAddressId: "a".repeat(24),
        cart: [{ id: "product-1", quantity: 1 }],
        totalAmount: 50,
      }),
    );
    db.orders.findMany.mockResolvedValue([
      {
        id: "order-1",
        shop: { sellerId: "seller-1", sellers: { isBlocked: false, isDeleted: false } },
        items: [],
      },
    ]);

    const res = await post("/api/confirm-cod-order", { sessionId: "session-1" });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.message).toMatch(/personalization details/);
    // The sentence has to say where the text goes: the cart page has no field
    // for it, so "add them and check out again" left the buyer nowhere to go.
    expect(body.message).toMatch(/on the product page/);
    // Nothing was placed: no order left pending_payment, nothing completed.
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.orders.update).not.toHaveBeenCalled();
  });
});
