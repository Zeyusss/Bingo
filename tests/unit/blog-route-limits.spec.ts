// An authorization handler that nothing rate-limits is what CodeQL flags on
// apps/blog-service/src/routes/blog.routes.ts. The gateway does apply its API
// limit to /blogs, but that limit is shared with every other proxied service and
// the service itself counted nothing, so the service carries its own limiter.
//
// This pins the application rather than the limiter's arithmetic: every
// authenticated route in the file starts with it, and the two public reads are
// left alone. A route added later without it fails here.
jest.mock("@packages/libs/imagekit", () => ({ imagekit: { upload: jest.fn() } }));
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { incr: jest.fn(), pexpire: jest.fn(), pttl: jest.fn(), decr: jest.fn(), del: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    blog: {},
    blogComment: {},
    blogCommentReport: {},
    users: { findUnique: jest.fn() },
    sellers: { findUnique: jest.fn() },
    admins: { findUnique: jest.fn() },
  },
}));

import blogRoutes from "../../apps/blog-service/src/routes/blog.routes";
import {
  blogAuthenticatedRateLimiter,
  blogPublicRateLimiter,
} from "../../apps/blog-service/src/middleware/rateLimiter";

const layers: any[] = (blogRoutes as any).stack.filter((layer: any) => layer.route);
const routes = layers.map((layer) => ({
  path: layer.route.path as string,
  methods: Object.keys(layer.route.methods) as string[],
  handlers: layer.route.stack.map((step: any) => step.handle) as unknown[],
}));

// The public reads, by path. Two of them carry no limiter at all - that gap is a
// filed row, not something this file can paper over - and the comments page,
// added by row 377, carries the public limiter because it takes a page number.
const PUBLIC_READS = ["/", "/:blogId", "/:blogId/comments"];

// `/:blogId/comments` is both a public GET (row 377) and an authenticated POST,
// so a route is identified by method and path, not by path alone.
const isPublicRead = (route: { path: string; methods: string[] }) =>
  route.methods.length === 1 &&
  route.methods[0] === "get" &&
  PUBLIC_READS.includes(route.path);

it("rate-limits every authenticated blog route", () => {
  const authenticated = routes.filter((route) => !isPublicRead(route));
  expect(authenticated.length).toBeGreaterThanOrEqual(18);
  for (const route of authenticated) {
    expect({ path: route.path, first: route.handlers[0] }).toEqual({
      path: route.path,
      first: blogAuthenticatedRateLimiter,
    });
  }
});

it("leaves the two original public reads unlimited", () => {
  const unguarded = routes.filter((route) => route.handlers.length === 1);
  expect(unguarded.map((route) => route.path).sort()).toEqual(["/", "/:blogId"]);
});

it("puts the comments page behind the public limiter", () => {
  const comments = routes.find(
    (route) => route.path === "/:blogId/comments" && route.methods.includes("get"),
  );
  expect(comments?.methods).toEqual(["get"]);
  expect(comments?.handlers).toEqual([blogPublicRateLimiter, expect.any(Function)]);
});
