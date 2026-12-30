// CodeQL reports POST /report-review as an authorization handler with no rate limit in its
// own chain (js/missing-rate-limiting). The fix is a limiter keyed on the seller, and what
// can go wrong here is not the shape of the config - it is that the bucket never counts, or
// counts everyone as one caller. So these cases boot the real limiter on a listening server
// and assert the status a caller actually gets, the way the public-read spec beside it does.
//
// What the boot cases pin:
//   - the limiter counts: max + 1 requests from one seller give the max 200s and then a
//     refusal with its body, so a limiter whose store never counts or whose max is never
//     applied fails here rather than passing;
//   - it calls next() on the allowed requests, which is the same statement from the other
//     side: a limiter that refuses everything would pass a refusal-only assertion;
//   - two sellers on one address get separate buckets, measured by requests rather than by
//     reading the option object, because that separation is the whole reason the key is the
//     seller and not the address;
//   - one seller on two addresses gets one bucket, which is the same fact from the other
//     side: rotating the address buys nothing.
//
// The counting is serialized: every request is awaited before the next is sent, so the fixed
// window only ever sees strictly increasing counts.
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: {} }));
import express from "express";
import { rateLimit } from "express-rate-limit";
import {
  SELLER_ACCOUNT_READ_MAX,
  SELLER_ACCOUNT_READ_STORE,
  SELLER_PUBLIC_READ_MAX,
  SELLER_REPORT_REVIEW_MAX,
  SELLER_WRITE_MAX,
  sellerAccountReadOptions,
  sellerReportReviewOptions,
  sellerWriteOptions,
} from "../../apps/seller-service/src/middleware/publicReadLimiter";
import { accountRateLimitKey } from "../../packages/middleware/accountRateLimitKey";

// The store is a Map keyed by the Redis key, which is what makes the per-key arithmetic
// visible; the counters are cleared between cases.
const counts = new Map<string, number>();
jest.mock("@packages/libs/redis/rate-limit-store", () => ({
  __esModule: true,
  RedisRateLimitStore: class {
    prefix: string;
    constructor(prefix: string) {
      this.prefix = prefix;
    }
    async increment(key: string) {
      const full = `${this.prefix}:${key}`;
      const totalHits = (counts.get(full) ?? 0) + 1;
      counts.set(full, totalHits);
      return { totalHits, resetTime: new Date(Date.now() + 60_000) };
    }
    async decrement(key: string) {
      const full = `${this.prefix}:${key}`;
      counts.set(full, Math.max(0, (counts.get(full) ?? 0) - 1));
    }
    async resetKey(key: string) {
      counts.delete(`${this.prefix}:${key}`);
    }
  },
}));

beforeEach(() => counts.clear());

