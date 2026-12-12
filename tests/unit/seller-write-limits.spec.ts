// The per-account write limiters on the seller mount.
//
// Why a spec as well as the route-guard check: the check proves a limiter is
// mounted, and says nothing about what it counts or what a seller reads when it
// trips. Those two are the parts that can be wrong while every gate is green - a
// limiter keyed on the address instead of the account is still a limiter, and a
// 429 carrying the platform's sentence instead of the route's is still a 429.
//
// The ceiling is the gateway's own backstop number applied per account, because
// no per-seller write rate has been measured; the cases below pin that the number
// is readable and overridable, not that 200 is the right number.
import fs from "fs";
import path from "path";
import {
  SELLER_SHOP_WRITE_BUYERS,
  SELLER_SHOP_WRITE_MAX,
  SELLER_SHOP_WRITE_STORE,
  SELLER_WRITE_MAX,
  SELLER_WRITE_STORE,
  accountBucketKey,
  clampedShopCeiling,
  sellerWriteOptions,
  shopBucketKey,
  writeCeiling,
} from "../../apps/seller-service/src/middleware/sellerWriteLimiter";
// Required rather than imported: the repo's checkers are plain CommonJS with no
// declaration file, and route-guards.spec.ts already carries that error in the spec
// type-check baseline. A second instance would be a new error on a file that only
// needs the function.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { stripComments } = require("../../scripts/lib/strip-comments");

const ROUTES = path.join(__dirname, "../../apps/seller-service/src/routes/seller.routes.ts");

/** The write registrations in the route file, with their statement text. */
const writeChains = () => {
  const source = stripComments(fs.readFileSync(ROUTES, "utf8"));
  const starts: { verb: string; at: number }[] = [];
  const re = /\nrouter\.(get|post|put|patch|delete)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) starts.push({ verb: match[1], at: match.index });
  return starts
    .map((entry, index) => ({
      verb: entry.verb,
      statement: source.slice(entry.at, index + 1 < starts.length ? starts[index + 1].at : source.length),
    }))
    .filter((entry) => ["post", "put", "patch", "delete"].includes(entry.verb))
    .map((entry) => {
      const pathMatch = entry.statement.match(/^\nrouter\.\w+\(\s*\n?\s*"([^"]+)"/);
      return { verb: entry.verb, path: pathMatch ? pathMatch[1] : "(unreadable)", statement: entry.statement };
    });
};

const fakeResponse = () => {
  const headers: Record<string, string> = {};
  let status = 0;
  let body: any = null;
  return {
    res: {
      set: (name: string, value: string) => {
        headers[name] = value;
      },
      status: (code: number) => {
        status = code;
        return { json: (payload: any) => { body = payload; } };
      },
    },
    headers,
    get status() {
      return status;
    },
    get body() {
      return body;
    },
  };
};

describe("the account key", () => {
  it("counts the account, not the address: the same account from two addresses is one bucket", () => {
    const one = accountBucketKey({ user: { id: "Acct-1" }, ip: "203.0.113.5" });
    const two = accountBucketKey({ user: { id: "Acct-1" }, ip: "198.51.100.9" });
    expect(one).toBe("acct:acct-1");
    expect(two).toBe(one);
  });

  it("gives two accounts their own buckets whatever address they share", () => {
    const a = accountBucketKey({ user: { id: "acct-a" }, ip: "203.0.113.5" });
    const b = accountBucketKey({ user: { id: "acct-b" }, ip: "203.0.113.5" });
    expect(a).not.toBe(b);
  });

  it("falls back to the folded address when there is no account, so the bucket stays bounded", () => {
    // Two addresses in one /56 are one bucket: rotating inside a block does not buy
    // a fresh one. This is express-rate-limit's own folding, not a second opinion.
    const one = accountBucketKey({ ip: "2001:db8:1:2::1" });
    const two = accountBucketKey({ ip: "2001:db8:1:2::99" });
    expect(one.startsWith("addr:")).toBe(true);
    expect(two).toBe(one);
  });
});

