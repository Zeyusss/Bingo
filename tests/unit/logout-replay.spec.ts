// Logout has no auth in front of it: it works from whatever cookies the browser
// still carries, and it bumps the account's token version to end the session.
// That makes the token it accepts a credential for ending sessions, so a token
// that is already dead - expired, or from before the last logout - must not be
// able to end anything.
import jwt from "jsonwebtoken";
const mockUsers = { findUnique: jest.fn(), update: jest.fn() };
const mockSellers = { findUnique: jest.fn(), update: jest.fn() };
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

let version = 5;

beforeEach(() => {
  version = 5;
  jest.clearAllMocks();
  mockUsers.findUnique.mockImplementation(async () => ({ tokenVersion: version }));
  mockSellers.findUnique.mockImplementation(async () => ({ tokenVersion: version }));
  mockUsers.update.mockImplementation(async ({ data }: { data: { tokenVersion: number } }) => {
    version = data.tokenVersion;
    return {};
  });
  mockSellers.update.mockImplementation(async ({ data }: { data: { tokenVersion: number } }) => {
    version = data.tokenVersion;
    return {};
  });
});

describe("ending a session from cookies", () => {
  it("bumps for an expired token that is still the account's current session", async () => {
    const result = await bumpTokenVersionFromCookies({ access_token: sign(5, "user", "u1", true) });
    expect(result).toEqual({ bumped: 1, failed: 0 });
    expect(version).toBe(6);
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
    mockUsers.update.mockRejectedValueOnce(new Error("database down"));
    const result = await bumpTokenVersionFromCookies({ access_token: sign(5) });
    // The cookies still get cleared and the refresh token is already revoked,
    // but the caller must not report a session that ended when it did not.
    expect(result).toEqual({ bumped: 0, failed: 1 });
  });

  it("bumps the seller row for a seller token", async () => {
    const result = await bumpTokenVersionFromCookies({
      seller_access_token: sign(5, "seller", "s1", true),
    });
    expect(result).toEqual({ bumped: 1, failed: 0 });
    expect(mockSellers.update).toHaveBeenCalled();
    expect(mockUsers.update).not.toHaveBeenCalled();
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
    expect(source).toMatch(/router\.post\("\/logout-user",\s*logoutLimiter,\s*logoutUser\)/);
    expect(source).toMatch(/router\.post\("\/logout-seller",\s*logoutLimiter,\s*logoutSeller\)/);
  });

  it("export a limiter the router can use", () => {
    expect(typeof logoutLimiter).toBe("function");
  });
});
