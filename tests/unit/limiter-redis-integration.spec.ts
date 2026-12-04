// The unit spec fakes Redis, so it cannot tell a working Lua script from a
// broken one. This runs the same scripts against a real server. It is skipped
// unless REDIS_URL is set, because CI has no Redis:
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

  afterAll(async () => {
    await client.flushall();
    await client.quit();
  });

  beforeEach(async () => {
    await client.flushall();
  });

  const count = () => client.eval(COUNT_FAILURE_SCRIPT, 1, counter, 900) as Promise<number>;
  const open = (seconds: number) =>
    client.eval(OPEN_LONGEST_WINDOW_SCRIPT, 1, window, seconds) as Promise<number>;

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
    expect(await client.ttl(window)).toBe(60);
    expect(await open(4)).toBe(0);
    expect(await client.ttl(window)).toBe(60);
    await client.del(window);
    expect(await open(4)).toBe(1);
    expect(await open(60)).toBe(1);
    expect(await client.ttl(window)).toBe(60);
  });
});
