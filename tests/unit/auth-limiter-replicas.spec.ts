jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: require("./helpers/limiter-redis").mockRedis }));
jest.mock("@packages/libs/logs/structured-logger", () => ({ createLogger: () => ({ warning: jest.fn() }) }));
import express from "express";
import { clearCounts, mockRedis } from "./helpers/limiter-redis";

const replicas = (path: string) => {
  jest.doMock("@packages/libs/redis", () => ({ __esModule: true, default: mockRedis }));
  let a: any, b: any;
  jest.isolateModules(() => { a = require(path); });
  jest.isolateModules(() => { b = require(path); });
  return [a, b];
};
const listen = async (limiter: any, code = 400) => {
  const app = express();
  app.set("trust proxy", "loopback");
  app.all("/test", (req: any, _res, next) => { req.user = { id: "account-1" }; next(); }, limiter, (_req, res) => res.status(code).json({}));
  const server = app.listen(0);
  await new Promise<void>(r => server.once("listening", r));
  return { server, url: `http://127.0.0.1:${(server.address() as any).port}/test` };
};
const servers: any[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map(s => new Promise<void>(r => { s.closeAllConnections(); s.close(() => r()); }))); clearCounts(); });

it.each([
  ["loginRateLimiter", 10], ["logoutLimiter", 20], ["otpRateLimiter", 10],
  ["sensitiveRouteLimiter", 60], ["changePasswordLimiter", 5],
])("%s shares its budget across fresh module instances", async (name, max) => {
  const modules = replicas("../../apps/auth-service/src/middleware/loginRateLimiter");
  const nodes = await Promise.all(modules.map(m => listen(m[name])));
  servers.push(...nodes.map(n => n.server));
  for (let i = 0; i < Number(max); i++) expect((await fetch(nodes[i % 2].url, { method: "POST" })).status).toBe(400);
  expect((await fetch(nodes[0].url, { method: "POST" })).status).toBe(429);
  expect(mockRedis.incr).toHaveBeenCalled();
});


// The reviewer's finding on this PR: sensitiveRouteLimiter had no keyGenerator
// before it moved to Redis, so its 60 per 15 minutes was one bucket per address
// shared by every route that mounts it. Giving it the perIpAndRoute its
// neighbours use would have split that into 60 per route - six routes, sixfold
// the ceiling on the exact routes where an attacker guesses OTPs and resets
// passwords. This test pins the shared budget, not just the number.
it("sensitiveRouteLimiter keeps one budget per address across every route that mounts it", async () => {
  const [mod] = replicas("../../apps/auth-service/src/middleware/loginRateLimiter");
  const paths = ["/user-registration", "/verify-user", "/reset-password-user", "/seller-registration"];
  const app = express();
  app.set("trust proxy", "loopback");
  for (const path of paths) {
    app.post(path, mod.sensitiveRouteLimiter, (_req, res) => res.status(400).json({}));
  }
  const server = app.listen(0);
  await new Promise<void>(r => server.once("listening", r));
  servers.push(server);
  const port = (server.address() as any).port;
  const post = (path: string) => fetch(`http://127.0.0.1:${port}${path}`, { method: "POST" });

  // 60 in total, whichever route they arrive on.
  for (let i = 0; i < 60; i++) {
    expect((await post(paths[i % paths.length])).status).toBe(400);
  }
  // Every route is spent at once, because they share the one allowance.
  for (const path of paths) {
    expect((await post(path)).status).toBe(429);
  }

  // And one counter behind it: the key carries the address and a fixed name,
  // never the route.
  const keys = [...new Set(mockRedis.incr.mock.calls.map((call: any[]) => call[0]))];
  expect(keys).toHaveLength(1);
  expect(keys[0]).toMatch(/127\.0\.0\.1$/);
  for (const path of paths) expect(keys[0]).not.toContain(path);
});
