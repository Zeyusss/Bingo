import * as jwt from "jsonwebtoken";
import {
  adminSocketIdentity,
  isAdminSocketRequest,
} from "../../apps/logger-service/src/admin-socket-auth";

describe("isAdminSocketRequest", () => {
  const old = process.env.ACCESS_TOKEN_SECRET;
  const adminUser = { role: "admin", isBlocked: false, isDeleted: false };
  const find = jest.fn();
  // An empty origin list is refused outright now, so a valid socket needs one.
  const origins = ["https://admin.example"];

  beforeEach(() => {
    process.env.ACCESS_TOKEN_SECRET = "test-secret";
    find.mockReset().mockResolvedValue(adminUser);
  });
  afterAll(() => {
    process.env.ACCESS_TOKEN_SECRET = old;
  });

  // Real admin access tokens are issued with a 15 minute expiry, so the helper
  // does the same: a token without one is refused (see logger-socket-revalidation).
  const cookieFor = (payload: object, secret = "test-secret") =>
    `admin_access_token=${jwt.sign(
      { exp: Math.floor(Date.now() / 1000) + 900, ...payload },
      secret,
    )}`;

  it("accepts a valid admin cookie", async () => {
    const cookie = cookieFor({ id: "a1", role: "admin" });
    expect(await isAdminSocketRequest({ cookie }, find, origins)).toBe(true);
  });

  it("rejects when there is no cookie", async () => {
    expect(await isAdminSocketRequest({}, find, origins)).toBe(false);
  });

  it("rejects a token signed with another secret", async () => {
    const cookie = cookieFor({ id: "a1", role: "admin" }, "other");
    expect(await isAdminSocketRequest({ cookie }, find, origins)).toBe(false);
  });

  it("rejects a seller or user token", async () => {
    const cookie = cookieFor({ id: "u1", role: "user" });
    expect(await isAdminSocketRequest({ cookie }, find, origins)).toBe(false);
  });

  it("rejects a blocked admin", async () => {
    find.mockResolvedValue({ ...adminUser, isBlocked: true });
    const cookie = cookieFor({ id: "a1", role: "admin" });
    expect(await isAdminSocketRequest({ cookie }, find, origins)).toBe(false);
  });

  it("rejects a user whose database role is not admin", async () => {
    find.mockResolvedValue({ ...adminUser, role: "user" });
    const cookie = cookieFor({ id: "a1", role: "admin" });
    expect(await isAdminSocketRequest({ cookie }, find, origins)).toBe(false);
  });

  it("accepts an admin whose token carries the account's current session version", async () => {
    find.mockResolvedValue({ ...adminUser, tokenVersion: 4 });
    const cookie = cookieFor({ id: "a1", role: "admin", tv: 4 });
    expect(await isAdminSocketRequest({ cookie }, find, origins)).toBe(true);
  });

  it("refuses a token issued before the account's last logout or password change", async () => {
    // The account's version moved on (logout, password change); the cookie is
    // still signature-valid and unexpired, and it must not open the log stream.
    find.mockResolvedValue({ ...adminUser, tokenVersion: 5 });
    const cookie = cookieFor({ id: "a1", role: "admin", tv: 4 });
    expect(await isAdminSocketRequest({ cookie }, find, origins)).toBe(false);
    expect(await adminSocketIdentity({ cookie }, find, origins)).toBeNull();
  });

  it("accepts an account that was never bumped, with or without a version claim", async () => {
    find.mockResolvedValue({ ...adminUser, tokenVersion: null });
    expect(await isAdminSocketRequest({ cookie: cookieFor({ id: "a1", role: "admin" }) }, find, origins)).toBe(true);
    expect(
      await isAdminSocketRequest({ cookie: cookieFor({ id: "a1", role: "admin", tv: 0 }) }, find, origins),
    ).toBe(true);
  });

  it("refuses every socket when the origin list is empty", async () => {
    // An empty list used to skip the Origin check entirely, which let any site
    // open an authenticated admin socket with the admin's cookie.
    const cookie = cookieFor({ id: "a1", role: "admin" });
    expect(await isAdminSocketRequest({ cookie }, find, [])).toBe(false);
    expect(await isAdminSocketRequest({ cookie, origin: "https://admin.example" }, find, [])).toBe(false);
    expect(await adminSocketIdentity({ cookie }, find, [])).toBeNull();
  });

  it("allows a client that sends no Origin when a list is configured", async () => {
    const cookie = cookieFor({ id: "a1", role: "admin" });
    expect(await isAdminSocketRequest({ cookie }, find, origins)).toBe(true);
  });

  it("checks the origin when a list is given", async () => {
    const cookie = cookieFor({ id: "a1", role: "admin" });
    const headers = { cookie, origin: "https://evil.example" };
    expect(await isAdminSocketRequest(headers, find, ["https://admin.example"])).toBe(false);
    expect(
      await isAdminSocketRequest({ cookie, origin: "https://admin.example" }, find, ["https://admin.example"]),
    ).toBe(true);
  });
});