describe("the shop key on the writes a buyer issues", () => {
  it("counts the shop the body names, so a buyer's requests land on the shop's bucket", () => {
    const a = shopBucketKey({ user: { id: "buyer-a" }, body: { shopId: "0123456789ABCDEF01234567" } });
    const b = shopBucketKey({ user: { id: "buyer-b" }, body: { shopId: "0123456789ABCDEF01234567" } });
    expect(a).toBe("shop:0123456789abcdef01234567");
    expect(b).toBe(a);
  });

  it("falls back to the caller's own bucket when the body names no shop", () => {
    expect(shopBucketKey({ user: { id: "buyer-a" }, body: {} })).toBe("acct:buyer-a");
    expect(shopBucketKey({ user: { id: "buyer-a" }, body: { shopId: "" } })).toBe("acct:buyer-a");
  });

  it("gives a body that is not a shop id no key of its own", () => {
    // The controllers require a 24-hex id before they read a row, so a junk string can
    // never become a shop. Without the same test here a buyer mints a Redis key per
    // distinct string - five junk ids, five keys - for requests the controllers reject.
    const first = shopBucketKey({ user: { id: "buyer-a" }, body: { shopId: "not-an-id" } });
    const second = shopBucketKey({ user: { id: "buyer-a" }, body: { shopId: "another-junk" } });
    expect(first).toBe("acct:buyer-a");
    expect(second).toBe(first);
    expect(shopBucketKey({ user: { id: "buyer-a" }, body: { shopId: "0123456789abcdef01234567" } })).toBe(
      "shop:0123456789abcdef01234567",
    );
  });
});

describe("what a seller reads when the limiter trips", () => {
  it("answers 429 with the route's own sentence, code rate_limited, and Retry-After", () => {
    const options: any = sellerWriteOptions("Too many shop changes. Please wait a minute and try again.");
    const fake = fakeResponse();
    options.handler({}, fake.res);
    expect(fake.status).toBe(429);
    expect(fake.headers["Retry-After"]).toBe("60");
    expect(fake.body).toEqual({
      success: false,
      message: "Too many shop changes. Please wait a minute and try again.",
      code: "rate_limited",
      retryAfter: 60,
    });
  });

  it("sends both header families, so a dashboard can read what is left", () => {
    const options: any = sellerWriteOptions("Too many shop changes. Please wait a minute and try again.");
    expect(options.standardHeaders).toBe(true);
    expect(options.legacyHeaders).toBe(true);
    expect(options.windowMs).toBe(60_000);
  });
});

