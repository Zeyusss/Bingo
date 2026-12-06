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

it("product limits survive UA rotation and a fresh module instance, without spending another address's budget", async () => {
  const modules = replicas("../../apps/product-service/src/middleware/rateLimiter");
  const nodes = await Promise.all(modules.map(m => listen(m.createRateLimiter({ name: "replica-proof", windowMs: 60000, maxRequests: 3 }))));
  servers.push(...nodes.map(n => n.server));
  const call = (i: number, ip = "203.0.113.1") => fetch(nodes[i % 2].url, { headers: { "user-agent": `different-${i}`, "x-forwarded-for": ip } });
  for (let i = 0; i < 3; i++) expect((await call(i)).status).toBe(400);
  expect((await call(3)).status).toBe(429);
  expect((await call(4, "198.51.100.2")).status).toBe(400);
});
