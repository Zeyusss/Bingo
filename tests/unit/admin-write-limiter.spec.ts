jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: require("./helpers/limiter-redis").mockRedis }));
jest.mock("@packages/libs/logs/structured-logger", () => ({ createLogger: () => ({ warning: jest.fn() }) }));
import express from "express";
import { readFileSync } from "fs";
import { join } from "path";
import { createAdminWriteLimiter } from "../../apps/admin-service/src/middleware/write-limiter";
import { clearCounts } from "./helpers/limiter-redis";

afterEach(clearCounts);
it("shares an address's write budget across replicas, not across addresses", async () => {
  const servers: any[] = [];
  const urls: string[] = [];
  try {
    for (let i = 0; i < 2; i++) {
      const app = express(); app.set("trust proxy", "loopback");
      app.post("/write", createAdminWriteLimiter(2), (_req, res) => res.status(204).end());
      const server = app.listen(0); servers.push(server);
      await new Promise<void>(r => server.once("listening", r));
      urls.push(`http://127.0.0.1:${(server.address() as any).port}/write`);
    }
    const post = (n: number, ip = "203.0.113.1") => fetch(urls[n], { method: "POST", headers: { "x-forwarded-for": ip } });
    expect((await post(0)).status).toBe(204);
    expect((await post(1)).status).toBe(204);
    const denied = await post(0);
    expect(denied.status).toBe(429);
    expect(await denied.json()).toMatchObject({ code: "rate_limited" });
    expect((await post(1, "198.51.100.2")).status).toBe(204);
  } finally { await Promise.all(servers.map(s => new Promise<void>(r => { s.closeAllConnections(); s.close(() => r()); }))); }
});
it("mounts the write limiter after authorization on every real write registration", () => {
  const source = readFileSync(join(__dirname, "../../apps/admin-service/src/routes/admin.routes.ts"), "utf8");
  const writes = source.match(/router\.(?:post|put|patch|delete)\([\s\S]*?\);/g) || [];
  // 35 before the commission rate became a setting; the rate write is the 36th
  // and the loop below is what checks it, not this number.
  expect(writes.length).toBe(36);
  for (const route of writes) {
    expect(route).toContain("adminWriteLimiter");
    const roleAt = Math.max(route.indexOf("isAdmin,"), route.indexOf("hasUserAccount,"));
    expect(roleAt).toBeGreaterThan(-1);
    expect(route.indexOf("adminWriteLimiter")).toBeGreaterThan(roleAt);
  }
  const reads = source.match(/router\.get\([\s\S]*?\);/g) || [];
  for (const route of reads) expect(route).not.toContain("adminWriteLimiter");
});
