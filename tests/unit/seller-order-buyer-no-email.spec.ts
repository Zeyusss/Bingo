// Row 350, as a guard rather than a fix: a seller does not see the buyer's
// email, and cannot search by it.
//
// The decision lives in a comment above the projection that implements it
// (ORDER_SELLER_BUYER_VIEW, orders.ts), and a comment is not a control. This
// file is green on the base commit it was written against, and it fixes
// nothing: it exists so that a future change that widens the seller's view, adds
// an email arm to the search, or stops picking the buyer down to the seller's
// fields fails here instead of quietly handing a seller the address they could
// use to take the sale off the platform.
//
// The third assertion is the one that matters: it drives a seller-role request
// through the router and reads the answer. The first two pin the query builder
// and the projection; a query can be widened without the answer changing (the
// response picks the buyer down to the seller's fields) and the answer is what
// the seller actually receives.
// The route module imports every order controller, and each of them builds a
// Stripe client at import time. None of them is called here; the class exists so
// the import graph resolves without a key.
jest.mock("stripe", () => {
  return class StripeMock {
    webhooks = { constructEvent: jest.fn() };
    constructor(_key?: string, _options?: unknown) {}
  };
}, { virtual: true });

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    incr: jest.fn().mockResolvedValue(1),
    pexpire: jest.fn().mockResolvedValue(1),
    pttl: jest.fn().mockResolvedValue(60_000),
    decr: jest.fn().mockResolvedValue(0),
    del: jest.fn().mockResolvedValue(1),
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue("OK"),
    ttl: jest.fn().mockResolvedValue(60),
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({
    info: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }),
}));

// The guards are not what this test is about: they are replaced by a pass-through
// that puts the seller on the request the way isSeller does, so what runs is the
// route's controller and what is read is its answer.
jest.mock("@packages/middleware/isAuthenticated", () => ({
  __esModule: true,
  default: (_req: any, _res: any, next: any) => next(),
}));
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({
  __esModule: true,
  default: (_req: any, _res: any, next: any) => next(),
}));
jest.mock("@packages/middleware/authorizeRoles", () => ({
  isSeller: (req: any, _res: any, next: any) => {
    req.seller = { id: "seller-1" };
    next();
  },
  isAdmin: (_req: any, _res: any, next: any) => next(),
  hasUserAccount: (_req: any, _res: any, next: any) => next(),
}));

const BUYER_EMAIL = "buyer@example.com";

const orderRows = [
  {
    id: "order-1",
    status: "Paid",
    deliveryStatus: "Ordered",
    total: 500,
    createdAt: new Date("2026-12-01T10:00:00Z"),
    // The row the database would hand back if the query asked for everything:
    // the answer must not carry the address even then.
    user: { id: "buyer-1", name: "Buyer One", email: BUYER_EMAIL, avatar: null },
    items: [],
  },
];
const ordersFindMany = jest.fn(async () => orderRows);
const ordersCount = jest.fn(async () => orderRows.length);
jest.mock("@packages/libs/prisma", () => {
  const model = (name: string) =>
    new Proxy(
      {},
      {
        get: (_t, method: string) => {
          if (name === "orders" && method === "findMany") return ordersFindMany;
          if (name === "orders" && method === "count") return ordersCount;
          if (name === "shops" && method === "findUnique") return async () => ({ id: "shop-1" });
          return async () => null;
        },
      },
    );
  return {
    __esModule: true,
    default: new Proxy(
      {},
      {
        get: (_t, name: string) =>
          name === "$transaction" ? (work: any) => work({}) : model(name),
      },
    ),
  };
});

import http from "node:http";
import express from "express";
import router from "../../apps/order-service/src/routes/order.routes";
import { orderSellerBuyerSelect } from "../../apps/order-service/src/controllers/order/orders";

let server: http.Server;
let port = 0;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api", router);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  port = (server.address() as any).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe("row 350: a seller does not see the buyer's email", () => {
  it("selects the buyer without the address", () => {
    const select = orderSellerBuyerSelect();
    expect(select).not.toHaveProperty("email");
    expect(Object.keys(select).sort()).toEqual(["avatar", "id", "name"]);
  });

  it("builds no email arm for a search that looks like an address", async () => {
    const response = await fetch(
      `http://127.0.0.1:${port}/api/get-seller-orders?search=${encodeURIComponent(BUYER_EMAIL)}`,
      { headers: { authorization: "Bearer seller-token" } },
    );

    expect(response.status).toBe(200);
    expect(ordersFindMany).toHaveBeenCalledTimes(1);
    // The mock takes no declared arguments, so its call tuple is typed empty; the
    // shape read here is the one the router passes, stated once instead of cast twice.
    const calls = ordersFindMany.mock.calls as unknown as [{ where?: unknown }][];
    const where = calls[0]?.[0]?.where;
    // Whatever the search builds, none of it is a match on the buyer's address.
    expect(JSON.stringify(where)).not.toContain("email");
  });

  it("answers a seller with no address in the buyer, even when the row carried one", async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/get-seller-orders`, {
      headers: { authorization: "Bearer seller-token" },
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.orders).toHaveLength(1);
    expect(body.orders[0].user).toEqual({
      id: "buyer-1",
      name: "Buyer One",
      avatar: null,
    });
    expect(body.orders[0].user).not.toHaveProperty("email");
    // And not anywhere else in the answer either: a field added beside the buyer
    // would leak the same address without the key ever appearing on it.
    expect(JSON.stringify(body)).not.toContain(BUYER_EMAIL);
  });
});
