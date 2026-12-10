// The two CodeQL alerts on apps/seller-service/src/routes/seller.routes.ts: GET
// /get-seller/:id (line 77) and GET /get-reviews/:id (line 127) are authorization
// handlers with no limiter in their own chain (js/missing-rate-limiting). Both are
// unauthenticated, so the counter is keyed on the client address.
//
// These tests boot the real limiter on a listening server and assert the status a
// caller actually gets, because the thing that can go wrong here is not the shape
// of the config: it is that the bucket collapses onto one address. With no
// trust-proxy setting in the service, every request through the gateway carries
// the gateway's address, so one bucket becomes a ceiling for the whole site and
// refuses real shoppers. That is worse than the alert, so it is asserted rather
// than assumed:
//   - two client addresses are counted separately (the proxied case),
//   - a forged x-forwarded-for from an untrusted peer buys nothing,
//   - the four routes really share one bucket rather than four,
//   - the service sets trust proxy from the shared ladder, and does not set a hop
//     count that would let a caller pick its own bucket.
//
// What serialized the counting: every request is awaited before the next is sent,
// so the fixed window only ever sees strictly increasing counts, and
// express-rate-limit awaits the store's increment before deciding - each request's
// decision includes the previous request's hit. The store is the fake below, one
// Map keyed by the Redis key, which is what makes the per-key arithmetic visible.
const counts = new Map<string, number>();
const incremented: string[] = [];
const mockRedis = {
  incr: jest.fn(async (key: string) => {
    incremented.push(key);
    const next = (counts.get(key) ?? 0) + 1;
    counts.set(key, next);
    return next;
  }),
  pexpire: jest.fn(async () => 1),
  pttl: jest.fn(async () => 59_000),
  decr: jest.fn(async () => 1),
  del: jest.fn(async () => 1),
};

jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: mockRedis }));

jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import { readFileSync } from "fs";
import { join } from "path";
import express from "express";
import type { Server } from "http";
import { rateLimit } from "express-rate-limit";
import {
  sellerPublicReadOptions,
  SELLER_PUBLIC_READ_MAX,
  SELLER_PUBLIC_READ_STORE,
} from "../../apps/seller-service/src/middleware/publicReadLimiter";
import { parseTrustProxy } from "../../packages/utils/trust-proxy";

// The production default: private and loopback peers are trusted, everyone else is
// not. A test that left trust proxy unset would pass for a different reason than
// production does, so every boot states it.
const DEFAULT_TRUST_PROXY = parseTrustProxy(undefined);

const PUBLIC_READ_PATHS = [
  "/api/get-seller/:id",
  "/api/get-seller-products/:id",
  "/api/get-seller-events/:id",
  "/api/get-reviews/:id",
];

// The four routes exactly as seller.routes.ts mounts them: the limiter, then the
// handler. Each path gets its own rateLimit(...) call, the way the route file
// does, so "one bucket" is proved by the counter and not by a shared object.
const boot = async (
  max: number = SELLER_PUBLIC_READ_MAX,
  trustProxy: string | number | boolean = DEFAULT_TRUST_PROXY,
  paths: string[] = ["/api/get-seller/:id"],
) => {
  const app = express();
  app.set("trust proxy", trustProxy);
  for (const path of paths) {
    app.get(path, rateLimit(sellerPublicReadOptions(max)), (req, res) => {
      res.status(200).json({ success: true, id: req.params.id });
    });
  }
  const server: Server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const port = (server.address() as any).port;
  return { server, base: `http://127.0.0.1:${port}` };
};

const get = (base: string, path: string, forwardedFor?: string) =>
  fetch(`${base}${path}`, {
    headers: forwardedFor ? { "x-forwarded-for": forwardedFor } : {},
  });

let open: Server[] = [];

afterEach(() => {
  open.forEach((server) => server.close());
  open = [];
  counts.clear();
  incremented.length = 0;
  jest.clearAllMocks();
});

it("refuses the request over the ceiling and lets the ones under it through", async () => {
  const { server, base } = await boot(3);
  open.push(server);

  const statuses: number[] = [];
  for (let i = 0; i < 5; i += 1) {
    statuses.push((await get(base, "/api/get-seller/s1", "203.0.113.5")).status);
  }
  expect(statuses).toEqual([200, 200, 200, 429, 429]);

  const refused = await get(base, "/api/get-seller/s1", "203.0.113.5");
  expect(refused.status).toBe(429);
  expect(await refused.json()).toMatchObject({
    success: false,
    message: expect.stringMatching(/Too many shop page requests/),
    retryAfter: 60,
  });
  // The headers a client is supposed to be able to read the ceiling from. Retry-After
  // is the store's remaining window (59s here, from the fake's pttl), so it is
  // asserted as a real wait rather than a fixed number.
  const retryAfter = Number(refused.headers.get("retry-after"));
  expect(retryAfter).toBeGreaterThan(0);
  expect(retryAfter).toBeLessThanOrEqual(60);
  expect(refused.headers.get("ratelimit-limit")).toBe("3");
});

