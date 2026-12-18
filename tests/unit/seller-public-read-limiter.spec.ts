// The two CodeQL alerts on apps/seller-service/src/routes/seller.routes.ts: GET
// /get-seller/:id and GET /get-reviews/:id are authorization handlers with no
// limiter in their own chain (js/missing-rate-limiting). All four public shop reads
// are unauthenticated, and they have two callers: the profile read is issued by the
// storefront's own server (the shop page is a server component, so one address
// serves every shopper and sends no forwarding header), and the other three by the
// shopper's browser. So the profile read is keyed on the shop and the three are
// keyed on the client address.
//
// These tests boot the real limiters on a listening server and assert the status a
// caller actually gets, because the thing that can go wrong here is not the shape
// of the config: it is that the bucket collapses onto one key. With no trust-proxy
// setting in the service, every request through the gateway carries the gateway's
// address, so an address bucket becomes a ceiling for the whole site and refuses
// real shoppers; and on the profile read the caller is the storefront server even
// with trust proxy set, which is the same collapse by another road. Both are
// asserted rather than assumed:
//   - two client addresses are counted separately (the proxied case),
//   - a forged x-forwarded-for from an untrusted peer buys nothing,
//   - the three browser reads really share one address bucket,
//   - the profile read is counted per shop, with no forwarding header at all,
//     which is the shape production uses,
//   - a caller that invents a shop segment per request is bounded by the coarse
//     address bucket, because the shop key alone would hand it a fresh bucket and a
//     fresh Redis key every time,
//   - the service sets trust proxy from the shared ladder, and does not set a hop
//     count that would let a caller pick its own bucket,
//   - the read takes the storefront's direct address when the deploy sets one, with
//     the internal token and no forwarding header, and stays on the public path when
//     it does not - because the edge's 200 a minute is the real ceiling on shop page
//     views and no limiter in this service can lift it,
//   - an address carrying a path is refused rather than used, since that shape turns
//     every shop page into a 404 the page reads as a missing shop,
//   - each misconfiguration warns once per process and names the variable, and
//   - a failed read is classified by what the answer says about the shop, as a
//     function, because a branch inside a component is pinned by nothing.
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
  sellerShopBackstopOptions,
  sellerShopReadOptions,
  shopBucketKey,
  SELLER_PUBLIC_READ_MAX,
  SELLER_PUBLIC_READ_STORE,
  SELLER_SHOP_BACKSTOP_STORE,
  SELLER_SHOP_READ_STORE,
} from "../../apps/seller-service/src/middleware/publicReadLimiter";
import { parseTrustProxy } from "../../packages/utils/trust-proxy";
import {
  resolveSellerReadEndpoint,
  SELLER_INTERNAL_TOKEN_ENV,
  SELLER_INTERNAL_URL_ENV,
} from "../../apps/user-ui/src/utils/seller-read-endpoint";
import {
  classifyShopLoadFailure,
  shopLoadMessage,
} from "../../apps/user-ui/src/utils/shop-load-failure";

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

