// The seller mount's write limiter, driven rather than read.
//
// Every state-changing route on apps/seller-service/src/routes/seller.routes.ts carries
// `rateLimit(sellerWriteOptions())` and sits behind its CSRF check (that landed as #1730). What
// this file adds is the half the route file cannot prove by existing: that the bucket actually
// refuses, that it refuses the right caller, and that a request the CSRF check throws out costs
// the seller nothing.
//
// What this file cannot see, stated here rather than left for a reader to assume: the cases below
// drive an app this spec builds, with the real limiter and the real options but a stand-in for the
// guards and the mount. So a registration in a shape the order case's parser skips - a
// `router.route(...)` chain, or a path that is not a double-quoted literal on the registration
// line - would carry no limiter and leave all six cases green. That is measured in both
// directions rather than feared: appending an unguarded `router.post('/probe-no-limiter', ...)` to
// the real file reds nothing here, and the same line written with double quotes reds exactly one
// case, the order one, because that is the shape the parser reads. The order case and the
// driven chain each catch what the other misses, and neither of them is a proof that no such
// registration exists - the route-guard checker is the only reader that fails closed on a shape it
// cannot follow, and its own blind spots are two open rows.
//
// That gap is closed beside this file, not here: `seller-write-limiter-boots-the-router.spec.ts` boots
// the shipped router and drives every state-changing registration it holds to its ceiling, so a route
// registered in any shape is refused or named there. The two halves below stay, because they catch what
// the other misses - reordering the real file reds only the order case, reordering the driven chain reds
// only the CSRF-cost case - and the new file replaces neither of them.
//
// The last one is the reason this file exists rather than a source-text assertion. The limiter's
// key is the account, so a request that fails CSRF after the limiter has counted would let anyone
// who can make a browser fire a forged request in a seller's name spend that seller's allowance.
// The chain order in the route file is what prevents it, and an order assertion alone would pass
// on a chain that reorders the middlewares without changing what a refusal costs - so the case
// below drives forged requests and reads the counter.
//
// express-rate-limit awaits the store's increment before deciding, so the fake store below is one
// Map keyed by the Redis key: the per-key arithmetic is what makes the assertions mean anything.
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
  sellerWriteOptions,
  SELLER_WRITE_MAX,
  SELLER_WRITE_STORE,
} from "../../apps/seller-service/src/middleware/publicReadLimiter";
import { registrationAt } from "../helpers/route-table";

// The account the role guard would have loaded, taken from a header here because the guards
// themselves are covered by their own specs. `x-test-buyer` is the same shape for the buyer-side
// routes that carry userCsrf and key on the user rather than the seller.
const asSeller = (req: any, _res: any, next: any) => {
  if (req.headers["x-test-seller"]) req.seller = { id: String(req.headers["x-test-seller"]) };
  if (req.headers["x-test-buyer"]) req.user = { id: String(req.headers["x-test-buyer"]) };
  next();
};

// A CSRF check that refuses the way the real one does - a status and no call to next - so a
// request it throws out never reaches the limiter behind it.
const refusingCsrf = (req: any, res: any, next: any) => {
  if (req.headers["x-test-token"] === "good") return next();
  res.status(403).json({ success: false, message: "Invalid CSRF token" });
};

const boot = async (
  max: number,
  opts: { withCsrf?: boolean; method?: "post" | "delete"; path?: string } = {},
) => {
  const app = express();
  app.use(express.json());
  const chain: any[] = [asSeller];
  if (opts.withCsrf) chain.push(refusingCsrf);
  chain.push(rateLimit(sellerWriteOptions(max)));
  chain.push((req: any, res: any) => res.status(200).json({ success: true, path: req.path }));
  app[opts.method ?? "post"](opts.path ?? "/api/edit-profile", ...chain);
  const server: Server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  return { server, base: `http://127.0.0.1:${(server.address() as any).port}` };
};

const call = (
  base: string,
  headers: Record<string, string> = {},
  method: "POST" | "DELETE" = "POST",
  path = "/api/edit-profile",
) => fetch(`${base}${path}`, { method, headers, body: method === "POST" ? "{}" : undefined });

let open: Server[] = [];

afterEach(() => {
  open.forEach((server) => server.close());
  open = [];
  counts.clear();
  incremented.length = 0;
  jest.clearAllMocks();
});

it("refuses the seller's write over the ceiling and lets the ones under it through", async () => {
  const { server, base } = await boot(3);
  open.push(server);

  for (let i = 0; i < 3; i += 1) {
    const res = await call(base, { "x-test-seller": "seller-1" });
    expect(res.status).toBe(200);
  }
  const refused = await call(base, { "x-test-seller": "seller-1" });
  expect(refused.status).toBe(429);
  const body = await refused.json();
  expect(body.message).toBe("Too many changes. Please wait a minute and try again.");
  // The bucket is the write store, and the key is the account the guard loaded - not the address.
  expect(incremented.every((key) => key.startsWith(`ratelimit:${SELLER_WRITE_STORE}:`))).toBe(true);
  expect(incremented.every((key) => key.endsWith("seller:seller-1"))).toBe(true);
});

