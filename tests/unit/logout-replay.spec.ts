jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: require("./helpers/limiter-redis").mockRedis }));
// Logout has no auth in front of it: it works from whatever cookies the browser
// still carries, and it bumps the account's token version to end the session.
// That makes the token it accepts a credential for ending sessions, so a token
// that is already dead - expired, or from before the last logout - must not be
// able to end anything.
import jwt from "jsonwebtoken";
const mockUsers = { findUnique: jest.fn(), updateMany: jest.fn() };
const mockSellers = { findUnique: jest.fn(), updateMany: jest.fn() };
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { users: mockUsers, sellers: mockSellers },
}));
import fs from "fs";
import path from "path";
import { bumpTokenVersionFromCookies } from "../../apps/auth-service/src/utils/logout-sessions";
import { logoutLimiter } from "../../apps/auth-service/src/middleware/loginRateLimiter";

process.env.ACCESS_TOKEN_SECRET = "test-secret";

const sign = (tv: number, role = "user", id = "u1", expired = false) =>
  jwt.sign({ id, role, tv }, "test-secret", {
    expiresIn: expired ? "-1h" : "15m",
  });

// undefined means the column is absent, which is how every account that has
// never logged out is stored: nothing writes tokenVersion except this bump.
// null is an explicit null, which Mongo stores differently.
let version: number | null | undefined = 5;

// The write is guarded on the version it read, so the mock only moves when the
// guard still matches: that is what makes a concurrent bump win. It matches the
// way Mongo does, which is the point of these checks: a plain null matches a
// stored null and no absent column; only the null-or-missing form matches an
// absent one.
const guardedWrite = async ({ where, data }: any) => {
  const matchesArm = (arm: any) => {
    const field = arm.tokenVersion;
    if (field === null) return version === null;
    if (field?.isSet === false) return version === undefined;
    if (typeof field === "number") return version === field;
    return false;
  };
  const matches = where.OR ? where.OR.some(matchesArm) : matchesArm(where);
  if (!matches) return { count: 0 };
  version = data.tokenVersion;
  return { count: 1 };
};

beforeEach(() => {
  version = 5;
  jest.clearAllMocks();
  mockUsers.findUnique.mockImplementation(async () => ({ tokenVersion: version }));
  mockSellers.findUnique.mockImplementation(async () => ({ tokenVersion: version }));
  mockUsers.updateMany.mockImplementation(guardedWrite);
  mockSellers.updateMany.mockImplementation(guardedWrite);
});

describe("ending a session from cookies", () => {
  it("bumps for an expired token that is still the account's current session", async () => {
    const result = await bumpTokenVersionFromCookies({ access_token: sign(5, "user", "u1", true) });
    expect(result).toEqual({ bumped: 1, failed: 0 });
    expect(version).toBe(6);
  });

  it("bumps an account that has never logged out, where the column is absent", async () => {
    // Nothing writes tokenVersion except this bump, so this is the normal case:
    // the first logout of any account. The guard used to be a plain null, which
    // matches no such row, so the bump landed on nothing and the access token
    // kept working.
    version = undefined;
    const result = await bumpTokenVersionFromCookies({ access_token: sign(0, "user", "u1") });

    expect(result).toEqual({ bumped: 1, failed: 0 });
    expect(version).toBe(1);
  });

  it("bumps again from a token minted after the first bump", async () => {
    version = undefined;
    await bumpTokenVersionFromCookies({ access_token: sign(0, "user", "u1") });
    const second = await bumpTokenVersionFromCookies({ access_token: sign(1, "user", "u1") });

    expect(second).toEqual({ bumped: 1, failed: 0 });
    expect(version).toBe(2);
  });

  it("is inert when the same token is replayed", async () => {
    const token = sign(5, "user", "u1", true);
    await bumpTokenVersionFromCookies({ access_token: token });
    const replay = await bumpTokenVersionFromCookies({ access_token: token });
    expect(replay).toEqual({ bumped: 0, failed: 0 });
    expect(version).toBe(6);
    // Still inert the third time: the token never becomes current again.
    await bumpTokenVersionFromCookies({ access_token: token });
    expect(version).toBe(6);
  });

  it("is inert for a token from a session that already ended", async () => {
    const old = sign(2, "user", "u1", true);
    expect(await bumpTokenVersionFromCookies({ access_token: old })).toEqual({
      bumped: 0,
      failed: 0,
    });
    expect(version).toBe(5);
  });

  it("says so when the bump could not be written", async () => {
    mockUsers.updateMany.mockRejectedValueOnce(new Error("database down"));
    const result = await bumpTokenVersionFromCookies({ access_token: sign(5) });
    // The cookies still get cleared and the refresh token is already revoked,
    // but the caller must not report a session that ended when it did not.
    expect(result).toEqual({ bumped: 0, failed: 1 });
  });

  it("does not write an older version over one that moved after the read", async () => {
    // A password change bumps to 7 between this logout's read (5) and its write.
    mockUsers.findUnique.mockImplementationOnce(async () => {
      version = 7;
      return { tokenVersion: 5 };
    });

    const result = await bumpTokenVersionFromCookies({ access_token: sign(5, "user", "u1", true) });

    expect(mockUsers.updateMany).toHaveBeenCalledWith({
      where: { id: "u1", tokenVersion: 5 },
      data: { tokenVersion: 6 },
    });
    // The guarded write matched nothing, so the newer generation stands.
    expect(version).toBe(7);
    // The session this logout was asked to end is already dead.
    expect(result).toEqual({ bumped: 1, failed: 0 });
  });

  it("bumps the seller row for a seller token", async () => {
    const result = await bumpTokenVersionFromCookies({
      seller_access_token: sign(5, "seller", "s1", true),
    });
    expect(result).toEqual({ bumped: 1, failed: 0 });
    expect(mockSellers.updateMany).toHaveBeenCalled();
    expect(mockUsers.updateMany).not.toHaveBeenCalled();
  });

  it("ignores a token we did not sign", async () => {
    expect(await bumpTokenVersionFromCookies({ access_token: "not-a-jwt" })).toEqual({
      bumped: 0,
      failed: 0,
    });
  });
});

describe("the logout routes", () => {
  // Read rather than imported: the router pulls in every controller, and with
  // them a Stripe and an ImageKit client built at import time.
  const source = fs.readFileSync(
    path.join(__dirname, "../../apps/auth-service/src/routes/auth.routes.ts"),
    "utf8",
  );

  it("put the limiter in front of the controller", () => {
    // Row 297 added the CSRF check between the two: the limiter still runs first,
    // so a flood is counted before any token work happens.
    expect(source).toMatch(/router\.post\("\/logout-user",\s*logoutLimiter,\s*anyCsrf,\s*logoutUser\)/);
    expect(source).toMatch(/router\.post\("\/logout-seller",\s*logoutLimiter,\s*anyCsrf,\s*logoutSeller\)/);
  });

  it("export a limiter the router can use", () => {
    expect(typeof logoutLimiter).toBe("function");
  });

  it("keys the logout limiter per IP and route, like its neighbours", () => {
    // One bucket for every logout route meant 20 logouts for a whole NAT address,
    // so the first person to spend them locked out everyone else behind it.
    const limiterSource = fs.readFileSync(
      path.join(__dirname, "../../apps/auth-service/src/middleware/loginRateLimiter.ts"),
      "utf8",
    );
    const start = limiterSource.indexOf("export const logoutLimiter");
    const block = limiterSource.slice(start, limiterSource.indexOf("});", start));
    expect(block).toContain("keyGenerator: perIpAndRoute");
  });
});