// The four routes exactly as seller.routes.ts mounts them: the limiters, then the
// handler. The profile read carries the coarse backstop and the shop bucket, in that
// order; the other three carry the address bucket, the way the route file does, so
// "one bucket" is proved by the counter and not by a shared object.
const boot = async (
  max: number | number[] = SELLER_PUBLIC_READ_MAX,
  trustProxy: string | number | boolean = DEFAULT_TRUST_PROXY,
  paths: string[] = ["/api/get-seller/:id"],
  limiters: Array<(max: number) => any> = [sellerPublicReadOptions],
) => {
  const maxes = Array.isArray(max) ? max : [max];
  const app = express();
  app.set("trust proxy", trustProxy);
  for (const path of paths) {
    const chain = limiters.map((factory, index) =>
      rateLimit(factory(maxes[index] ?? maxes[0])),
    );
    app.get(path, ...chain, (req, res) => {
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

it("reads each ceiling from the deploy environment, and falls back to the default when it cannot", () => {
  // The numbers are deploy knobs because all three can be wrong for a deployment: the
  // address bucket for a shared address (an office, a campus, a carrier NAT), the shop
  // bucket for a shop whose own traffic is a crawler or a launch, the backstop for a
  // deployment that reaches this service around the gateway. An operator raising one
  // must not be able to turn the ceiling into NaN, which express-rate-limit reads as
  // no limit at all.
  const reload = (
    name: "SELLER_PUBLIC_READ_MAX" | "SELLER_SHOP_READ_MAX" | "SELLER_SHOP_BACKSTOP_MAX",
  ): number => {
    let value = 0;
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const fresh = require("../../apps/seller-service/src/middleware/publicReadLimiter") as {
        SELLER_PUBLIC_READ_MAX: number;
        SELLER_SHOP_READ_MAX: number;
        SELLER_SHOP_BACKSTOP_MAX: number;
      };
      value = fresh[name];
    });
    return value;
  };

  const ADDRESS = "RATE_LIMIT_SELLER_PUBLIC_READS_MAX";
  const SHOP = "RATE_LIMIT_SELLER_SHOP_READS_MAX";
  const BACKSTOP = "RATE_LIMIT_SELLER_SHOP_BACKSTOP_MAX";
  const names = [ADDRESS, SHOP, BACKSTOP];
  const previous: Record<string, string | undefined> = {};
  for (const name of names) previous[name] = process.env[name];
  const restore = () => {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  };
  try {
    process.env[ADDRESS] = "240";
    expect(reload("SELLER_PUBLIC_READ_MAX")).toBe(240);
    process.env[ADDRESS] = "not a number";
    expect(reload("SELLER_PUBLIC_READ_MAX")).toBe(120);
    process.env[ADDRESS] = "0";
    expect(reload("SELLER_PUBLIC_READ_MAX")).toBe(120);
    delete process.env[ADDRESS];
    expect(reload("SELLER_PUBLIC_READ_MAX")).toBe(120);

    process.env[SHOP] = "300";
    expect(reload("SELLER_SHOP_READ_MAX")).toBe(300);
    process.env[SHOP] = "-5";
    expect(reload("SELLER_SHOP_READ_MAX")).toBe(600);
    delete process.env[SHOP];
    expect(reload("SELLER_SHOP_READ_MAX")).toBe(600);

    process.env[BACKSTOP] = "5000";
    expect(reload("SELLER_SHOP_BACKSTOP_MAX")).toBe(5000);
    process.env[BACKSTOP] = "1.5";
    expect(reload("SELLER_SHOP_BACKSTOP_MAX")).toBe(6000);
    delete process.env[BACKSTOP];
    expect(reload("SELLER_SHOP_BACKSTOP_MAX")).toBe(6000);
  } finally {
    restore();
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

it("shares one bucket across the three browser reads, and keeps the profile read out of it", async () => {
  // The design claim for the three the browser issues: a shop page view issues three
  // of these reads, so three separate buckets would hand one page view three
  // allowances and leave a crawler free to walk the catalogue through whichever
  // route it has left. The profile read is not one of them any more: it is counted
  // per shop, so it neither spends nor is spent by this bucket.
  const { server, base } = await boot(2, DEFAULT_TRUST_PROXY, PUBLIC_READ_PATHS.slice(1));
  open.push(server);

  expect((await get(base, PUBLIC_READ_PATHS[1], "203.0.113.5")).status).toBe(200);
  expect((await get(base, PUBLIC_READ_PATHS[2], "203.0.113.5")).status).toBe(200);
  // The allowance is spent, so the other route refuses the same address.
  expect((await get(base, PUBLIC_READ_PATHS[3], "203.0.113.5")).status).toBe(429);
  // And a different address is unaffected by it.
  expect((await get(base, PUBLIC_READ_PATHS[3], "198.51.100.9")).status).toBe(200);
});

it("counts a profile read with no forwarding header per shop, which is the shape production uses", async () => {
  // The shape that made an address-keyed bucket a whole-site ceiling: the shop page
  // is a server component, so the storefront's own server issues this read for every
  // shopper and sends no x-forwarded-for at all. Keyed on the address, every shop
  // page view in the site landed in one bucket and the 121st was refused whoever
  // made it. Keyed on the shop, one shop's traffic cannot spend another's. The coarse
  // bucket is booted here with room to spare, so the refusal below is the shop bucket
  // and not the backstop.
  const { server, base } = await boot(
    [100, 2],
    DEFAULT_TRUST_PROXY,
    ["/api/get-seller/:id"],
    [sellerShopBackstopOptions, sellerShopReadOptions],
  );
  open.push(server);

  const busy = "65f1a2b3c4d5e6f7a8b9c0d1";
  const quiet = "65f1a2b3c4d5e6f7a8b9c0d2";

  expect((await get(base, `/api/get-seller/${busy}`)).status).toBe(200);
  expect((await get(base, `/api/get-seller/${busy}`)).status).toBe(200);
  // The busy shop's allowance is spent...
  expect((await get(base, `/api/get-seller/${busy}`)).status).toBe(429);
  // ...and the quiet shop, read from the same address by the same server, is not.
  expect((await get(base, `/api/get-seller/${quiet}`)).status).toBe(200);

  const keys = new Set(incremented);
  // One bucket per shop, and each carries the caller that read it: the shop half is what
  // keeps one shop from spending another's allowance, and the address half is what keeps a
  // stranger from spending this one's.
  expect(keys).toContain(`ratelimit:${SELLER_SHOP_READ_STORE}:shop:${busy}:addr:127.0.0.1`);
  expect(keys).toContain(`ratelimit:${SELLER_SHOP_READ_STORE}:shop:${quiet}:addr:127.0.0.1`);
  // The shop bucket never falls back to the address alone, which is what would rebuild the
  // whole-site ceiling this read was changed to escape...
  expect([...keys].some((key) => key.startsWith(`ratelimit:${SELLER_SHOP_READ_STORE}:addr:`))).toBe(false);
  // ...and the only address-only counter on this read is the backstop.
  expect([...keys].filter((key) => key.endsWith("127.0.0.1") && !key.includes(":shop:"))).toEqual([
    `ratelimit:${SELLER_SHOP_BACKSTOP_STORE}:127.0.0.1`,
  ]);
});

it("bounds a caller that invents a shop segment per request, which the shop key alone cannot", async () => {
  // A fine bucket on its own bounds nobody: the segment is caller-supplied, so a
  // caller that makes one up gets a fresh shop bucket every time, and a fresh Redis
  // key with it. That is the argument the gateway makes for never keying on the path
  // (apps/api-gateway/src/rate-limiters.ts:61-70), and it is why the coarse bucket
  // exists. It is mounted first, so once the caller is over its own budget the
  // invented keys are not created at all.
  const { server, base } = await boot(
    [2, 50],
    DEFAULT_TRUST_PROXY,
    ["/api/get-seller/:id"],
    [sellerShopBackstopOptions, sellerShopReadOptions],
  );
  open.push(server);

  const statuses: number[] = [];
  for (const slug of ["made-up-one", "made-up-two", "made-up-three"]) {
    statuses.push((await get(base, `/api/get-seller/${slug}`)).status);
  }
  expect(statuses).toEqual([200, 200, 429]);
  expect(
    incremented.filter((key) => key.startsWith(`ratelimit:${SELLER_SHOP_BACKSTOP_STORE}:`)),
  ).toHaveLength(3);
  // Two shop buckets, not three: the refused request never reached that limiter.
  expect(
    incremented.filter((key) => key.startsWith(`ratelimit:${SELLER_SHOP_READ_STORE}:`)),
  ).toHaveLength(2);
});

it("spends one caller's shop allowance without spending another's", async () => {
  // The defect the shop-only key had: caller A spends shop X's fine allowance and caller
  // B's first read of X is refused, so a stranger can deny one shop's page for the rest of
  // the minute. The key is now the shop AND the caller, so A's spending lands in A's bucket.
  const { server, base } = await boot(
    [2, 50],
    DEFAULT_TRUST_PROXY,
    ["/api/get-seller/:id"],
    [sellerShopBackstopOptions, sellerShopReadOptions],
  );
  open.push(server);

  const shop = "65f1a2b3c4d5e6f7a8b9c0d1";
  const otherShop = "65f1a2b3c4d5e6f7a8b9c0d2";
  const callerA = "203.0.113.10";
  const callerB = "203.0.113.20";

  expect((await get(base, `/api/get-seller/${shop}`, callerA)).status).toBe(200);
  expect((await get(base, `/api/get-seller/${shop}`, callerA)).status).toBe(200);
  // The control: A's next read is still refused, so the ceiling itself did not move.
  expect((await get(base, `/api/get-seller/${shop}`, callerA)).status).toBe(429);
  // And B's first read of the same shop is served, where the shop-only key refused it.
  expect((await get(base, `/api/get-seller/${shop}`, callerB)).status).toBe(200);
  // B spending this shop does not touch another shop's budget.
  expect((await get(base, `/api/get-seller/${otherShop}`, callerB)).status).toBe(200);

  const keys = new Set(incremented);
  expect(keys).toContain(`ratelimit:${SELLER_SHOP_READ_STORE}:shop:${shop}:addr:${callerA}`);
  expect(keys).toContain(`ratelimit:${SELLER_SHOP_READ_STORE}:shop:${shop}:addr:${callerB}`);
  expect(keys).toContain(`ratelimit:${SELLER_SHOP_READ_STORE}:shop:${otherShop}:addr:${callerB}`);
});

it("keys the shop bucket on the id or slug the route accepts AND the caller", () => {
  const address = "203.0.113.5";
  // An id, folded to lower case so one shop is one key however the id is typed.
  expect(shopBucketKey("65f1a2b3c4d5e6f7a8b9c0d1", address)).toBe(
    "shop:65f1a2b3c4d5e6f7a8b9c0d1:addr:203.0.113.5",
  );
  expect(shopBucketKey("65F1A2B3C4D5E6F7A8B9C0D1", address)).toBe(
    "shop:65f1a2b3c4d5e6f7a8b9c0d1:addr:203.0.113.5",
  );
  // A slug, which the route accepts as well as an id (controllers/seller/shop.ts:257-262).
  expect(shopBucketKey("nile-crafts", address)).toBe("shop:nile-crafts:addr:203.0.113.5");
  // Two callers reading one shop are two buckets, and one caller reading two shops is two
  // more: the shop alone was a key a stranger could spend on a shop they do not own.
  expect(shopBucketKey("nile-crafts", "203.0.113.9")).toBe("shop:nile-crafts:addr:203.0.113.9");
  expect(shopBucketKey("nile-crafts", address)).not.toBe(shopBucketKey("nile-crafts", "203.0.113.9"));
  // The predicate is the route's own: a segment getSellerInfo answers 400 for names no
  // shop, so it has no shop to be counted against.
  for (const raw of [
    "1",
    "",
    "ab",
    "admin",
    "MyShop",
    "../../etc",
    "with space",
    "a".repeat(41),
    undefined,
    null,
  ]) {
    expect(shopBucketKey(raw, address)).toBe(`addr:${address}`);
  }
});

it("sends the shop page's read direct to the service when the deploy gives it an address, and to the gateway when it does not", () => {
  // The defect this closes is not in the limiter: the storefront's read is one
  // address making every shop page view in the site, and through the gateway that
  // address is the storefront server, so the edge's 200 a minute is the real ceiling.
  // The fix is an optional direct path with a fallback that is today's behaviour, and
  // both halves are asserted here rather than described.
  const shop = "65f1a2b3c4d5e6f7a8b9c0d1";
  const internal = {
    [SELLER_INTERNAL_URL_ENV]: "http://seller-service:6003/",
    [SELLER_INTERNAL_TOKEN_ENV]: "internal-token",
  };

  // Direct: the service root, the service's own path - the gateway's /seller mount is
  // the edge's and it strips that prefix before proxying - and the token
  // checkInternalToken requires on every path but /, /health and /ready.
  const direct = resolveSellerReadEndpoint(shop, internal);
  expect(direct.direct).toBe(true);
  expect(direct.url).toBe(`http://seller-service:6003/api/get-seller/${shop}`);
  expect(direct.headers).toEqual({ "x-internal-service-token": "internal-token" });
  // Neither shape forwards anything: the storefront is the caller, and a header it
  // invented would be the storefront claiming to be a shopper.
  expect(direct.headers).not.toHaveProperty("x-forwarded-for");

  // Unset: the path this page has always used, relative so axiosInstance resolves it
  // against NEXT_PUBLIC_SERVER_URL, which is the gateway.
  const viaGateway = resolveSellerReadEndpoint(shop, {});
  expect(viaGateway.direct).toBe(false);
  expect(viaGateway.url).toBe(`/seller/api/get-seller/${shop}`);
  expect(viaGateway.headers).toEqual({});
  expect(viaGateway.headers).not.toHaveProperty("x-forwarded-for");

  // Half-configured: the address without the token is a 403 from checkInternalToken,
  // which this page would show as a shop that could not be loaded, so it stays on the
  // gateway and says once which variable is missing.
  // The warning itself is asserted below, on a fresh module, so the once-per-process
  // flag cannot be spent by another case's call.
  const half = resolveSellerReadEndpoint(
    shop,
    { [SELLER_INTERNAL_URL_ENV]: "http://seller-service:6003" },
    jest.fn(),
  );
  expect(half.direct).toBe(false);
  expect(half.url).toBe(`/seller/api/get-seller/${shop}`);
  expect(half.headers).toEqual({});

  // One segment, encoded, so a shop segment cannot add a path to the service.
  expect(resolveSellerReadEndpoint("a/b", internal).url).toBe(
    "http://seller-service:6003/api/get-seller/a%2Fb",
  );

  // The page is wired to this resolver rather than to a base of its own, and sends no
  // forwarding header of its own anywhere.
  // Source, not a render, and the reason is the risk, not the effort. Driving this would mean
  // moving the read out of the page into its own module, because the page is a Next server
  // component whose exports Next typechecks - a production refactor to make a test possible. That
  // is worth paying for where the screen can lie about money; this one cannot: a shop page that
  // fails to load shows a sentence, and the sentence is cased above at the helper it comes from.
  // What is left here only says the page delegates to those helpers instead of inlining a
  // comparison of its own.
  const page = readFileSync(
    join(__dirname, "../../apps/user-ui/src/app/(routes)/shop/[id]/page.tsx"),
    "utf8",
  );
  expect(page).toContain("resolveSellerReadEndpoint(shopId)");
  expect(page).toContain("axiosInstance.get(endpoint.url, {");
  expect(page).toContain("headers: endpoint.headers");
  expect(page).not.toContain("x-forwarded-for");
  // The relative path lands on the public base because that is this instance's
  // baseURL. It is read from either spelling of the env name, this app's first:
  // the client takes both so a build that sets only admin-ui's spelling still has
  // a base at all. The assertion is the whole expression in that order rather
  // than one name, because pinning only NEXT_PUBLIC_SERVER_URL is what this line
  // used to do - it passed on the file before the precedence existed, and would
  // pass again on a file that dropped the second name.
  const instance = readFileSync(
    join(__dirname, "../../apps/user-ui/src/utils/axiosInstance.ts"),
    "utf8",
  );
  // Whitespace collapsed, so re-wrapping the expression is not a failure while a
  // different expression still is.
  const instanceSource = instance.replace(/\s+/g, " ");
  expect(instanceSource).toContain(
    "const SERVER_BASE_URL = process.env.NEXT_PUBLIC_SERVER_URL || process.env.NEXT_PUBLIC_SERVER_URI;",
  );
  expect(instanceSource).toContain("baseURL: SERVER_BASE_URL,");
});

// A fresh copy of the resolver per case: the warning flag is module state, and a case
// that asserts "warned once" must not depend on whether another case already warned.
const freshResolver = (): typeof resolveSellerReadEndpoint => {
  let resolver: typeof resolveSellerReadEndpoint | undefined;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    resolver = (require("../../apps/user-ui/src/utils/seller-read-endpoint") as {
      resolveSellerReadEndpoint: typeof resolveSellerReadEndpoint;
    }).resolveSellerReadEndpoint;
  });
  return resolver as typeof resolveSellerReadEndpoint;
};

it("refuses an internal address that is not an origin, because a path there makes every shop look deleted", () => {
  // The dangerous misconfiguration is not the empty value, it is a plausible one:
  // someone sets the gateway's /seller mount, the URL becomes
  // <base>/seller/api/get-seller/<id>, seller-service mounts its routes at /api so it
  // answers 404 "Route not found", and the page reads 404 as a shop that is not there.
  // Every shop page on the site would say "Shop Not Found" for good, and a correct
  // token would make it worse by authenticating the wrong address.
  const shop = "65f1a2b3c4d5e6f7a8b9c0d1";

  const refused = (bases: string[]) => {
    const resolve = freshResolver();
    const warn = jest.fn();
    for (const base of bases) {
      const endpoint = resolve(shop, { [SELLER_INTERNAL_URL_ENV]: base, [SELLER_INTERNAL_TOKEN_ENV]: "t" }, warn);
      expect({ base, direct: endpoint.direct }).toEqual({ base, direct: false });
      expect(endpoint.url).toBe(`/seller/api/get-seller/${shop}`);
      expect(endpoint.headers).toEqual({});
    }
    // Once per process, not once per page view, and it names the variable it is about.
    expect(warn).toHaveBeenCalledTimes(1);
    return warn.mock.calls[0][0] as string;
  };

  expect(refused([
    "http://seller-service:6003/seller",
    "http://localhost:8080/seller/api",
    "http://seller-service:6003/api",
    "http://seller-service:6003/?x=1",
    "http://seller-service:6003/#top",
  ])).toMatch(/SELLER_SERVICE_INTERNAL_URL.*path|path.*SELLER_SERVICE_INTERNAL_URL/);

  expect(refused(["seller-service:6003", "localhost:6003", "ftp://seller-service:6003"])).toContain(
    SELLER_INTERNAL_URL_ENV,
  );
  expect(refused(["not a url at all", "http://"])).toContain(SELLER_INTERNAL_URL_ENV);

  // An origin, with or without a trailing slash, is what it wants.
  const resolve = freshResolver();
  const warn = jest.fn();
  expect(
    resolve(shop, { [SELLER_INTERNAL_URL_ENV]: "http://seller-service:6003", [SELLER_INTERNAL_TOKEN_ENV]: "t" }, warn).direct,
  ).toBe(true);
  expect(
    resolve(shop, { [SELLER_INTERNAL_URL_ENV]: "http://seller-service:6003/", [SELLER_INTERNAL_TOKEN_ENV]: "t" }, warn).direct,
  ).toBe(true);
  expect(warn).not.toHaveBeenCalled();
});

it("warns once per process and names the variable when the token is missing", () => {
  // Deleting the flag so it warns on every call is the failure this pins: this runs on
  // every shop page render, so a per-request warning is thousands of lines an hour and
  // reads as noise rather than as a misconfiguration.
  const shop = "65f1a2b3c4d5e6f7a8b9c0d1";
  const resolve = freshResolver();
  const warn = jest.fn();

  const first = resolve(shop, { [SELLER_INTERNAL_URL_ENV]: "http://seller-service:6003" }, warn);
  const second = resolve(shop, { [SELLER_INTERNAL_URL_ENV]: "http://seller-service:6003" }, warn);

  expect(first.direct).toBe(false);
  expect(second.direct).toBe(false);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0][0] as string).toContain(SELLER_INTERNAL_TOKEN_ENV);
});

it("classifies a failed shop read by what the answer says about the shop", () => {
  // The page shows "Shop Not Found" for one of these and a retry for the rest, so the
  // rule decides what a shopper is told about their own shop. It lives in a function
  // for exactly this case: as a ternary inside the component, dropping the 400 arm
  // left every test green.
  expect(classifyShopLoadFailure(400)).toBe("missing");
  expect(classifyShopLoadFailure(404)).toBe("missing");
  expect(classifyShopLoadFailure(500)).toBe("unavailable");
  // No response at all: a dropped connection or a timeout says nothing about the shop.
  expect(classifyShopLoadFailure(undefined)).toBe("unavailable");
  // An unexpected 3xx is a broken hop, not an empty shop.
  expect(classifyShopLoadFailure(302)).toBe("unavailable");

  // And the page uses it rather than its own comparison.
  // Source, not a render: the shop page is a Next server component whose read is not exported,
  // and Next typechecks a page's exports, so there is nothing here to mount or call. What the read
  // does with an answer is cased above, at the resolver and the two helpers it delegates to; this
  // only says the page delegates to them instead of inlining a comparison of its own.
  const page = readFileSync(
    join(__dirname, "../../apps/user-ui/src/app/(routes)/shop/[id]/page.tsx"),
    "utf8",
  );
  expect(page).toContain("classifyShopLoadFailure(status)");
  expect(page).not.toMatch(/status === 400 \|\| status === 404/);
});

it("says one fixed sentence on a failed shop read, whatever the client threw", () => {
  // This string used to be the exception's own message, so a dropped connection put
  // "connect ECONNREFUSED 127.0.0.1:18091" under the heading, and with
  // SELLER_SERVICE_INTERNAL_URL set the address in it is seller-service's own host and
  // port. A status code is the other shape of the same problem. Neither may reach the
  // page: the console.error in the caller already carries both.
  const cases: Array<[number | undefined, string]> = [
    [429, "This shop is busy right now, try again in a moment."],
    [500, "The shop could not be reached just now."],
    [503, "The shop could not be reached just now."],
    [302, "The shop could not be reached just now."],
    [undefined, "The shop could not be reached just now."],
  ];
  for (const [status, expected] of cases) {
    const message = shopLoadMessage(classifyShopLoadFailure(status), status);
    expect(message).toBe(expected);
    // No digits (so no status code), no errno, no host:port.
    expect(message).not.toMatch(/[0-9]|ECONN|127\.|:\d/);
  }
  expect(shopLoadMessage("missing", 404)).toBe("Shop not found");

  // And the page renders that sentence rather than the exception's own text.
  // Source, not a render: the shop page is a Next server component whose read is not exported,
  // and Next typechecks a page's exports, so there is nothing here to mount or call. What the read
  // does with an answer is cased above, at the resolver and the two helpers it delegates to; this
  // only says the page delegates to them instead of inlining a comparison of its own.
  const page = readFileSync(
    join(__dirname, "../../apps/user-ui/src/app/(routes)/shop/[id]/page.tsx"),
    "utf8",
  );
  expect(page).toContain("shopLoadMessage(failure, status)");
  expect(page).not.toContain("error.message");
  expect(page).not.toMatch(/answered \$\{status\}/);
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
  // assertion is that the limiter's index in the chain precedes the handler's, and
  // that each route carries the limiter its caller needs: the profile read keyed on
  // the shop, the three browser reads keyed on the address.
  const PUBLIC_READS = [
    {
      path: "/get-seller/:id",
      handler: "getSellerInfo",
      // The coarse backstop first, then the shop bucket: a caller already over its
      // own budget must not be able to spend a shop's.
      limiters: ["rateLimit(sellerShopBackstopOptions())", "rateLimit(sellerShopReadOptions())"],
    },
    { path: "/get-seller-products/:id", handler: "getSellerProducts", limiters: ["rateLimit(sellerPublicReadOptions())"] },
    { path: "/get-seller-events/:id", handler: "getSellerEvents", limiters: ["rateLimit(sellerPublicReadOptions())"] },
    { path: "/get-reviews/:id", handler: "getShopReviews", limiters: ["rateLimit(sellerPublicReadOptions())"] },
  ];

  for (const { path, handler, limiters } of PUBLIC_READS) {
    const route = routes.find((line) => line.includes(`"${path}"`));
    expect(route).toBeDefined();
    const chain = route as string;
    const handlerAt = chain.indexOf(handler);
    expect({ path, handlerPresent: handlerAt >= 0 }).toEqual({ path, handlerPresent: true });
    let previousAt = -1;
    for (const limiter of limiters) {
      const at = chain.indexOf(limiter);
      expect({ path, limiter, present: at >= 0 }).toEqual({ path, limiter, present: true });
      expect({ path, limiter, beforeHandler: at < handlerAt }).toEqual({
        path,
        limiter,
        beforeHandler: true,
      });
      // In the order the comment above them describes.
      expect({ path, limiter, inOrder: at > previousAt }).toEqual({ path, limiter, inOrder: true });
      previousAt = at;
    }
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
