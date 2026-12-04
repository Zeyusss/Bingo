import fs from "fs";
import path from "path";

// Rehash-on-login has two conditions a later edit can quietly drop, and both
// only show up under a race or on a restricted account:
// - the write must be conditional on the stored hash, or a login racing a
//   password change puts the old password back;
// - it must run after the account has been found usable, or a blocked account
//   gets a write on its way to a 403.
const controllers = [
  "apps/auth-service/src/controllers/auth/user-auth.ts",
  "apps/auth-service/src/controllers/auth/seller.ts",
  "apps/auth-service/src/controllers/auth/admin.ts",
];

for (const file of controllers) {
  describe(path.basename(file), () => {
    const src = fs.readFileSync(path.join(__dirname, "../..", file), "utf8");
    const rehash = src.indexOf("rehashPasswordOnLogin(");

    it("has a rehash call", () => {
      expect(rehash).toBeGreaterThan(-1);
    });

    it("guards the rehash write on the hash it checked", () => {
      const call = src.slice(rehash, src.indexOf(");", rehash));
      expect(call).toContain("updateMany(");
      expect(call).toMatch(/where: \{ id: \w+\.id, password: storedHash \}/);
    });

    it("rehashes only after the restricted-account response", () => {
      const restricted = src.lastIndexOf("restricted: true", rehash);
      expect(restricted).toBeGreaterThan(-1);
      expect(rehash).toBeGreaterThan(restricted);
    });
  });
}
