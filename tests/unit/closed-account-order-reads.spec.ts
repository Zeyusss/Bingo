// Row 26. An admin deleting a buyer soft-deletes the users row alone - the orders
// stay on purpose so a seller can still fulfil what was paid for - and this
// middleware then refused the buyer at the door. So a buyer whose account was
// closed could not reach the orders they had paid for: no tracking, no cancel
// while it was still cancellable, no return request, while the return window ran
// from delivery.
//
// The allowance is narrow on purpose and these cases pin both sides of it: the
// two buyer order reads let a deleted row be an identity, and everything else
// still answers exactly what it answered before.
jest.mock("stripe", () => ({
  __esModule: true,
  default: class Stripe {
    constructor() {}
  },
}));

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
}));

const findUser = jest.fn();
const findSeller = jest.fn();
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    order_events: { findMany: jest.fn(async () => []) },
    users: { findUnique: (...a: any[]) => findUser(...a) },
    sellers: { findUnique: (...a: any[]) => findSeller(...a) },
    orders: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn(), findUnique: jest.fn() },
    order_cases: { findMany: jest.fn().mockResolvedValue([]), aggregateRaw: jest.fn(async () => []) },
    // The list's rows now carry the order's headline, folded from its log, so the read asks
    // for the page's events (already mocked above) and for the cash rows that name a hand
    // payout.
    ledger_entries: { findMany: jest.fn().mockResolvedValue([]) },
  },
}));

jest.mock("@packages/error-handler", () => ({
  NotFoundError: class NotFoundError extends Error {},
  ValidationError: class ValidationError extends Error {},
  AuthError: class AuthError extends Error {},
}));

import fs from "fs";
import path from "path";
import jwt from "jsonwebtoken";
import prisma from "@packages/libs/prisma";
import isAuthenticated from "../../packages/middleware/isAuthenticated";
import { allowClosedAccountOrderReads } from "../../packages/middleware/closed-account-order-reads";
import orderRoutes from "../../apps/order-service/src/routes/order.routes";
import {
  getOrderDetails,
  getUserOrders,
} from "../../apps/order-service/src/controllers/order/orders";
import { MONEY_REFUSALS } from "@packages/utils/money-refusal-copy";

process.env.ACCESS_TOKEN_SECRET = "test-secret";

const db = prisma as any;

const sign = (id: string, role: string, tv: number) =>
  jwt.sign({ id, role, tv }, "test-secret", { expiresIn: "15m" });

const buyer = {
  id: "buyer-1",
  role: "user",
  tokenVersion: 4,
  isBlocked: false,
  isDeleted: true,
  deletedAt: null,
  avatar: null,
};

const paidOrder = {
  id: "order-1",
  userId: "buyer-1",
  status: "Paid",
  total: 120,
  createdAt: new Date("2026-12-01T10:00:00Z"),
};

const run = async (mountAllowance: boolean) => {
  const req: any = {
    headers: {},
    cookies: { access_token: sign("buyer-1", "user", 4) },
  };
  const res: any = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
  const next = jest.fn();
  if (mountAllowance) await allowClosedAccountOrderReads(req, res, () => {});
  await isAuthenticated(req, res, next);
  return { req, res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  findUser.mockResolvedValue(buyer);
  findSeller.mockResolvedValue(null);
  db.orders.findMany.mockResolvedValue([paidOrder]);
});

describe("a closed buyer on a route that opted in", () => {
  it("is an identity, and its own order list returns the order it paid for", async () => {
    const { req, res, next } = await run(true);

    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
    expect(req.user.id).toBe("buyer-1");

    const listRes: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    await getUserOrders({ user: req.user, query: {} } as any, listRes, jest.fn());

    expect(listRes.status).toHaveBeenCalledWith(200);
    const body = listRes.json.mock.calls[0][0];
    expect(body.orders).toHaveLength(1);
    expect(body.orders[0].id).toBe("order-1");
    // The list is still scoped to the caller's own row. The owner column now rides inside `AND`,
    // because the read names both types it can hold, so the arm that carries the caller's id is
    // what this pins.
    expect(db.orders.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { isDeleted: false, AND: [{ userId: "buyer-1" }] } }),
    );
  });
});

