// The per-IP limiters cap one address. They say nothing about an account: a
// thousand addresses each get their own allowance against the same email. This
// covers the per-account counter added on top of them - five free failures, then
// a delay window that doubles and caps, counted for invented addresses too so the
// 429 cannot be used to learn which addresses are real, and never able to block a
// login when Redis is unreachable.
const store = new Map<string, { value: string; ttl: number }>();

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    incr: jest.fn(async (key: string) => {
      const next = Number(store.get(key)?.value ?? 0) + 1;
      store.set(key, { value: String(next), ttl: store.get(key)?.ttl ?? -1 });
      return next;
    }),
    expire: jest.fn(async (key: string, ttl: number) => {
      const entry = store.get(key);
      if (entry) store.set(key, { ...entry, ttl });
      return 1;
    }),
    set: jest.fn(async (key: string, value: string, _ex: string, ttl: number) => {
      store.set(key, { value, ttl });
      return "OK";
    }),
    del: jest.fn(async (...keys: string[]) => {
      let removed = 0;
      for (const key of keys) removed += store.delete(key) ? 1 : 0;
      return removed;
    }),
    ttl: jest.fn(async (key: string) => store.get(key)?.ttl ?? -2),
  },
}));

import express from "express";
import type { AddressInfo } from "net";
import redis from "@packages/libs/redis";
import {
  accountAttemptGate,
  clearAccountFailures,
  recordAccountFailure,
} from "../../apps/auth-service/src/middleware/accountAttemptLimiter";

let server: any;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  // Stands in for the login controller: a wrong password records a failure.
  app.post("/api/login-user", accountAttemptGate, async (req: any, res: any) => {
    await recordAccountFailure(req.body?.email);
    res.status(401).json({ status: "error", message: "Invalid email or password" });
  });
  await new Promise<void>((r) => (server = app.listen(0, r)));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise((r) => server.close(r)));

beforeEach(() => {
  store.clear();
  jest.clearAllMocks();
});

const attempt = async (email: string) => {
  const res = await fetch(base + "/api/login-user", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "WrongPass1" }),
  });
  return { status: res.status, retryAfter: res.headers.get("retry-after") };
};

const delayKeys = () => [...store.keys()].filter((k) => k.startsWith("login_delay:"));

describe("per-account login failures", () => {
  it("allows six failures and then refuses until the window closes", async () => {
    const email = "victim@bingo.test";
    for (let i = 0; i < 6; i++) expect((await attempt(email)).status).toBe(401);
    const refused = await attempt(email);
    expect(refused.status).toBe(429);
    expect(Number(refused.retryAfter)).toBeGreaterThan(0);
  });

  it("answers an invented address exactly like a real one", async () => {
    const invented = "nobody-at-all@bingo.test";
    for (let i = 0; i < 6; i++) expect((await attempt(invented)).status).toBe(401);
    const refused = await attempt(invented);
    expect(refused.status).toBe(429);
    // Same body shape as a real account: the 429 says nothing about existence.
    expect(Number(refused.retryAfter)).toBeGreaterThan(0);
  });

  it("keeps one account's window away from another", async () => {
    const first = "one@bingo.test";
    for (let i = 0; i < 7; i++) await attempt(first);
    expect((await attempt(first)).status).toBe(429);
    expect((await attempt("two@bingo.test")).status).toBe(401);
  });

  it("doubles the window and caps it at a minute", async () => {
    const email = "escalate@bingo.test";
    const ttls: number[] = [];
    // failures 1-5 are free, so the first window appears on the sixth
    for (let i = 0; i < 15; i++) {
      await recordAccountFailure(email);
      const [key] = delayKeys();
      if (key) ttls.push(store.get(key)!.ttl);
    }
    expect(ttls).toEqual([2, 4, 8, 16, 32, 60, 60, 60, 60, 60]);
  });

  it("forgets the failures once the password is right", async () => {
    const email = "returns@bingo.test";
    for (let i = 0; i < 6; i++) await attempt(email);
    expect((await attempt(email)).status).toBe(429);
    await clearAccountFailures(email);
    expect((await attempt(email)).status).toBe(401);
  });

  it("never puts the address itself in a Redis key", async () => {
    const email = "private.person@bingo.test";
    for (let i = 0; i < 7; i++) await attempt(email);
    expect(store.size).toBeGreaterThan(0);
    for (const key of store.keys()) {
      expect(key).not.toContain(email);
      expect(key).not.toContain("private.person");
    }
  });

  it("lets the login through when Redis is down", async () => {
    (redis.ttl as jest.Mock).mockRejectedValueOnce(new Error("redis down"));
    (redis.incr as jest.Mock).mockRejectedValueOnce(new Error("redis down"));
    // Neither the gate nor the counter may turn a Redis outage into a dead login.
    expect((await attempt("during-outage@bingo.test")).status).toBe(401);
  });
});
