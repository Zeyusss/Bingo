import { normalizeRoutePath } from "../../apps/api-gateway/src/normalize-path";

describe("normalizeRoutePath", () => {
  it("maps case and trailing-slash variants onto the canonical path", () => {
    for (const v of ["/login-user", "/LOGIN-USER", "/Login-User", "/login-user/", "/login-user//"]) {
      expect(normalizeRoutePath(v)).toBe("/login-user");
    }
  });
});
