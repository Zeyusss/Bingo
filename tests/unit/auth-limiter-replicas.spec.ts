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