// The route's chain, as express sees it: the account the role check established, then the
// limiter, then the controller. The seller comes from a header here so a case can be two
// sellers on one address without signing anything in.
const boot = async (options: any, max: number) => {
  const app = express();
  app.set("trust proxy", "loopback");
  app.post(
    "/report-review",
    (req: any, _res: any, next: any) => {
      req.seller = { id: String(req.headers["x-seller"] ?? "") };
      next();
    },
    rateLimit(options(max)),
    (_req: any, res: any) => res.status(200).json({ success: true }),
  );
  const server = app.listen(0);
  await new Promise<void>((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${(server.address() as any).port}/report-review`;
  const post = (seller: string, ip = "203.0.113.7") =>
    fetch(url, { method: "POST", headers: { "x-seller": seller, "x-forwarded-for": ip } });
  return {
    post,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
};

it("counts a seller's reports and refuses past the ceiling with the route's own body", async () => {
  const app = await boot(sellerReportReviewOptions, 3);
  try {
    // Three through, then a refusal: the limiter counts, applies max, and calls next().
    for (let i = 0; i < 3; i++) {
      const ok = await app.post("seller-a");
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ success: true });
    }
    const refused = await app.post("seller-a");
    expect(refused.status).toBe(429);
    const body = await refused.json();
    expect(body).toMatchObject({
      success: false,
      message: "Too many review reports. Please wait a minute and try again.",
    });
    // A second refusal is still a refusal rather than an error: the store keeps counting.
    expect((await app.post("seller-a")).status).toBe(429);
  } finally {
    await app.close();
  }
});

it("gives two sellers on one address separate budgets, and one seller one budget on two addresses", async () => {
  const app = await boot(sellerReportReviewOptions, 1);
  try {
    // Same address, two sellers: the second must not inherit the first one's spent budget.
    expect((await app.post("seller-a", "203.0.113.7")).status).toBe(200);
    expect((await app.post("seller-a", "203.0.113.7")).status).toBe(429);
    expect((await app.post("seller-b", "203.0.113.7")).status).toBe(200);

    // One seller, a second address: still the same bucket, so rotating the address buys
    // nothing. This is the case an address-keyed limiter would pass by accident.
    expect((await app.post("seller-b", "198.51.100.9")).status).toBe(429);
  } finally {
    await app.close();
  }
});

it("takes the repo's write ceiling, not the read ceiling beside it", () => {
  const options = sellerReportReviewOptions();
  expect(options.windowMs).toBe(60 * 1000);
  // Sixty a minute is what the admin and auth write buckets carry. This route writes a row
  // per call, so it takes the write ceiling rather than the reads' 120 - and 60 is still far
  // past a person reporting reviews.
  expect(SELLER_REPORT_REVIEW_MAX).toBe(60);
  expect(options.max).toBe(60);
  expect(SELLER_REPORT_REVIEW_MAX).toBeLessThan(SELLER_PUBLIC_READ_MAX);
});

// The other two buckets, for the rest of the authorized routes on that router. Same
// measurements: the limiter counts and refuses, and the key is the account rather than the
// address, because an address bucket behind the proxy would refuse one seller for a
// neighbour's traffic.
it("counts the seller writes and refuses past the write ceiling", async () => {
  const app = await boot(sellerWriteOptions, 2);
  try {
    expect((await app.post("seller-a")).status).toBe(200);
    expect((await app.post("seller-a")).status).toBe(200);
    const refused = await app.post("seller-a");
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({
      success: false,
      message: "Too many changes. Please wait a minute and try again.",
    });
    // Another seller on the same address is untouched.
    expect((await app.post("seller-b")).status).toBe(200);
  } finally {
    await app.close();
  }
});

it("counts the authorized reads per account and refuses past the read ceiling", async () => {
  const app = await boot(sellerAccountReadOptions, 2);
  try {
    expect((await app.post("seller-a")).status).toBe(200);
    expect((await app.post("seller-a")).status).toBe(200);
    const refused = await app.post("seller-a");
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({
      success: false,
      message: "Too many requests. Please wait a minute and try again.",
    });
  } finally {
    await app.close();
  }
});

it("keys the authorized reads on the account, read out of the store, so one address does not merge two sellers", async () => {
  // The read bucket had no case with two sellers on one address: the read case beside this one
  // uses one seller at one address, so keying this bucket on the address alone left every case
  // green. The key is read out of the store rather than inferred from a refusal count, because
  // the store's map is keyed by exactly the string the limiter chose - an assertion on the
  // refusals alone would also pass if the limiter keyed on something else that happened to
  // separate these two sellers.
  const app = await boot(sellerAccountReadOptions, 2);
  try {
    // One address, two sellers, one read each - so what the store holds next is only the key.
    expect((await app.post("seller-a", "203.0.113.7")).status).toBe(200);
    expect((await app.post("seller-b", "203.0.113.7")).status).toBe(200);

    // What the limiter was keyed on: one bucket per seller, and nothing keyed on the address
    // the two of them share. This is the assertion the address-keyed version cannot pass.
    expect([...counts.keys()].sort()).toEqual([
      `${SELLER_ACCOUNT_READ_STORE}:seller:seller-a`,
      `${SELLER_ACCOUNT_READ_STORE}:seller:seller-b`,
    ]);

    // And the budget is the seller's, not the address's: the spent seller is refused while the
    // other one on the same address is not.
    expect((await app.post("seller-a", "203.0.113.7")).status).toBe(200);
    expect((await app.post("seller-a", "203.0.113.7")).status).toBe(429);
    expect((await app.post("seller-b", "203.0.113.7")).status).toBe(200);
  } finally {
    await app.close();
  }
});

// The key itself, for the limiters whose route is built inline and cannot be booted here: the chat
// service's message delete is the one this helper was written for, and `isAuthenticated` puts a
// seller on `req.seller` and every other role on `req.user`, so a key reading `req.user` alone keys
// every seller on their address - one bucket per carrier NAT, which is the case a per-account key
// prevents. The read bucket's own two-sellers case above is the same fact for the seller-service
// routes, measured through the store.
it("keys on whichever account the guard populated, and only falls to the address with none", () => {
  expect(accountRateLimitKey({ seller: { id: "seller-a" }, ip: "203.0.113.7" })).toBe("seller:seller-a");
  expect(accountRateLimitKey({ user: { id: "buyer-a" }, ip: "203.0.113.7" })).toBe("user:buyer-a");
  // The role is in the key, not only the id: a user id and a seller id are ObjectIds in the same
  // format, so `user-<id>` alone would let the two collide on one bucket.
  expect(accountRateLimitKey({ seller: { id: "same" }, user: { id: "same" }, ip: "203.0.113.7" })).toBe("seller:same");
  expect(accountRateLimitKey({ user: { id: "same" }, ip: "203.0.113.7" })).toBe("user:same");
  // No account: the address, so a limiter cannot throw. Unreachable behind the guards, and it has to
  // stay that way - a fallback, not a bucket for anonymous callers.
  expect(accountRateLimitKey({ ip: "203.0.113.7" })).toBe("203.0.113.7");
});

it("takes the write ceiling for writes and the read ceiling for reads", () => {
  expect(sellerWriteOptions().max).toBe(60);
  expect(sellerWriteOptions().max).toBe(SELLER_WRITE_MAX);
  expect(sellerAccountReadOptions().max).toBe(120);
  expect(sellerAccountReadOptions().max).toBe(SELLER_ACCOUNT_READ_MAX);
  // The reads sit above the writes, which is why a write route does not borrow the read
  // ceiling just because it sits on the same router.
  expect(SELLER_ACCOUNT_READ_MAX).toBeGreaterThan(SELLER_WRITE_MAX);
});
