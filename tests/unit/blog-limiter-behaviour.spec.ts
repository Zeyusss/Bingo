// The structural spec proves every authenticated blog route starts with the
// limiter. It would pass a limiter keyed on a constant, or one tighter than the
// gateway. This pins behaviour: a burst above the gateway's 200 a minute passes,
// and two addresses get separate buckets.
jest.mock("@packages/libs/redis", () => {
  const counts = new Map<string, number>();
  return {
    __esModule: true,
    default: {
      __counts: counts,
      incr: jest.fn(async (key: string) => {
        const next = (counts.get(key) ?? 0) + 1;
        counts.set(key, next);
        return next;
      }),
      pexpire: jest.fn(async () => 1),
      pttl: jest.fn(async () => 60_000),
      decr: jest.fn(async () => 0),
      del: jest.fn(async () => 1),
    },
  };
});

import redis from "@packages/libs/redis";
import { blogAuthenticatedRateLimiter } from "../../apps/blog-service/src/middleware/rateLimiter";

const counts = (redis as any).__counts as Map<string, number>;

const hit = async (ip: string) => {
  const req: any = { ip, socket: {}, method: "GET", baseUrl: "", path: "/my-blogs", headers: {}, app: { get: () => false } };
  const res: any = { statusCode: 200, headers: {} };
  res.set = (v: Record<string, unknown>) => Object.assign(res.headers, v);
  res.setHeader = (k: string, v: unknown) => { res.headers[k] = v; };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = () => res;
  res.send = () => res;
  res.end = () => res;
  const next = jest.fn();
  await blogAuthenticatedRateLimiter(req, res, next);
  return { res, next };
};

beforeEach(() => counts.clear());

it("lets a burst above the gateway's 200 a minute through", async () => {
  for (let i = 0; i < 210; i += 1) {
    const { res, next } = await hit("203.0.113.7");
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
  }
});

it("gives two addresses separate buckets", async () => {
  for (let i = 0; i < 240; i += 1) await hit("203.0.113.7");
  const blocked = await hit("203.0.113.7");
  expect(blocked.res.statusCode).toBe(429);
  const other = await hit("198.51.100.9");
  expect(other.next).toHaveBeenCalledTimes(1);
  expect(other.res.statusCode).toBe(200);
});
