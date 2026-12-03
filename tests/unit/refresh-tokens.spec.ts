const store = new Map<string, number>();

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    set: jest.fn(async (key: string, _v: string, _ex: string, ttl: number) => {
      store.set(key, ttl);
      return "OK";
    }),
    get: jest.fn(async (key: string) => (store.has(key) ? "1" : null)),
    del: jest.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
    ttl: jest.fn(async (key: string) => store.get(key) ?? -2),
    expire: jest.fn(async (key: string, ttl: number) => {
      if (store.has(key)) store.set(key, ttl);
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
    const token = await issueRefreshToken("u1", "user");
    const payload = jwt.decode(token) as any;
    expect(payload).toMatchObject({ id: "u1", role: "user" });
    expect(payload.jti).toBeTruthy();
    expect(store.get(`refresh:user:u1:${payload.jti}`)).toBe(7 * 24 * 60 * 60);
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
    const token = await issueRefreshToken("s1", "seller");
    await revokeRefreshToken(token);
    expect(await verifyRefreshToken(token)).toBeNull();
  });

  it("logout revokes every role cookie it finds", async () => {
    const a = await issueRefreshToken("u1", "user");
    const b = await issueRefreshToken("a1", "admin");
    await revokeRefreshTokensFromCookies({ refresh_token: a, admin_refresh_token: b });
    expect(await verifyRefreshToken(a)).toBeNull();
    expect(await verifyRefreshToken(b)).toBeNull();
  });

  it("rotation keeps the old token alive only for a short grace time", async () => {
    const token = await issueRefreshToken("u1", "user");
    const payload = await verifyRefreshToken(token);
    await retireRefreshToken(payload!);
    // marked rotated and left only a short grace to live
    expect(store.get(`refresh:user:u1:${payload!.jti}`)).toBe(10);
    // still verifies inside the grace (a second tab refreshing at once)
    expect(await verifyRefreshToken(token)).not.toBeNull();
  });

  it("revoking garbage does not throw", async () => {
    await expect(revokeRefreshToken("not-a-jwt")).resolves.toBeUndefined();
    await expect(revokeRefreshToken(undefined)).resolves.toBeUndefined();
  });
});