it("reads the ceiling from RATE_LIMIT_SELLER_PUBLIC_READS_MAX, and falls back to 120 when it cannot", () => {
  // The number is a deploy knob because one bucket covers four routes and a shop
  // page view costs three reads: a shared address - an office, a campus, a carrier
  // NAT - gets about forty page views a minute between everyone behind it. An
  // operator raising it must not be able to turn the ceiling into NaN, which
  // express-rate-limit reads as no limit at all.
  const reload = (): number => {
    let value = 0;
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const fresh = require("../../apps/seller-service/src/middleware/publicReadLimiter") as {
        SELLER_PUBLIC_READ_MAX: number;
      };
      value = fresh.SELLER_PUBLIC_READ_MAX;
    });
    return value;
  };

  const previous = process.env.RATE_LIMIT_SELLER_PUBLIC_READS_MAX;
  try {
    process.env.RATE_LIMIT_SELLER_PUBLIC_READS_MAX = "240";
    expect(reload()).toBe(240);
    process.env.RATE_LIMIT_SELLER_PUBLIC_READS_MAX = "not a number";
    expect(reload()).toBe(120);
    process.env.RATE_LIMIT_SELLER_PUBLIC_READS_MAX = "0";
    expect(reload()).toBe(120);
    delete process.env.RATE_LIMIT_SELLER_PUBLIC_READS_MAX;
    expect(reload()).toBe(120);
  } finally {
    if (previous === undefined) delete process.env.RATE_LIMIT_SELLER_PUBLIC_READS_MAX;
    else process.env.RATE_LIMIT_SELLER_PUBLIC_READS_MAX = previous;
  }
});

it("gives two client addresses separate buckets", async () => {
  // The guarantee is per address, not the shape of one key string: a crawler that
  // has spent its allowance must not be able to spend anyone else's.
  const { server, base } = await boot(1);
  open.push(server);

  expect((await get(base, "/api/get-seller/s1", "203.0.113.5")).status).toBe(200);
  expect((await get(base, "/api/get-seller/s1", "203.0.113.5")).status).toBe(429);

  // A second address still has its own allowance.
  expect((await get(base, "/api/get-seller/s1", "198.51.100.9")).status).toBe(200);
  expect(new Set(incremented)).toEqual(
    new Set([
      `ratelimit:${SELLER_PUBLIC_READ_STORE}:203.0.113.5`,
      `ratelimit:${SELLER_PUBLIC_READ_STORE}:198.51.100.9`,
    ]),
  );
});

it("folds two addresses inside one IPv6 /56 into one bucket, which is what bounds a rotating client", async () => {
  // ipKeyGenerator's second argument is the only thing bounding an IPv6 caller: a
  // subscriber typically holds a /64, so a /56 is one bucket per subscriber and a
  // /128 would be a fresh bucket per address, which is no bound at all for a client
  // that rotates. 2001:db8:1234:5600::1 and 2001:db8:1234:56ff::1 share the /56.
  const { server, base } = await boot(1);
  open.push(server);

  expect((await get(base, "/api/get-seller/s1", "2001:db8:1234:5600::1")).status).toBe(200);
  // Same /56, different address, and the allowance is already spent.
  expect((await get(base, "/api/get-seller/s1", "2001:db8:1234:56ff::1")).status).toBe(429);
  // Both requests landed on one key, which is the fold working rather than two
  // buckets that happened to refuse.
  expect(new Set(incremented.slice(0, 2)).size).toBe(1);
  // A different /56 still has its own allowance.
  expect((await get(base, "/api/get-seller/s1", "2001:db8:1234:5700::1")).status).toBe(200);
});

it("counts a proxied request as the shopper the gateway forwarded, not as the gateway", async () => {
  // The gateway forwards the client as a single x-forwarded-for entry
  // (apps/api-gateway/src/main.ts:298), and the test client is loopback, which the
  // production default trusts - so this is the real chain, one hop from a trusted
  // peer, and the counter has to land on the shopper's address.
  const { server, base } = await boot(1);
  open.push(server);

  await get(base, "/api/get-seller/s1", "203.0.113.5");
  expect(incremented).toEqual([`ratelimit:${SELLER_PUBLIC_READ_STORE}:203.0.113.5`]);
});

