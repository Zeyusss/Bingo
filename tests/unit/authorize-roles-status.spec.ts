// Row 129: a role denial answered 401, which is the status the admin client reads
// as "your session is dead". A valid operator on a route their role cannot use
// got a token refresh, a retry, and - when the refresh failed - a logout, while
// the server logged a permissions mistake as an authentication failure.
//
// Every one of these guards is mounted after isAuthenticated (checked across all
// 96 role-guard registrations in apps/*/src/routes), so 401 for a missing session
// is already answered before a role guard runs. What is left for these guards is
// 403.
import { readFileSync } from "fs";
import { join } from "path";
import {
  hasUserAccount,
  isAdmin,
  isSeller,
  isUser,
  isVerifiedSeller,
} from "../../packages/middleware/authorizeRoles";

const run = (guard: any, req: any) => {
  const res: any = {};
  const next = jest.fn();
  guard(req, res, next);
  return { next, err: next.mock.calls[0]?.[0] };
};

describe("a known caller with the wrong role", () => {
  it("isSeller answers 403, not 401", () => {
    const { next, err } = run(isSeller, { role: "user", user: { id: "u1" } });
    expect(next).toHaveBeenCalledTimes(1);
    expect(err).toBeDefined();
    expect(err.statusCode).toBe(403);
    expect(err.statusCode).not.toBe(401);
  });

  it("isUser answers 403, not 401", () => {
    // A seller session on a buyer route: authenticated, wrong role.
    const { err } = run(isUser, { role: "seller", seller: { id: "s1" } });
    expect(err.statusCode).toBe(403);
    expect(err.statusCode).not.toBe(401);
  });

  it("isAdmin answers 403, not 401", () => {
    const { err } = run(isAdmin, { role: "user", user: { id: "u1" } });
    expect(err.statusCode).toBe(403);
    expect(err.statusCode).not.toBe(401);
  });

  it("isVerifiedSeller answers 403 for the wrong role and for an unverified seller", () => {
    expect(run(isVerifiedSeller, { role: "user", user: { id: "u1" } }).err.statusCode).toBe(403);
    expect(run(isVerifiedSeller, { role: "seller", seller: { isVerified: false } }).err.statusCode).toBe(403);
  });

  it("hasUserAccount answers 403 for a caller with no user record", () => {
    expect(run(hasUserAccount, { role: "seller", seller: { id: "s1" } }).err.statusCode).toBe(403);
  });
});

describe("the role rewrites still happen, and a matching role still passes", () => {
  it("isSeller switches to a seller session held alongside another identity", () => {
    const req: any = { role: "user", user: { id: "u1" }, seller: { id: "s1" } };
    const { next, err } = run(isSeller, req);
    expect(err).toBeUndefined();
    expect(next).toHaveBeenCalledWith();
    expect(req.role).toBe("seller");
  });

  it("isUser passes a user through and refuses an admin, which is the existing rule", () => {
    const userReq: any = { role: "user", user: { id: "u1", role: "user" } };
    expect(run(isUser, userReq).err).toBeUndefined();

    // A buyer route is not an operator route: isUser does not rewrite an admin's
    // role, and the role check then refuses. That refusal is now a 403 too.
    const adminReq: any = { role: "admin", user: { id: "a1", role: "admin" } };
    const { err } = run(isUser, adminReq);
    expect(err.statusCode).toBe(403);
    expect(adminReq.role).toBe("admin");
  });

  it("isAdmin makes the operator the acting user, as before", () => {
    // The session proved a code: the guard refuses an admin session that has not, which is the
    // separate refusal asserted in tests/unit/admin-mfa-guard.spec.ts.
    const req: any = {
      role: "user", user: { id: "u1" }, admin: { id: "a1" },
      authMethods: { a1: ["pwd", "totp"] },
    };
    const { err } = run(isAdmin, req);
    expect(err).toBeUndefined();
    expect(req.role).toBe("admin");
    expect(req.user).toEqual({ id: "a1" });
  });

  it("isVerifiedSeller passes a verified seller", () => {
    expect(run(isVerifiedSeller, { role: "seller", seller: { isVerified: true } }).err).toBeUndefined();
  });

  it("hasUserAccount passes a buyer", () => {
    expect(run(hasUserAccount, { role: "user", user: { id: "u1" } }).err).toBeUndefined();
  });
});

describe("the admin client", () => {
  it("only treats 401 as a session failure, so a 403 cannot log an operator out", () => {
    // The interceptor refreshes the token and, if the refresh fails, calls
    // handleLogout - all inside the `status === 401` branch. A 403 has no branch
    // at all, which is what makes the server-side status the whole fix. This pins
    // that shape: adding a 403 branch that logs out, or routing 403 into the 401
    // path, fails here.
    const source = readFileSync(
      join(__dirname, "../../apps/admin-ui/src/utils/axiosInstance.tsx"),
      "utf8",
    );

    const branches = source.match(/status === \d+/g) ?? [];
    expect(branches).toContain("status === 401");
    expect(branches).not.toContain("status === 403");

    const logoutAt = source.indexOf("handleLogout();");
    const refreshTryAt = source.indexOf("axios.post(");
    const first401At = source.indexOf("status === 401");
    // The logout sits inside the 401 branch, after the refresh attempt.
    expect(first401At).toBeGreaterThan(-1);
    expect(refreshTryAt).toBeGreaterThan(first401At);
    expect(logoutAt).toBeGreaterThan(refreshTryAt);

    // Row 297: the CSRF retry is the one other branch on a refusal, it sits
    // before the 401 branch, and it must never sign an operator out - a missing
    // token says nothing about the session.
    const csrfRetryAt = source.indexOf("isCsrfFailure(error)");
    expect(csrfRetryAt).toBeGreaterThan(-1);
    expect(csrfRetryAt).toBeLessThan(first401At);
    expect(source.slice(csrfRetryAt, first401At)).not.toContain("handleLogout");
  });
});
