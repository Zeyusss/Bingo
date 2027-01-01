/**
 * The dashboard limiter's key is the mount, not the caller alone.
 *
 * The gateway mounted ONE limiter instance on the three dashboard mounts, so an
 * admin had one 500-a-minute budget for all of them: a revenue panel stuck
 * refetching spent it on its own and the recent-orders table, the device-usage
 * panel and the rest of the dashboard then refused that address. The fix gives
 * each mount its own bucket and keeps a per-address backstop over the group, so
 * the total is still bounded.
 *
 * The backstop sits below the sum of the mounts (1,000 against three at 500) on
 * purpose: a backstop set at the total could never refuse anything, and a guard
 * no request can reach is one nobody can prove. The last case below drives it.
 *
 * The key is the mount and never the path. A per-path key mints a bucket per
 * sub-page, which is no limit at all once the caller picks the paths.
 *
 * These run the real factories against a real Redis this spec starts, because
 * the whole point is the key that reaches redis.
 */
import express from "express";
import http from "http";
import net from "net";
import { spawn, spawnSync, ChildProcess } from "child_process";

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = net.createServer();
    probe.listen(0, () => {
      const { port } = probe.address() as any;
      probe.close(() => resolve(port));
    });
  });

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A missing binary is a hard failure that says what to do: a suite that quietly
// skips itself is how this guarantee stops being tested.
const findRedis = (): string => {
  const candidates = [
    process.env.REDIS_TEST_BIN,
    ...(process.env.PATH ?? "")
      .split(":")
      .filter(Boolean)
      .map((dir) => `${dir}/redis-server`),
    // The build directory `scripts/ensure-redis.mjs` and CI both put the binary in, probed last.
    // The other three suites that start a Redis already look here; these two did not, so a box with
    // the binary built and no REDIS_TEST_BIN threw for a reason the reader could not see. The path is
    // a convention rather than a setting, which is why it is written out here as it is there.
    "/tmp/redis-7.2.5/src/redis-server",
  ].filter(Boolean) as string[];
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ["--version"], { stdio: "ignore" });
    if (!probe.error && probe.status === 0) return candidate;
  }
  throw new Error(
    "No redis-server found: this spec needs a real Redis to show which key the limiter writes. Install redis-server, or set REDIS_TEST_BIN to the binary.",
  );
};

const DASHBOARD_REFUSAL = "Dashboard rate limit exceeded. Reducing polling frequency temporarily.";

// The three mounts main.ts puts the dashboard group on.
const REVENUE = "/admin/api/dashboard/revenue";
const ROOT = "/admin/api/dashboard";
const ORDERS = "/order/api/get-recent-orders";

let redisProc: ChildProcess | null = null;
let server: http.Server | null = null;
let port = 0;
let redis: any;

const closeServer = async () => {
  if (!server) return;
  const s = server;
  server = null;
  await new Promise<void>((resolve) => s.close(() => resolve()));
};

// The three mounts wired the way main.ts wires them: backstop, then the mount's
// own bucket, then the handler.
const buildApp = async (routeMax: number, globalMax: number) => {
  process.env.RATE_LIMIT_DASHBOARD_MAX = String(routeMax);
  process.env.RATE_LIMIT_DASHBOARD_GLOBAL_MAX = String(globalMax);
  const { createDashboardBackstopLimiter, createDashboardRouteLimiter } = require("../../apps/api-gateway/src/rate-limiters");

  const app = express();
  const ok = (mount: string) => (_req: any, res: any) => res.json({ ok: true, mount });
  const backstop = createDashboardBackstopLimiter(["/health"]);
  const routeLimiters = {
    revenue: createDashboardRouteLimiter("revenue", ["/health"]),
    dashboard: createDashboardRouteLimiter("dashboard", ["/health"]),
    orders: createDashboardRouteLimiter("orders", ["/health"]),
  };
  app.use(REVENUE, backstop, routeLimiters.revenue, ok("revenue"));
  app.use(ROOT, backstop, routeLimiters.dashboard, ok("dashboard"));
  app.use(ORDERS, backstop, routeLimiters.orders, ok("orders"));

  await closeServer();
  server = http.createServer(app);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  port = (server!.address() as any).port;
};

