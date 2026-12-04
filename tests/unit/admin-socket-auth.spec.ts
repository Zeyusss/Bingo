import * as jwt from "jsonwebtoken";
import { isAdminSocketRequest } from "../../apps/logger-service/src/admin-socket-auth";

describe("isAdminSocketRequest", () => {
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

  // Real admin access tokens are issued with a 15 minute expiry, so the helper
  // does the same: a token without one is refused (see logger-socket-revalidation).
  const cookieFor = (payload: object, secret = "test-secret") =>
    `admin_access_token=${jwt.sign(
      { exp: Math.floor(Date.now() / 1000) + 900, ...payload },
      secret,
    )}`;

  it("accepts a valid admin cookie", async () => {
    const cookie = cookieFor({ id: "a1", role: "admin" });
    expect(await isAdminSocketRequest({ cookie }, find)).toBe(true);
  });

  it("rejects when there is no cookie", async () => {
    expect(await isAdminSocketRequest({}, find)).toBe(false);
  });

  it("rejects a token signed with another secret", async () => {
    const cookie = cookieFor({ id: "a1", role: "admin" }, "other");
    expect(await isAdminSocketRequest({ cookie }, find)).toBe(false);
  });

  it("rejects a seller or user token", async () => {
    const cookie = cookieFor({ id: "u1", role: "user" });
    expect(await isAdminSocketRequest({ cookie }, find)).toBe(false);
  });

  it("rejects a blocked admin", async () => {
    find.mockResolvedValue({ ...adminUser, isBlocked: true });
    const cookie = cookieFor({ id: "a1", role: "admin" });
    expect(await isAdminSocketRequest({ cookie }, find)).toBe(false);
  });

  it("rejects a user whose database role is not admin", async () => {
    find.mockResolvedValue({ ...adminUser, role: "user" });
    const cookie = cookieFor({ id: "a1", role: "admin" });
    expect(await isAdminSocketRequest({ cookie }, find)).toBe(false);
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
