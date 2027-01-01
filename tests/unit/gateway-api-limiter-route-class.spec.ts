/**
 * The api limiter's key is the route class, not the caller alone.
 *
 * The gateway used to mount ONE limiter instance over seven services, so every
 * caller had one 200-a-minute budget for all of them: a session that spent it on
 * /product was refused on /order, /chatting and the rest, and what the user saw
 * was the site stopping rather than one page being rate-limited. The fix gives
 * each mount its own bucket and keeps a looser per-address backstop over the
 * group, so the total is still bounded.
 *
 * The key is the mount and never the path. A per-path key mints a bucket per id
 * (/order/api/order/<id>), which is no limit at all once the caller can invent
 * keys, and unbounded keys in redis. The auth limiter's per-path key is right for
 * login/verify/reset - a fixed handful of paths - and wrong here, so the case
 * below pins the difference rather than leaving it to the next reader.
 *
 * These run the real factory against a real Redis this spec starts, because the
 * whole point is the key that reaches redis.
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

const ROUTE_REFUSAL = "API rate limit exceeded. Please reduce request frequency.";
const BACKSTOP_REFUSAL = "Too many requests. Please wait a moment before trying again.";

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

// Two service mounts wired the way main.ts wires them: backstop, then the
// mount's own bucket, then the handler.
const buildApp = async (routeMax: number, globalMax: number) => {
  process.env.RATE_LIMIT_API_MAX = String(routeMax);
  process.env.RATE_LIMIT_API_GLOBAL_MAX = String(globalMax);
  const { createApiBackstopLimiter, createApiRouteLimiter } = require("../../apps/api-gateway/src/rate-limiters");

  const app = express();
  const ok = (mount: string) => (_req: any, res: any) => res.json({ ok: true, mount });
  for (const mount of ["product", "order"]) {
    app.use(`/${mount}`, createApiBackstopLimiter(["/health"]), createApiRouteLimiter(mount, ["/health"]), ok(mount));
  }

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

const keys = async () => (await redis.keys("ratelimit:*")).sort();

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

it("does not refuse one mount because another mount spent its budget", async () => {
  await buildApp(3, 100);

  for (let i = 0; i < 3; i++) {
    expect((await hit("/product/api/products")).status).toBe(200);
  }
  // The product bucket is full and the order mount has spent nothing.
  const order = await hit("/order/api/orders");
  expect(order.status).toBe(200);
  expect(order.body.mount).toBe("order");

  // One key per mount plus the group backstop, and the two mounts never share.
  expect(await keys()).toEqual([
    `ratelimit:api-order:127.0.0.1`,
    `ratelimit:api-product:127.0.0.1`,
    `ratelimit:api:127.0.0.1`,
  ]);
}, 60000);

it("refuses the mount that spent its own budget", async () => {
  await buildApp(3, 100);

  for (let i = 0; i < 3; i++) {
    expect((await hit("/product/api/products")).status).toBe(200);
  }
  const refused = await hit("/product/api/products");
  expect(refused.status).toBe(429);
  expect(refused.body.message).toBe(ROUTE_REFUSAL);
}, 60000);

it("keys on the mount, not on the path, so an id cannot mint a bucket", async () => {
  await buildApp(3, 100);

  for (const id of ["aaa", "bbb", "ccc"]) {
    expect((await hit(`/product/api/products/${id}`)).status).toBe(200);
  }
  // A fourth id is the fourth request in the same bucket, not a new one.
  expect((await hit("/product/api/products/ddd")).status).toBe(429);

  const productKeys = (await keys()).filter((k: string) => k.startsWith("ratelimit:api-product:"));
  expect(productKeys).toHaveLength(1);
  // Four requests, one bucket: the refused one was counted in the same key, so
  // the ids never became keys of their own.
  expect(await redis.get(productKeys[0])).toBe("4");
}, 60000);

it("keeps a per-address backstop over the group, looser than the mounts", async () => {
  await buildApp(10, 5);

  for (let i = 0; i < 3; i++) {
    expect((await hit("/product/api/products")).status).toBe(200);
  }
  for (let i = 0; i < 2; i++) {
    expect((await hit("/order/api/orders")).status).toBe(200);
  }
  // Six across the group is over the backstop, and it says so in its own words.
  const refused = await hit("/product/api/products");
  expect(refused.status).toBe(429);
  expect(refused.body.message).toBe(BACKSTOP_REFUSAL);

  // The mount's own bucket was not charged for a request the backstop refused.
  expect(await redis.get("ratelimit:api-product:127.0.0.1")).toBe("3");
  expect(await redis.get("ratelimit:api-order:127.0.0.1")).toBe("2");
}, 60000);
