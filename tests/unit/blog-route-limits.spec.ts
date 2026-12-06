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
import { blogAuthenticatedRateLimiter } from "../../apps/blog-service/src/middleware/rateLimiter";

const layers: any[] = (blogRoutes as any).stack.filter((layer: any) => layer.route);
const routes = layers.map((layer) => ({
  path: layer.route.path as string,
  methods: Object.keys(layer.route.methods) as string[],
  handlers: layer.route.stack.map((step: any) => step.handle) as unknown[],
}));

it("rate-limits every authenticated blog route", () => {
  const authenticated = routes.filter((route) => route.handlers.length > 1);
  // Every route in the file except the two public reads.
  expect(authenticated.length).toBeGreaterThanOrEqual(18);
  for (const route of authenticated) {
    expect({ path: route.path, first: route.handlers[0] }).toEqual({
      path: route.path,
      first: blogAuthenticatedRateLimiter,
    });
  }
});

it("leaves the public reads unlimited", () => {
  const unguarded = routes.filter((route) => route.handlers.length === 1);
  // Row 377 adds a third public read: a page of comments on a published post,
  // gated by the same visibility check the post read applies.
  expect(unguarded.map((route) => route.path).sort()).toEqual([
    "/",
    "/:blogId",
    "/:blogId/comments",
  ]);
});
