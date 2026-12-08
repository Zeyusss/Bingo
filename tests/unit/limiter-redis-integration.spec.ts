// The unit spec fakes Redis, so it cannot tell a working Lua script from a
// broken one. This runs the same scripts against a real server.
//
// It starts that server itself, on a free port, rather than waiting for a URL to
// be handed to it. A spec that brings its own stack runs on every machine, a
// developer's included; one that waits for a variable runs only where someone
// remembered to set it. That is how this file spent its whole life skipped: its
// gate was `REDIS_URL`, no workflow ever set one, and a skipped suite reports the
// same green as a passing one. The server comes from the same search the
// live-bus spec uses - REDIS_TEST_BIN, then PATH, then the build directory -
// and a missing binary fails the suite with a message rather than skipping it.
import { spawn, spawnSync, ChildProcess } from "child_process";
import * as net from "net";
import Redis from "ioredis";
import {
  COUNT_FAILURE_SCRIPT,
  OPEN_LONGEST_WINDOW_SCRIPT,
  REPAIR_COUNTER_TTL_SCRIPT,
} from "../../apps/auth-service/src/middleware/accountAttemptLimiter";

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.on("error", reject);
    probe.listen(0, () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

// Resolves once something accepts a connection on the port, so the client is not
// built against a socket the server has not opened yet.
const waitForPort = (port: number, timeoutMs = 10000) =>
  new Promise<void>((resolve, reject) => {
    const started = Date.now();
    const attempt = () => {
      const socket = net.createConnection({ port, host: "127.0.0.1" });
      socket.once("connect", () => {
        socket.destroy();
        resolve();
      });
      socket.once("error", () => {
        socket.destroy();
        if (Date.now() - started > timeoutMs) {
          reject(new Error(`nothing accepted a connection on 127.0.0.1:${port} within ${timeoutMs}ms`));
          return;
        }
        setTimeout(attempt, 50);
      });
    };
    attempt();
  });

const findRedis = (): string => {
  const candidates = [
    process.env.REDIS_TEST_BIN,
    ...(process.env.PATH ?? "")
      .split(":")
      .filter(Boolean)
      .map((dir) => `${dir}/redis-server`),
    "/tmp/redis-7.2.5/src/redis-server",
  ].filter(Boolean) as string[];
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ["--version"], { stdio: "ignore" });
    if (!probe.error && probe.status === 0) return candidate;
  }
  throw new Error(
    "No redis-server found: this spec runs the limiter's Lua scripts against a real server, which cannot be mocked. Install redis-server, or set REDIS_TEST_BIN to the binary.",
  );
};

describe("the limiter scripts against a real Redis", () => {
  let client: Redis;
  let redisProcess: ChildProcess | null = null;
  let redisPort: number;
  const counter = "login_fail:integration";
  const window = "login_delay:integration";

  beforeAll(async () => {
    redisPort = await freePort();
    redisProcess = spawn(
      findRedis(),
      ["--port", String(redisPort), "--save", "", "--appendonly", "no"],
      { stdio: "ignore" },
    );
    await waitForPort(redisPort);
    client = new Redis(`redis://127.0.0.1:${redisPort}`, { lazyConnect: true });
    await client.connect();
  }, 30000);

  // Only this spec's own keys are touched: the server is this spec's own, but the
  // scripts are shared with the login path and a flushall is a habit worth not
  // forming in a file other people copy.
  const clearOwnKeys = () => client.del(counter, window);

  afterAll(async () => {
    // beforeAll can fail (no binary), and afterAll runs anyway.
    if (client) {
      await clearOwnKeys();
      await client.quit();
    }
    redisProcess?.kill("SIGKILL");
    redisProcess = null;
  });

  beforeEach(async () => {
    await clearOwnKeys();
  });

  const count = () => client.eval(COUNT_FAILURE_SCRIPT, 1, counter, 900) as Promise<number>;
  const open = (seconds: number) =>
    client.eval(OPEN_LONGEST_WINDOW_SCRIPT, 1, window, seconds) as Promise<number>;

  // A TTL read a moment after the write is a second shorter, so the assertion is
  // the window, not the exact number: an exact 60 fails on a second boundary.
  const expectWindowOf = async (seconds: number) => {
    const ttl = await client.ttl(window);
    expect(ttl).toBeGreaterThanOrEqual(seconds - 1);
    expect(ttl).toBeLessThanOrEqual(seconds);
  };

  it("counts and always leaves an expiry on the counter", async () => {
    for (let i = 1; i <= 6; i++) expect(await count()).toBe(i);
    expect(await client.ttl(counter)).toBeGreaterThan(880);
  });

  it("repairs a counter that lost its expiry, and only that one", async () => {
    await client.set(counter, "3");
    expect(await client.ttl(counter)).toBe(-1);
    expect(await client.eval(REPAIR_COUNTER_TTL_SCRIPT, 1, counter, 900)).toBe(1);
    expect(await client.ttl(counter)).toBeGreaterThan(880);

    await client.expire(counter, 300);
    const before = await client.ttl(counter);
    expect(await client.eval(REPAIR_COUNTER_TTL_SCRIPT, 1, counter, 900)).toBe(0);
    expect(await client.ttl(counter)).toBeLessThanOrEqual(before);
  });

  it("opens a window and never replaces it with a shorter one", async () => {
    expect(await open(60)).toBe(1);
    await expectWindowOf(60);
    expect(await open(4)).toBe(0);
    await expectWindowOf(60);
    await client.del(window);
    expect(await open(4)).toBe(1);
    expect(await open(60)).toBe(1);
    await expectWindowOf(60);
  });
});