describe("the ceiling", () => {
  it("gives the shop a multiple of the account ceiling, so one buyer cannot fill it", () => {
    // Every request on these routes spends one from the buyer's bucket and one from
    // the shop's. Equal ceilings would let a single buyer - whose own ceiling is the
    // most they can contribute - fill the shop's bucket and refuse every other buyer of
    // that shop for the rest of the window. The multiple is the guarantee, not the
    // particular number, so this case pins the relationship and reds if the two become
    // equal again.
    expect(SELLER_SHOP_WRITE_MAX).toBeGreaterThan(SELLER_WRITE_MAX);
    expect(SELLER_SHOP_WRITE_MAX % SELLER_WRITE_MAX).toBe(0);
    expect(SELLER_SHOP_WRITE_MAX).toBe(SELLER_WRITE_MAX * SELLER_SHOP_WRITE_BUYERS);
  });

  it("defaults to the gateway's backstop number, applied per account", () => {
    expect(SELLER_WRITE_MAX).toBeGreaterThan(0);
    expect(Number.isInteger(SELLER_WRITE_MAX)).toBe(true);
    expect(SELLER_SHOP_WRITE_MAX).toBeGreaterThan(0);
  });

  it("is overridable per limiter, and a value that is not a positive integer falls back", () => {
    expect((sellerWriteOptions("m", 5) as any).max).toBe(5);
    expect(writeCeiling(undefined, 200)).toBe(200);
    expect(writeCeiling("0", 200)).toBe(200);
    expect(writeCeiling("-3", 200)).toBe(200);
    expect(writeCeiling("not a number", 200)).toBe(200);
    expect(writeCeiling("50", 200)).toBe(50);
  });

  it("keeps the two buckets in separate stores, so one cannot refuse the other", () => {
    expect(SELLER_WRITE_STORE).not.toBe(SELLER_SHOP_WRITE_STORE);
  });

  it("raises a shop ceiling configured at or below the account ceiling, and says it did", () => {
    // A comment saying "keep this above the account ceiling" is not a guard: the knob is
    // read where CI leaves it unset, so a deployment could restore the defect with no gate
    // noticing. The clamp is the guard; the floor is two accounts' worth, so a single
    // buyer at their ceiling leaves another buyer's whole budget for the shop. The
    // literal minimum - the account ceiling plus one - would hold the guarantee in the
    // letter and be useless in practice, one request left for everyone else.
    const warnings: string[] = [];
    const spy = jest.spyOn(console, "warn").mockImplementation((...args: any[]) => {
      warnings.push(args.map(String).join(" "));
    });
    const errors = jest.spyOn(console, "error").mockImplementation((...args: any[]) => {
      warnings.push(args.map(String).join(" "));
    });
    const infos = jest.spyOn(console, "log").mockImplementation((...args: any[]) => {
      warnings.push(args.map(String).join(" "));
    });

    expect(clampedShopCeiling(100, 200)).toBe(400);
    expect(clampedShopCeiling(200, 200)).toBe(400);
    expect(clampedShopCeiling(400, 200)).toBe(400);
    expect(clampedShopCeiling(1000, 200)).toBe(1000);
    expect(warnings.join("\n")).toContain("below twice the account ceiling");

    spy.mockRestore();
    errors.mockRestore();
    infos.mockRestore();
  });
});

describe("the chains in the route file", () => {
  const chains = writeChains();

  it("finds the writes this mount has", () => {
    expect(chains.length).toBe(22);
    expect(chains.every((chain) => chain.path !== "(unreadable)")).toBe(true);
  });

  it("mounts the account bucket on every write, after the CSRF token", () => {
    for (const chain of chains) {
      const limiter = chain.statement.indexOf("rateLimit(sellerWriteOptions(");
      expect({ path: chain.path, limited: limiter >= 0 }).toEqual({ path: chain.path, limited: true });
      const csrf = Math.max(
        chain.statement.indexOf("sellerCsrf"),
        chain.statement.indexOf("userCsrf"),
      );
      expect({ path: chain.path, afterCsrf: limiter > csrf }).toEqual({ path: chain.path, afterCsrf: true });
    }
  });

  it("mounts the shop bucket only where the body names a shop", () => {
    // follow, unfollow, create-review and track-visitor read body.shopId; delete-review
    // and report-review carry a review id, so the middleware cannot know the shop
    // without a read this layer does not do. That gap is stated in the limiter's own
    // doc block rather than papered over with a key it cannot build.
    const withShop = chains
      .filter((chain) => chain.statement.includes("sellerShopWriteOptions("))
      .map((chain) => chain.path)
      .sort();
    expect(withShop).toEqual(["/create-review", "/follow-shop", "/track-visitor", "/unfollow-shop"]);
  });

  it("gives every write a message of its own rather than the platform's", () => {
    for (const chain of chains) {
      const message = chain.statement.match(/rateLimit\(sellerWriteOptions\("([^"]+)"\)\)/);
      expect({ path: chain.path, hasMessage: Boolean(message && message[1].length > 10) }).toEqual({
        path: chain.path,
        hasMessage: true,
      });
      expect({ path: chain.path, ownSentence: Boolean(message && !message[1].includes("platform")) }).toEqual({
        path: chain.path,
        ownSentence: true,
      });
    }
  });
});
