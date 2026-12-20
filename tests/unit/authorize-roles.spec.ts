// The role guards switch to another valid session the browser holds
// (a person logged in as both user and seller must reach seller routes).
import { isSeller, isVerifiedSeller, isUser, isAdmin } from "../../packages/middleware/authorizeRoles";

const res: any = {};
const run = (guard: any, req: any) => {
  const next = jest.fn();
  guard(req, res, next);
  return next;
};

describe("role guards with several sessions in one browser", () => {
  it("isSeller switches to the seller session", () => {
    const req: any = { role: "user", user: { id: "u1" }, seller: { id: "s1", isVerified: true } };
    const next = run(isSeller, req);
    expect(next).toHaveBeenCalledWith();
    expect(req.role).toBe("seller");
  });

  it("isVerifiedSeller switches and checks verification", () => {
    const req: any = { role: "user", user: { id: "u1" }, seller: { id: "s1", isVerified: true } };
    const next = run(isVerifiedSeller, req);
    expect(next).toHaveBeenCalledWith();
    expect(req.role).toBe("seller");
  });

  it("isSeller still refuses without a seller session", () => {
    const req: any = { role: "user", user: { id: "u1" } };
    const next = run(isSeller, req);
    expect(next.mock.calls[0][0]).toBeInstanceOf(Error);
  });

  it("isUser switches to the user session", () => {
    const req: any = { role: "seller", seller: { id: "s1" }, user: { id: "u1", role: "user" } };
    const next = run(isUser, req);
    expect(next).toHaveBeenCalledWith();
    expect(req.role).toBe("user");
  });

  it("isUser does not turn an admin account into a user", () => {
    const req: any = { role: "seller", seller: { id: "s1" }, user: { id: "a1", role: "admin" } };
    const next = run(isUser, req);
    expect(next.mock.calls[0][0]).toBeInstanceOf(Error);
  });

  it("isAdmin switches to the admin session and exposes it as req.user", () => {
    // The session proved a code: isAdmin refuses an admin session that has not, and that
    // refusal is asserted in tests/unit/admin-mfa-guard.spec.ts. What this case is about is the
    // switch, so the session here is an ordinary one.
    const req: any = {
      role: "seller", seller: { id: "s1" }, admin: { id: "a1", role: "admin" },
      authMethods: { a1: ["pwd", "totp"] },
    };
    const next = run(isAdmin, req);
    expect(next).toHaveBeenCalledWith();
    expect(req.role).toBe("admin");
    expect(req.user).toBe(req.admin);
  });
});