it("keys the write bucket on the account, so one seller's ceiling is not another's", async () => {
  const { server, base } = await boot(2);
  open.push(server);

  for (let i = 0; i < 2; i += 1) {
    expect((await call(base, { "x-test-seller": "seller-1" })).status).toBe(200);
  }
  expect((await call(base, { "x-test-seller": "seller-1" })).status).toBe(429);
  // A second seller behind the same address is untouched: an address bucket would refuse them
  // for their neighbour's traffic, which is why this limiter is keyed on the account.
  expect((await call(base, { "x-test-seller": "seller-2" })).status).toBe(200);
});

it("keys a buyer's write on the user, which is the arm every seller-keyed boot misses", async () => {
  // The five buyer-side routes on this mount (/follow-shop, /unfollow-shop, /create-review,
  // /delete-review, /track-visitor) carry userCsrf and are keyed on req.user. A case that only
  // ever sets req.seller would let the user arm be deleted with nothing reddening.
  const { server, base } = await boot(2, { path: "/api/follow-shop" });
  open.push(server);

  for (let i = 0; i < 2; i += 1) {
    expect((await call(base, { "x-test-buyer": "buyer-9" }, "POST", "/api/follow-shop")).status).toBe(200);
  }
  expect((await call(base, { "x-test-buyer": "buyer-9" }, "POST", "/api/follow-shop")).status).toBe(429);
  expect(incremented.every((key) => key.endsWith("user:buyer-9"))).toBe(true);
});

it("spends nothing on a request the CSRF check refused", async () => {
  const { server, base } = await boot(2, { withCsrf: true });
  open.push(server);

  for (let i = 0; i < 5; i += 1) {
    const res = await call(base, { "x-test-seller": "seller-1" });
    expect(res.status).toBe(403);
  }
  // Five refused requests, and the seller's allowance is untouched: no key was incremented at all.
  expect(incremented).toEqual([]);

  // And the allowance is still the full ceiling for the seller's own request.
  expect((await call(base, { "x-test-seller": "seller-1", "x-test-token": "good" })).status).toBe(200);
  expect((await call(base, { "x-test-seller": "seller-1", "x-test-token": "good" })).status).toBe(200);
  expect((await call(base, { "x-test-seller": "seller-1", "x-test-token": "good" })).status).toBe(429);
});

it("mounts the write limiter after the CSRF check on every state-changing route in the file", async () => {
  // The behavioural cases above prove what the chain does; this one ties that chain to the file
  // that ships. It is the assertion the order-service case makes for its own mount, here for
  // every write on the seller mount, so a route added later cannot sit outside the rule.
  // Comments are stripped first: this file's prose names `rateLimit(...)` and `sellerCsrf` in
  // sentences above the routes, and a reader that counted those would find the limiter before
  // the CSRF check on the strength of a comment.
  const file = require("../../scripts/lib/strip-comments").stripComments(
    readFileSync(join(__dirname, "../../apps/seller-service/src/routes/seller.routes.ts"), "utf8"),
  );
  const registrations = [...file.matchAll(/router\.(post|put|patch|delete)\(\s*\n?\s*"([^"]+)"/g)];
  expect(registrations.length).toBeGreaterThanOrEqual(20);

  for (const match of registrations) {
    const start = match.index as number;
    // Bounded at the registration's own closing paren. The comment this replaces said an argument
    // list never contains a ");" because every helper in a chain closes with "),": that is not a
    // guarantee, and on a route whose chain carries a call of its own the slice ran into the next
    // registration - so a route with no CSRF check could pass on the neighbour's.
    const block = registrationAt(file, start);
    const csrf = Math.max(block.indexOf("sellerCsrf"), block.indexOf("userCsrf"));
    const limiter = block.indexOf("rateLimit(");
    expect(csrf).toBeGreaterThanOrEqual(0);
    expect(limiter).toBeGreaterThan(csrf);
  }
});

it("reads its ceiling from the deploy environment, with the repo's write ceiling as the fallback", async () => {
  expect(SELLER_WRITE_MAX).toBe(60);
  const previous = process.env.RATE_LIMIT_SELLER_WRITES_MAX;
  process.env.RATE_LIMIT_SELLER_WRITES_MAX = "7";
  jest.resetModules();
  const reloaded = require("../../apps/seller-service/src/middleware/publicReadLimiter");
  expect(reloaded.SELLER_WRITE_MAX).toBe(7);
  if (previous === undefined) delete process.env.RATE_LIMIT_SELLER_WRITES_MAX;
  else process.env.RATE_LIMIT_SELLER_WRITES_MAX = previous;
  jest.resetModules();
});
