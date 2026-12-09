/**
 * @jest-environment node
 */
// The two buckets on the reconciliation queue routes, driven rather than read (row 1193).
//
// The question this file exists to answer: does the limiter in front of the admin guard actually
// bound anything, and does the account bucket behind it still refuse at its own ceiling? A
// dismissal that says "the limiter is right there" without a run behind it is the same object as
// the comment it just refused, so both numbers below are produced by driving the middleware the
// routes register, not by reading its configuration back.
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: {} }));

import fs from "fs";
import path from "path";
import { rateLimit } from "express-rate-limit";
import {
  ADMIN_CASE_ADDRESS_KEY,
  ADMIN_CASE_ADDRESS_LIMIT,
  ADMIN_CASE_ADDRESS_MESSAGE,
  ADMIN_CASE_LIMIT,
} from "../../apps/order-service/src/middleware/rateLimiter";

const routeFile = fs.readFileSync(
  path.join(__dirname, "../../apps/order-service/src/routes/order.routes.ts"),
  "utf8",
);

const registration = (path_: string) => {
  const at = routeFile.indexOf(`"${path_}"`);
  expect(at).toBeGreaterThan(-1);
  return routeFile.slice(at, routeFile.indexOf(");", at));
};

const accountStoreFor: Record<string, string> = {
  "/admin-reconciliation-work-items": "order-admin-reconciliation-work-items",
  "/admin-reconciliation-work-items/:id/take": "order-admin-take-reconciliation-work-item",
  "/admin-reconciliation-work-items/:id/decide": "order-admin-decide-reconciliation-work-item",
};

const addressStoreOf = (route: string) => `${accountStoreFor[route]}-address`;