const hit = async (path: string) => {
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body: body as any };
};

const keys = async () => (await redis.keys("ratelimit:dashboard*")).sort();

beforeAll(async () => {
  const redisPort = await freePort();
  process.env.REDIS_DATABASE_URL = `redis://127.0.0.1:${redisPort}`;
  redisProc = spawn(findRedis(), ["--port", String(redisPort), "--save", "", "--appendonly", "no"], {
    stdio: "ignore",
  });
  await wait(400);
  // The module reads the URL when it is first required, so the environment is
  // set before the require rather than at the top of the file.
  redis = require("@packages/libs/redis").default;
}, 60000);

afterAll(async () => {
  await closeServer();
  try { await redis?.disconnect?.(); } catch {}
  redisProc?.kill("SIGKILL");
  await wait(200);
});

beforeEach(async () => {
  await redis.flushall();
});

it("does not refuse the other dashboard mounts because one panel spent its budget", async () => {
  await buildApp(3, 100);

  for (let i = 0; i < 3; i++) {
    expect((await hit(REVENUE)).status).toBe(200);
  }
  // The revenue bucket is full and the other two mounts have spent nothing.
  const root = await hit(ROOT);
  expect(root.status).toBe(200);
  expect(root.body.mount).toBe("dashboard");
  const orders = await hit(ORDERS);
  expect(orders.status).toBe(200);
  expect(orders.body.mount).toBe("orders");

  // One key per mount plus the group backstop, and the mounts never share.
  expect(await keys()).toEqual([
    `ratelimit:dashboard-dashboard:127.0.0.1`,
    `ratelimit:dashboard-orders:127.0.0.1`,
    `ratelimit:dashboard-revenue:127.0.0.1`,
    `ratelimit:dashboard:127.0.0.1`,
  ]);
}, 60000);

it("refuses the panel that spent its own budget", async () => {
  await buildApp(3, 100);

  for (let i = 0; i < 3; i++) {
    expect((await hit(REVENUE)).status).toBe(200);
  }
  const refused = await hit(REVENUE);
  expect(refused.status).toBe(429);
  expect(refused.body.message).toBe(DASHBOARD_REFUSAL);
}, 60000);

it("keys on the mount, not on the path, so a sub-page cannot mint a bucket", async () => {
  await buildApp(3, 100);

  // The dashboard root serves several panels; they are one mount, one budget.
  for (const sub of ["/device-usage", "/world-activity", "/recent-activity"]) {
    expect((await hit(`${ROOT}${sub}`)).status).toBe(200);
  }
  expect((await hit(`${ROOT}/revenue-by-day`)).status).toBe(429);

  const rootKeys = (await keys()).filter((k: string) => k === "ratelimit:dashboard-dashboard:127.0.0.1");
  expect(rootKeys).toHaveLength(1);
  // Four requests, one bucket: the refused one was counted in the same key.
  expect(await redis.get("ratelimit:dashboard-dashboard:127.0.0.1")).toBe("4");
}, 60000);

it("keeps a per-address backstop over the group, below the sum of the mounts", async () => {
  await buildApp(10, 5);

  for (let i = 0; i < 3; i++) {
    expect((await hit(REVENUE)).status).toBe(200);
  }
  for (let i = 0; i < 2; i++) {
    expect((await hit(ROOT)).status).toBe(200);
  }
  // Six across the group is over the backstop, and the orders bucket is still
  // empty - so what refused it was the backstop, not its own limit.
  const refused = await hit(ORDERS);
  expect(refused.status).toBe(429);
  expect(refused.body.message).toBe(DASHBOARD_REFUSAL);
  expect(await redis.get("ratelimit:dashboard-orders:127.0.0.1")).toBeNull();

  // The mounts' own buckets were not charged for a request the backstop refused.
  expect(await redis.get("ratelimit:dashboard-revenue:127.0.0.1")).toBe("3");
  expect(await redis.get("ratelimit:dashboard-dashboard:127.0.0.1")).toBe("2");
}, 60000);
