// The log stream authenticates at upgrade and must keep checking: an expired
// token or a revoked admin has to close a socket that is already open.
import * as jwt from "jsonwebtoken";
import {
  adminSocketIdentity,
  isAdminSocketRequest,
} from "../../apps/logger-service/src/admin-socket-auth";
import {
  adminSocketCloseCode,
  LOG_SOCKET_CLOSE_EXPIRED,
  LOG_SOCKET_CLOSE_REVOKED,
} from "../../apps/logger-service/src/socket-revalidation";

describe("adminSocketIdentity", () => {
  const old = process.env.ACCESS_TOKEN_SECRET;
  const adminUser = { role: "admin", isBlocked: false, isDeleted: false };
  const find = jest.fn();

  beforeEach(() => {
    process.env.ACCESS_TOKEN_SECRET = "test-secret";
    find.mockReset().mockResolvedValue(adminUser);
  });
  afterAll(() => {
    process.env.ACCESS_TOKEN_SECRET = old;
  });

  // An empty origin list is refused outright now, so every call names one.
  const origins = ["https://admin.example"];
  const cookieFor = (payload: object, secret = "test-secret") =>
    `admin_access_token=${jwt.sign(payload, secret)}`;

  it("returns the admin and the moment their token dies", async () => {
    const exp = Math.floor(Date.now() / 1000) + 600;
    const identity = await adminSocketIdentity(
      { cookie: cookieFor({ id: "a1", role: "admin", exp }) },
      find,
      origins,
    );

    expect(identity).toEqual({
      userId: "a1",
      tokenExpiresAtMs: exp * 1000,
      tokenVersion: 0,
    });
  });

  it("refuses a token with no expiry, which could never be revalidated", async () => {
    const identity = await adminSocketIdentity(
      { cookie: cookieFor({ id: "a1", role: "admin" }) },
      find,
      origins,
    );

    expect(identity).toBeNull();
    expect(
      await isAdminSocketRequest({ cookie: cookieFor({ id: "a1", role: "admin" }) }, find, origins),
    ).toBe(false);
  });

  it("refuses a blocked admin", async () => {
    find.mockResolvedValue({ ...adminUser, isBlocked: true });
    // Without an origin list this returned null because the list was empty,
    // not because the admin was blocked: it would have passed with the blocked
    // check deleted.
    expect(
      await adminSocketIdentity({ cookie: cookieFor({ id: "a1", role: "admin" }) }, find, origins),
    ).toBeNull();
  });
});

describe("adminSocketCloseCode", () => {
  const now = 1_700_000_000_000;
  const live = { tokenExpiresAtMs: now + 60_000, tokenVersion: 0, user: { role: "admin" } };

  it("keeps a live admin with a live token open", () => {
    expect(adminSocketCloseCode(live, now)).toBeNull();
  });

  it("closes the socket when the token has expired", () => {
    expect(
      adminSocketCloseCode({ ...live, tokenExpiresAtMs: now - 1 }, now),
    ).toBe(LOG_SOCKET_CLOSE_EXPIRED);
  });

  it("closes the socket when the account's session ended after it connected", () => {
    // Logout or a password change bumps the account's token version; the socket
    // opened with the older one is over even though its token has not expired.
    expect(
      adminSocketCloseCode(
        { ...live, tokenVersion: 4, user: { role: "admin", tokenVersion: 5 } },
        now,
      ),
    ).toBe(LOG_SOCKET_CLOSE_REVOKED);
    expect(
      adminSocketCloseCode(
        { ...live, tokenVersion: 5, user: { role: "admin", tokenVersion: 5 } },
        now,
      ),
    ).toBeNull();
  });

  it("treats a row with no version as generation 0, the way the token is read", () => {
    expect(
      adminSocketCloseCode(
        { ...live, tokenVersion: 0, user: { role: "admin", tokenVersion: null } },
        now,
      ),
    ).toBeNull();
  });

  it("closes the socket when the admin was blocked after connecting", () => {
    expect(
      adminSocketCloseCode({ ...live, user: { role: "admin", isBlocked: true } }, now),
    ).toBe(LOG_SOCKET_CLOSE_REVOKED);
  });

  it("closes the socket when the admin was deleted or lost the role", () => {
    expect(
      adminSocketCloseCode({ ...live, user: { role: "admin", isDeleted: true } }, now),
    ).toBe(LOG_SOCKET_CLOSE_REVOKED);
    expect(adminSocketCloseCode({ ...live, user: { role: "user" } }, now)).toBe(
      LOG_SOCKET_CLOSE_REVOKED,
    );
    expect(adminSocketCloseCode({ ...live, user: null }, now)).toBe(
      LOG_SOCKET_CLOSE_REVOKED,
    );
  });
});
