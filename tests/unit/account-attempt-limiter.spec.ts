// The per-IP limiters cap one address. They say nothing about an account: a
// thousand addresses each get their own allowance against the same email. This
// covers the per-account counter added on top of them - five free failures, the
// sixth opening a 2s window and the seventh refused, counted for invented
// addresses too so the 429 cannot be used to learn which addresses are real,
// never shortened once open, and never able to block a login when Redis is
// unreachable.
//
// Redis is faked here, so the assertions also pin what the middleware sends each
// script: the script itself, the number of keys, the key and the argument. A
// script whose body is wrong cannot be caught this way; limiter-redis-integration
// runs the same scripts against a real Redis for that.
import crypto from "crypto";

const store = new Map<string, { value: string; ttl: number }>();

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    // The same behaviour the scripts have, and a throw for anything else, so a
    // changed or misspelled script does not quietly pass.
    eval: jest.fn(async (script: string, _numKeys: number, ...args: (string | number)[]) => {
      const [key, arg] = args.map(String);
      if (script.includes("INCR")) {
        const next = Number(store.get(key)?.value ?? 0) + 1;
        const existing = store.get(key)?.ttl ?? -1;
        store.set(key, {
          value: String(next),
          ttl: existing < 0 ? Number(arg) : existing,
        });
        return next;
      }
      if (script.includes("SET")) {
        const window = Number(arg);
        if ((store.get(key)?.ttl ?? -2) < window) {
          store.set(key, { value: "1", ttl: window });
          return 1;
        }
        return 0;
      }
      if (script.includes("EXPIRE")) {
        // Repair: only a counter with no expiry gets one.
        const entry = store.get(key);
        if (!entry || entry.ttl >= 0) return 0;
        store.set(key, { ...entry, ttl: Number(arg) });
        return 1;
      }
      throw new Error("unexpected script passed to redis.eval: " + script);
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
import type { NextFunction, Request, Response } from "express";
import type { Server } from "http";
import redis from "@packages/libs/redis";
import { AuthError } from "@packages/error-handler";
import { errorMiddleware } from "@packages/error-handler/error-middleware";
import {
  accountAttemptGate,
  clearAccountFailures,
  COUNT_FAILURE_SCRIPT,
  OPEN_LONGEST_WINDOW_SCRIPT,
  recordAccountFailure,
} from "../../apps/auth-service/src/middleware/accountAttemptLimiter";

let server: Server;
let base: string;

const hash = (email: string) =>
  crypto.createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
const countKeyFor = (email: string) => `login_fail:${hash(email)}`;
const delayKeyFor = (email: string) => `login_delay:${hash(email)}`;

const ttlOf = (key: string) => {
  const entry = store.get(key);
  if (!entry) throw new Error(`no such key: ${key}`);
  return entry.ttl;
};

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  // Stands in for the login controller: a wrong password records a failure and
  // answers the way userLogin does for an unknown address and for a bad
  // password alike - the same AuthError, rendered by the real error middleware.
  app.post(
    "/api/login-user",
    accountAttemptGate,
    async (req: Request, _res: Response, next: NextFunction) => {
      await recordAccountFailure((req.body as { email?: unknown } | undefined)?.email);
      next(new AuthError("Invalid email or password"));
    },
  );
  app.use(errorMiddleware);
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
  return {
    status: res.status,
    retryAfter: res.headers.get("retry-after"),
    body: await res.json(),
  };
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
    const real = "someone-real@bingo.test";
    const invented = "nobody-at-all@bingo.test";
    for (let i = 0; i < 6; i++) {
      const realTry = await attempt(real);
      const inventedTry = await attempt(invented);
      expect(realTry.status).toBe(401);
      // Same status, same body, whichever address was tried.
      expect(inventedTry.body).toEqual(realTry.body);
      expect(realTry.body).toEqual({
        status: "error",
        message: "Invalid email or password",
      });
    }
    const realRefused = await attempt(real);
    const inventedRefused = await attempt(invented);
    expect(realRefused.status).toBe(429);
    expect(inventedRefused.status).toBe(429);
    // The message is fixed; retryAfter is that address's own remaining window,
    // which is the attacker's own failure count, not a fact about the account.
    expect(realRefused.body.status).toBe("error");
    expect(realRefused.body.message).toBe(
      "Too many failed attempts for this account. Please wait before trying again.",
    );
    expect(inventedRefused.body.status).toBe(realRefused.body.status);
    expect(inventedRefused.body.message).toBe(realRefused.body.message);
    // The wait lives in the Retry-After header now, not in a body field: both
    // addresses still get the same treatment, which is what keeps the 429 from
    // telling an attacker which addresses exist.
    expect(Number(realRefused.retryAfter)).toBeGreaterThan(0);
    expect(Number(inventedRefused.retryAfter)).toBeGreaterThan(0);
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
      if (key) ttls.push(ttlOf(key));
    }
    expect(ttls).toEqual([2, 4, 8, 16, 32, 60, 60, 60, 60, 60]);
  });

  it("sends the counter script its key and the fifteen-minute window", async () => {
    const email = "wiring@bingo.test";
    await recordAccountFailure(email);
    expect(redis.eval).toHaveBeenCalledWith(
      COUNT_FAILURE_SCRIPT,
      1,
      countKeyFor(email),
      900,
    );
    expect(ttlOf(countKeyFor(email))).toBe(900);
  });

  it("sends the window script the delay the count earns, and never a shorter one", async () => {
    const email = "shrinking@bingo.test";
    // Six failures already counted, and a full window already open.
    store.set(countKeyFor(email), { value: "6", ttl: 900 });
    store.set(delayKeyFor(email), { value: "1", ttl: 60 });
    // The seventh failure earns 4s. It must not cut the 60s short.
    await recordAccountFailure(email);
    expect(redis.eval).toHaveBeenCalledWith(
      OPEN_LONGEST_WINDOW_SCRIPT,
      1,
      delayKeyFor(email),
      4,
    );
    expect(ttlOf(delayKeyFor(email))).toBe(60);
  });

  it("never leaves a counter key without an expiry", async () => {
    const email = "ttl-fails@bingo.test";
    const counterKey = countKeyFor(email);
    // Redis applies the INCR inside the script and can still fail the EXPIRE,
    // leaving a counter that never resets. Nothing may keep such a key.
    (redis.eval as jest.Mock).mockImplementationOnce(async () => {
      store.set(counterKey, { value: "1", ttl: -1 });
      throw new Error("EXPIRE failed");
    });
    expect((await attempt(email)).status).toBe(401);
    const left = store.get(counterKey);
    expect(left === undefined || left.ttl > 0).toBe(true);
    // And the next failure repairs a counter that lost its expiry.
    store.set(counterKey, { value: "1", ttl: -1 });
    await attempt(email);
    expect(ttlOf(counterKey)).toBeGreaterThan(0);
  });

  it("does not push out a counter that still has an expiry", async () => {
    const email = "still-running@bingo.test";
    const counterKey = countKeyFor(email);
    // A counter with 5 minutes left, and a script that fails before it counts.
    store.set(counterKey, { value: "6", ttl: 300 });
    (redis.eval as jest.Mock).mockRejectedValueOnce(new Error("redis hiccup"));
    expect((await attempt(email)).status).toBe(401);
    // The repair must leave it alone: extending it would keep the escalation
    // alive past the fifteen minutes it was meant to live.
    expect(ttlOf(counterKey)).toBe(300);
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
    (redis.eval as jest.Mock).mockRejectedValue(new Error("redis down"));
    // Neither the gate nor the counter may turn a Redis outage into a dead login.
    expect((await attempt("during-outage@bingo.test")).status).toBe(401);
  });
});
