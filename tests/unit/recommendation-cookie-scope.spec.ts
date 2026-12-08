// Row 299: the recommendation service's cookie parsing is scoped to the one route
// that reads a session, instead of being mounted on the whole app.
//
// The service has exactly one route, a POST behind isAuthenticated, and nothing
// else it serves reads a cookie - not the root handler, not the health routes.
// An app-level `app.use(cookieParser())` therefore put every handler behind
// cookie middleware it did not need, which is what CodeQL reports as cookie
// middleware serving a request handler without CSRF protection. The parser moved
// onto the route, ahead of the guard that reads req.cookies.
//
// What this has to prove: the parser is still in the chain, it still runs before
// the guard, and the guard still sees the cookie parsed. A test that only read
// the source could pass while the request path was broken.
import http from "http";
import express from "express";

const seenCookies: any[] = [];

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { userAnalytics: { update: jest.fn() } },
}));
jest.mock("@packages/libs/redis/rate-limit-store", () => ({
  RedisRateLimitStore: class {
    init() {}
    increment() {}
    decrement() {}
    resetKey() {}
  },
}));
jest.mock("../../apps/recommendation-service/src/controllers/recommendation", () => ({
  getRecommendedProducts: jest.fn((req: any, res: any) => res.status(200).json({ ok: true })),
}));
jest.mock("@packages/middleware/isAuthenticated", () => ({
  __esModule: true,
  default: jest.fn((req: any, res: any) => {
    seenCookies.push(req.cookies);
    res.status(401).json({ message: "unauthorized" });
  }),
}));
jest.mock("@packages/middleware/authorizeRoles", () => ({
  hasUserAccount: jest.fn((req: any, res: any, next: any) => next()),
}));
jest.mock("@packages/middleware/require-browser-origin", () => ({
  requireBrowserOrigin: jest.fn((req: any, res: any, next: any) => next()),
}));

import router from "../../apps/recommendation-service/src/routes/recommendation.routes";
import isAuthenticated from "@packages/middleware/isAuthenticated";
import { readFileSync } from "fs";
import { join } from "path";

const ROUTE_FILE = join(__dirname, "../../apps/recommendation-service/src/routes/recommendation.routes.ts");
const MAIN_FILE = join(__dirname, "../../apps/recommendation-service/src/main.ts");

const get = (port: number, path: string, headers: Record<string, string>) =>
  new Promise<number>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: "POST", headers }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end();
  });

beforeEach(() => {
  seenCookies.length = 0;
});

it("puts the cookie parser in the route's own chain, ahead of the guard", () => {
  const route = (router as any).stack.find((layer: any) => layer.route)?.route;
  const names = route.stack.map((layer: any) => layer.name);
  const handles = route.stack.map((layer: any) => layer.handle);

  expect(names[0]).toBe("cookieParser");
  // The guard is mocked here, so it is found by identity rather than by name.
  expect(handles.indexOf(isAuthenticated)).toBeGreaterThan(0);
});

it("still hands the guard the parsed cookie, so the scoped parser is in the live path", async () => {
  const app = express();
  app.use("/api", router);
  const server = app.listen(0);
  const port = (server.address() as any).port;

  try {
    const status = await get(port, "/api/get-recommendation-products", {
      Cookie: "userRefreshToken=abc.def.ghi",
    });

    // The guard answered, which means the request reached it.
    expect(status).toBe(401);
    expect(seenCookies).toHaveLength(1);
    // Parsed, not the raw header: this is what isAuthenticated reads.
    expect(seenCookies[0]).toMatchObject({ userRefreshToken: "abc.def.ghi" });
  } finally {
    server.close();
  }
});

it("does not parse cookies for the whole app any more", () => {
  const main = readFileSync(MAIN_FILE, "utf8");

  expect(main).not.toContain("app.use(cookieParser())");
  expect(main).not.toContain("cookie-parser");

  // And the route file is where it lives now, not nowhere.
  const routes = readFileSync(ROUTE_FILE, "utf8");
  expect(routes).toContain('from "cookie-parser"');
  expect(routes).toContain("cookieParser(),");
});
