// Row 377. The authenticated limiter and the public limiter are two budgets, and
// the only thing that separates them is the `name` each is built with: the name
// goes into `new RedisRateLimitStore(name)`, and that name is the Redis key. Two
// limiters sharing a name share one count.
//
// The route spec cannot see this. It pins which middleware object is on a route,
// and object identity says nothing about the store key - renaming the public
// store to "blog-authenticated" left it green. So the bucket is pinned here, at
// the point where the limiter is built.
//
// What this proves: the two exported limiters carry different names, each store
// is built from its limiter's own name, and the factory keys the store by the
// name it was given. What it does not prove: that Redis counts the way the store
// class claims, or that the numbers are right - the store is the double here.
const mockStoreNames: string[] = [];

jest.mock("express-rate-limit", () => ({
  rateLimit: (options: any) => Object.assign(() => undefined, { __options: options }),
  ipKeyGenerator: (address: string) => address,
}));

jest.mock("@packages/libs/redis/rate-limit-store", () => ({
  RedisRateLimitStore: class {
    name: string;
    constructor(name: string) {
      this.name = name;
      mockStoreNames.push(name);
    }
  },
}));

import { readFileSync } from "fs";
import { join } from "path";
import {
  blogAuthenticatedRateLimiter,
  blogPublicRateLimiter,
} from "../../apps/blog-service/src/middleware/rateLimiter";

const authed = blogAuthenticatedRateLimiter as any;
const publicRead = blogPublicRateLimiter as any;

it("builds the two limiters with different store names, so they count into different buckets", () => {
  // `name` is not forwarded to rateLimit; it is spent on the store, which is
  // where the Redis key comes from. So the store's name is the bucket.
  expect(authed.__options.store.name).toBe("blog-authenticated");
  expect(publicRead.__options.store.name).toBe("blog-public");
  expect(authed.__options.store.name).not.toBe(publicRead.__options.store.name);
  // And each name reached a store exactly once - no limiter shares another's.
  expect(mockStoreNames.filter((n) => n === "blog-authenticated")).toHaveLength(1);
  expect(mockStoreNames.filter((n) => n === "blog-public")).toHaveLength(1);
});

it("keeps the factory's store key tied to the name it is given", () => {
  const source = readFileSync(
    join(__dirname, "../../apps/blog-service/src/middleware/rateLimiter.ts"),
    "utf8",
  );
  expect(source).toContain("store: new RedisRateLimitStore(name)");
});
