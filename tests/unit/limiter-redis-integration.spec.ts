// The unit spec fakes Redis, so it cannot tell a working Lua script from a
// broken one. This runs the same scripts against a real server. It is skipped
// unless REDIS_URL is set. CI sets it in the unit job, next to the step that
// installs the server, so these cases do run there; on a box without one:
//   REDIS_URL=redis://127.0.0.1:6379 npx jest -c jest.unit.config.js tests/unit/limiter-redis-integration.spec.ts
import Redis from "ioredis";
import {
  COUNT_FAILURE_SCRIPT,
  OPEN_LONGEST_WINDOW_SCRIPT,
  REPAIR_COUNTER_TTL_SCRIPT,
} from "../../apps/auth-service/src/middleware/accountAttemptLimiter";

const url = process.env.REDIS_URL;
const describeWithRedis = url ? describe : describe.skip;

describeWithRedis("the limiter scripts against a real Redis", () => {
  let client: Redis;
  const counter = "login_fail:integration";
  const window = "login_delay:integration";

  beforeAll(async () => {
    client = new Redis(url as string, { lazyConnect: true });
    await client.connect();
  });

  // Only this spec's own keys are removed. REDIS_URL can point at a shared dev
  // server, and flushall there deletes every other key on it.
  const clearOwnKeys = () => client.del(counter, window);

  afterAll(async () => {
    await clearOwnKeys();
    await client.quit();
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