const storesIn = (block: string) =>
  [...block.matchAll(/new RedisRateLimitStore\("([^"]+)"\)/g)].map((match) => match[1]);

// The middleware the routes register, with the numbers the routes register, on an in-memory
// store. The store itself is Redis in production and is pinned by name in
// reconciliation-work-items.spec.ts; what this file needs is the counting.
const limiterWith = (config: {
  windowMs: number;
  max: number;
  keyGenerator: (req: any) => string;
  message?: any;
}) =>
  rateLimit({
    windowMs: config.windowMs,
    max: config.max,
    keyGenerator: config.keyGenerator,
    standardHeaders: true,
    legacyHeaders: false,
    message: config.message,
    validate: false,
  });

const request = (ip: string, userId?: string) =>
  ({
    ip,
    headers: {},
    socket: { remoteAddress: ip },
    ...(userId ? { user: { id: userId } } : {}),
  }) as any;

// 200 when the limiter called next, 429 when it answered instead.
const drive = (limiter: any, req: any): Promise<number> =>
  new Promise((resolve) => {
    const res: any = {
      headers: {} as Record<string, any>,
      setHeader(name: string, value: any) {
        res.headers[name] = value;
        return res;
      },
      getHeader(name: string) {
        return res.headers[name];
      },
      status(code: number) {
        res.statusCode = code;
        return res;
      },
      send() {
        resolve(res.statusCode ?? 200);
        return res;
      },
      json() {
        resolve(res.statusCode ?? 200);
        return res;
      },
      end() {
        resolve(res.statusCode ?? 200);
        return res;
      },
    };
    limiter(req, res, () => resolve(200));
  });

const driveTimes = async (limiter: any, req: any, times: number) => {
  const codes: number[] = [];
  for (let i = 0; i < times; i += 1) codes.push(await drive(limiter, req));
  return codes;
};

describe("the network bucket in front of the admin guard", () => {
  it("allows 120 from one address and refuses the 121st", async () => {
    const limiter = limiterWith({
      windowMs: ADMIN_CASE_ADDRESS_LIMIT.windowMs,
      max: ADMIN_CASE_ADDRESS_LIMIT.max,
      keyGenerator: ADMIN_CASE_ADDRESS_KEY,
      message: ADMIN_CASE_ADDRESS_MESSAGE,
    });

    const codes = await driveTimes(limiter, request("203.0.113.7"), 121);

    expect(codes.slice(0, 120).every((code) => code === 200)).toBe(true);
    expect(codes[120]).toBe(429);
  });

  it("refuses in the network's words, not the account's", async () => {
    const limiter = limiterWith({
      windowMs: ADMIN_CASE_ADDRESS_LIMIT.windowMs,
      max: ADMIN_CASE_ADDRESS_LIMIT.max,
      keyGenerator: ADMIN_CASE_ADDRESS_KEY,
      message: ADMIN_CASE_ADDRESS_MESSAGE,
    });

    await driveTimes(limiter, request("203.0.113.8"), 120);
    const answer = await new Promise<any>((resolve) => {
      const res: any = {
        headers: {},
        setHeader() {
          return res;
        },
        getHeader() {
          return undefined;
        },
        status(code: number) {
          res.statusCode = code;
          return res;
        },
        send(body: any) {
          resolve(body);
          return res;
        },
        json(body: any) {
          resolve(body);
          return res;
        },
      };
      limiter(request("203.0.113.8"), res, () => resolve("allowed"));
    });

    expect(answer.message).toBe(
      "Too many reconciliation requests from this network. Please wait a minute before trying again.",
    );
    // Not the account bucket's words: the admin reading this may not be the one whose loop
    // spent the allowance.
    expect(answer.message).not.toContain("queue reads");
    expect(answer.retryAfter).toBe(60);
  });

  it("counts one address once, so a second address has its own allowance", async () => {
    const limiter = limiterWith({
      windowMs: ADMIN_CASE_ADDRESS_LIMIT.windowMs,
      max: ADMIN_CASE_ADDRESS_LIMIT.max,
      keyGenerator: ADMIN_CASE_ADDRESS_KEY,
    });

    const first = await driveTimes(limiter, request("198.51.100.4"), 120);
    expect(first.every((code) => code === 200)).toBe(true);
    // A different address is a different bucket, which is what makes the key an address.
    expect(await drive(limiter, request("198.51.100.5"))).toBe(200);
    expect(await drive(limiter, request("198.51.100.4"))).toBe(429);
  });

  it("refuses the 21st on the account bucket, which is unchanged", async () => {
    const limiter = limiterWith({
      windowMs: ADMIN_CASE_LIMIT.windowMs,
      max: ADMIN_CASE_LIMIT.max,
      keyGenerator: ADMIN_CASE_LIMIT.key,
    });

    const codes = await driveTimes(limiter, request("203.0.113.9", "admin_1"), 21);

    expect(codes.slice(0, 20).every((code) => code === 200)).toBe(true);
    expect(codes[20]).toBe(429);
  });

  it("gives two admins behind one address a bucket each on the account limiter", async () => {
    const limiter = limiterWith({
      windowMs: ADMIN_CASE_LIMIT.windowMs,
      max: ADMIN_CASE_LIMIT.max,
      keyGenerator: ADMIN_CASE_LIMIT.key,
    });

    await driveTimes(limiter, request("203.0.113.10", "admin_1"), 20);
    expect(await drive(limiter, request("203.0.113.10", "admin_1"))).toBe(429);
    // The same address, another account: the account bucket does not bind them together, which
    // is the reason the network bucket exists as a second layer rather than as a replacement.
    expect(await drive(limiter, request("203.0.113.10", "admin_2"))).toBe(200);
  });
});

describe("the shape the three routes register", () => {
  it("puts the network bucket before the guard and the account bucket after it", () => {
    for (const route of Object.keys(accountStoreFor)) {
      const block = registration(route);
      const network = block.indexOf(addressStoreOf(route));
      const guard = block.indexOf("isAuthenticated");
      // Quoted, so the account store is not found inside the network store's name: the address
      // store is the account store's name with a suffix.
      const account = block.indexOf(`"${accountStoreFor[route]}"`);
      expect(network).toBeGreaterThan(-1);
      expect(guard).toBeGreaterThan(-1);
      expect(account).toBeGreaterThan(-1);
      // The address bucket has no account to key on, so it must run before the guard that
      // resolves one; the account bucket must run after it, or its key would be the address.
      expect(network).toBeLessThan(guard);
      expect(account).toBeGreaterThan(guard);
    }
  });

  it("keeps the account bucket before the CSRF check on the two writes", () => {
    for (const route of [
      "/admin-reconciliation-work-items/:id/take",
      "/admin-reconciliation-work-items/:id/decide",
    ]) {
      const block = registration(route);
      expect(block.indexOf(`"${accountStoreFor[route]}"`)).toBeLessThan(block.indexOf("adminCsrf"));
    }
  });

  it("gives each route its own network bucket, and six stores in total", () => {
    const all: string[] = [];
    for (const route of Object.keys(accountStoreFor)) {
      const stores = storesIn(registration(route));
      expect(stores).toContain(accountStoreFor[route]);
      expect(stores).toContain(addressStoreOf(route));
      all.push(...stores);
    }
    // Three routes, two buckets each, and no store name used twice: a shared network bucket would
    // let a burst of queue reads refuse the claim and strand an admin mid-task.
    expect(all.length).toBe(6);
    expect(new Set(all).size).toBe(6);
  });
});