it("ignores a forged x-forwarded-for from a peer outside the trusted ranges", async () => {
  // The direct path: a caller that reaches the service itself and sends a fresh
  // x-forwarded-for on every request. With a hop count each of those is its own
  // bucket and nothing is bounded; with a range list the header is ignored and
  // every request lands on the socket address.
  const { server, base } = await boot(3, "10.0.0.0/8");
  open.push(server);

  for (let i = 0; i < 3; i += 1) {
    expect((await get(base, "/api/get-seller/s1", `198.51.100.${i + 1}`)).status).toBe(200);
  }
  expect((await get(base, "/api/get-seller/s1", "198.51.100.99")).status).toBe(429);
  expect(new Set(incremented)).toEqual(
    new Set([`ratelimit:${SELLER_PUBLIC_READ_STORE}:127.0.0.1`]),
  );
});

it("shares one bucket across the four public reads", async () => {
  // The design claim: a shop page view issues three of these reads, so four
  // separate buckets would hand one page view four allowances and leave a crawler
  // free to walk the catalogue through whichever route it has left.
  const { server, base } = await boot(2, DEFAULT_TRUST_PROXY, PUBLIC_READ_PATHS);
  open.push(server);

  expect((await get(base, PUBLIC_READ_PATHS[0], "203.0.113.5")).status).toBe(200);
  expect((await get(base, PUBLIC_READ_PATHS[1], "203.0.113.5")).status).toBe(200);
  // The allowance is spent, so the other two routes refuse the same address.
  expect((await get(base, PUBLIC_READ_PATHS[2], "203.0.113.5")).status).toBe(429);
  expect((await get(base, PUBLIC_READ_PATHS[3], "203.0.113.5")).status).toBe(429);
  // And a different address is unaffected by it.
  expect((await get(base, PUBLIC_READ_PATHS[3], "198.51.100.9")).status).toBe(200);
});

it("mounts the limiter on all four routes in the route file", () => {
  // The cases above boot their own copy of the route, which stays green with the
  // limiter deleted from seller.routes.ts. This reads the registrations instead.
  const source = readFileSync(
    join(__dirname, "../../apps/seller-service/src/routes/seller.routes.ts"),
    "utf8",
  );
  const routes = source
    .split("\n")
    .filter((line) => line.startsWith("router.get("))
    .map((line) => line.trim());

  // Position, not presence. `router.get(path, handler, rateLimit(...))` still
  // contains the call, still passes every case above, and is not a limiter at all:
  // the controller ends the response before express-rate-limit decides. So the
  // assertion is that the limiter's index in the chain precedes the handler's.
  const PUBLIC_READS = [
    { path: "/get-seller/:id", handler: "getSellerInfo" },
    { path: "/get-seller-products/:id", handler: "getSellerProducts" },
    { path: "/get-seller-events/:id", handler: "getSellerEvents" },
    { path: "/get-reviews/:id", handler: "getShopReviews" },
  ];

  for (const { path, handler } of PUBLIC_READS) {
    const route = routes.find((line) => line.includes(`"${path}"`));
    expect(route).toBeDefined();
    const chain = route as string;
    const limiterAt = chain.indexOf("rateLimit(sellerPublicReadOptions())");
    const handlerAt = chain.indexOf(handler);
    expect({ path, limiterPresent: limiterAt >= 0, handlerPresent: handlerAt >= 0 }).toEqual({
      path,
      limiterPresent: true,
      handlerPresent: true,
    });
    expect({ path, limiterBeforeHandler: limiterAt < handlerAt }).toEqual({
      path,
      limiterBeforeHandler: true,
    });
  }

  // The limiter is written in each chain, not passed as a named instance: the scan
  // does not credit a named reference, and a route carrying one stays flagged
  // (apps/admin-service/src/routes/admin.routes.ts:210-216).
  expect(source).not.toMatch(/sellerPublicReadLimiter\b/);
});

it("sets trust proxy from the shared ladder, and not as a hop count", () => {
  // Without this line the bucket is keyed on the gateway and becomes a site-wide
  // ceiling, which is the failure this change exists to avoid.
  const source = readFileSync(
    join(__dirname, "../../apps/seller-service/src/main.ts"),
    "utf8",
  );
  expect(source).toContain(
    'app.set("trust proxy", parseTrustProxy(process.env.TRUST_PROXY))',
  );
  // A numeric hop count would let a caller that reaches the service directly pick
  // its own bucket with a header.
  expect(source).not.toMatch(/app\.set\(\s*["']trust proxy["']\s*,\s*\d/);
  // Set before anything mounts, so no request is handled under express's default.
  expect(source.indexOf('app.set("trust proxy"')).toBeLessThan(
    source.indexOf('app.use("/api", router)'),
  );
});
