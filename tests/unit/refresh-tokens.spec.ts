const store = new Map<string, { value: string; ttl: number }>();

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    set: jest.fn(async (key: string, value: string, _ex: string, ttl: number) => {
      store.set(key, { value, ttl });
      return "OK";
    }),
    get: jest.fn(async (key: string) => store.get(key)?.value ?? null),
    del: jest.fn(async (...keys: string[]) => {
      let n = 0;
      for (const key of keys) n += store.delete(key) ? 1 : 0;
      return n;
    }),
    ttl: jest.fn(async (key: string) => store.get(key)?.ttl ?? -2),
    scan: jest.fn(async (_cursor: string, _m: string, pattern: string) => {
      const prefix = pattern.replace(/\*$/, "");
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix));
      return ["0", keys];
    }),
    expire: jest.fn(async (key: string, ttl: number) => {
      const entry = store.get(key);
      if (entry) store.set(key, { ...entry, ttl });
      return 1;
    }),
  },
}));

import * as jwt from "jsonwebtoken";
import {
  issueRefreshToken,
  retireRefreshToken,
  revokeRefreshToken,
  revokeRefreshTokensFromCookies,
  verifyRefreshToken,
} from "../../apps/auth-service/src/utils/refresh-tokens";

describe("refresh tokens", () => {
  const old = process.env.REFRESH_TOKEN_SECRET;
  beforeEach(() => {
    process.env.REFRESH_TOKEN_SECRET = "refresh-secret";
    store.clear();
  });
  afterAll(() => {
    process.env.REFRESH_TOKEN_SECRET = old;
  });

  it("issues a token that carries an id kept in redis for 7 days", async () => {
    const token = await issueRefreshToken("u1", "user", 0);
    const payload = jwt.decode(token) as any;
    expect(payload).toMatchObject({ id: "u1", role: "user" });
    expect(payload.jti).toBeTruthy();
    expect(store.get(`refresh:user:u1:${payload.jti}`)?.ttl).toBe(7 * 24 * 60 * 60);
    expect(await verifyRefreshToken(token)).toMatchObject({ id: "u1" });
  });

  it("rejects tokens without an id, with a bad signature, or not in redis", async () => {
    const legacy = jwt.sign({ id: "u1", role: "user" }, "refresh-secret");
    expect(await verifyRefreshToken(legacy)).toBeNull();
    const forged = jwt.sign({ id: "u1", role: "user", jti: "x" }, "other");
    expect(await verifyRefreshToken(forged)).toBeNull();
    const unknown = jwt.sign({ id: "u1", role: "user", jti: "x" }, "refresh-secret");
    expect(await verifyRefreshToken(unknown)).toBeNull();
  });

  it("logout revokes the token right away", async () => {
    const token = await issueRefreshToken("s1", "seller", 0);
    await revokeRefreshToken(token);
    expect(await verifyRefreshToken(token)).toBeNull();
  });

  it("logout revokes every role cookie it finds", async () => {
    const a = await issueRefreshToken("u1", "user", 0);
    const b = await issueRefreshToken("a1", "admin", 0);
    await revokeRefreshTokensFromCookies({ refresh_token: a, admin_refresh_token: b });
    expect(await verifyRefreshToken(a)).toBeNull();
    expect(await verifyRefreshToken(b)).toBeNull();
  });

  it("presenting a rotated token revokes every session of the account", async () => {
    const token = await issueRefreshToken("u1", "user", 0);
    const otherDevice = await issueRefreshToken("u1", "user", 0);
    const payload = await verifyRefreshToken(token);
    await retireRefreshToken(payload!);
    // the old id stays marked for the rest of its natural life
    expect(store.get(`refresh:user:u1:${payload!.jti}`)).toEqual({
      value: "rotated",
      ttl: 7 * 24 * 60 * 60,
    });
    // reuse is detected: the whole family dies, including other devices
    expect(await verifyRefreshToken(token)).toBeNull();
    expect(await verifyRefreshToken(otherDevice)).toBeNull();
  });

  it("a fresh token still verifies after another one rotated", async () => {
    const oldToken = await issueRefreshToken("u2", "user", 0);
    const payload = await verifyRefreshToken(oldToken);
    const newToken = await issueRefreshToken("u2", "user", 0);
    await retireRefreshToken(payload!);
    expect(await verifyRefreshToken(newToken)).toMatchObject({ id: "u2" });
  });

  it("revoking garbage does not throw", async () => {
    await expect(revokeRefreshToken("not-a-jwt")).resolves.toBeUndefined();
    await expect(revokeRefreshToken(undefined)).resolves.toBeUndefined();
  });
});