describe("the marker is only safe because the handler scopes to the caller", () => {
  // The allowance lets a deleted row be an identity on /get-order-details/:id,
  // so the ownership check inside getOrderDetails is what stops it becoming a
  // read-any-order-by-id. This is the case that proves that check is there: the
  // same request a live buyer would make for someone else's order.
  const otherBuyersOrder = {
    id: "order-2",
    userId: "buyer-2",
    status: "Paid",
    total: 80,
    items: [],
  };

  const askFor = async (asDeleted: boolean) => {
    db.orders.findUnique.mockResolvedValue(otherBuyersOrder);
    const req: any = {
      params: { id: "64b7f0f0f0f0f0f0f0f0f0f0" },
      query: {},
      role: "user",
      user: { id: "buyer-1", isDeleted: asDeleted },
    };
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    const next = jest.fn();
    await getOrderDetails(req, res, next);
    return { res, next };
  };

  it("refuses a closed buyer asking for another buyer's order, exactly as it refuses a live one", async () => {
    const closed = await askFor(true);
    const live = await askFor(false);

    expect(closed.res.status).toHaveBeenCalledWith(403);
    expect(closed.res.json).toHaveBeenCalledWith({ message: MONEY_REFUSALS.orderOtherAccountRead });
    expect(closed.next).not.toHaveBeenCalled();
    // The live buyer gets the identical refusal, which is what makes the
    // allowance a widening of nothing.
    expect(live.res.status).toHaveBeenCalledWith(403);
    expect(live.res.json).toHaveBeenCalledWith({ message: MONEY_REFUSALS.orderOtherAccountRead });
    expect(live.next).not.toHaveBeenCalled();
  });
});

describe("a closed buyer everywhere else", () => {
  it("is refused exactly as before when the route did not opt in", async () => {
    const { res, next } = await run(false);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      message: "Account has been suspended or deleted.",
    });
  });
});

describe("the boundary is the route table, not a habit", () => {
  const layers: any[] = (orderRoutes as any).stack.filter((layer: any) => layer.route);
  const routes = layers.map((layer) => ({
    path: layer.route.path as string,
    methods: Object.keys(layer.route.methods) as string[],
    handlers: layer.route.stack.map((step: any) => step.handle) as unknown[],
  }));

  it("mounts the allowance on the two buyer order reads, and on nothing else", () => {
    const mounted = routes
      .filter((route) => route.handlers.includes(allowClosedAccountOrderReads))
      .map((route) => `${route.methods.join(",")} ${route.path}`)
      .sort();

    expect(mounted).toEqual(["get /get-order-details/:id", "get /get-user-orders"]);
  });

  it("is imported by that route file and no other", () => {
    // The route-table case above reads order.routes.ts only, so a second router
    // mounting the marker would work and stay invisible. Walking the imports
    // closes that: the module has exactly two importers - the guard that reads
    // the predicate, and the route file that mounts it.
    const root = path.join(__dirname, "../..");
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!/\.(ts|tsx|js)$/.test(entry.name)) continue;
        const text = fs.readFileSync(full, "utf8");
        if (/from ["'][^"']*closed-account-order-reads["']/.test(text)) {
          hits.push(path.relative(root, full));
        }
      }
    };
    for (const dir of ["apps", "packages"]) walk(path.join(root, dir));

    expect(hits.sort()).toEqual([
      "apps/order-service/src/routes/order.routes.ts",
      "packages/middleware/isAuthenticated.ts",
    ]);
  });

  it("keeps the allowance off every write route", () => {
    const onWrites = routes.filter(
      (route) =>
        route.handlers.includes(allowClosedAccountOrderReads) &&
        route.methods.some((method) => method !== "get"),
    );
    expect(onWrites).toEqual([]);
  });
});
