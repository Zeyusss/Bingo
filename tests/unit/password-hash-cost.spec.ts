// bcrypt.compare spends the cost of the hash it is given, so the dummy a login
// compares against when there is no account has to be written at the same cost
// as every stored password. Otherwise the miss is about 4x faster or slower than
// the real thing and the difference is an account list, measured with a clock.
import fs from "fs";
import path from "path";
import bcrypt from "bcryptjs";
import { DUMMY_PASSWORD_HASH } from "../../apps/auth-service/src/utils/dummy-password-hash";
import {
  PASSWORD_HASH_COST,
  hashPassword,
  passwordHashCost,
  rehashPasswordOnLogin,
} from "../../apps/auth-service/src/utils/password-hash";

describe("one cost for every password hash", () => {
  it("hashes at the shared cost", async () => {
    expect(passwordHashCost(await hashPassword("Whatever1!"))).toBe(
      PASSWORD_HASH_COST,
    );
  });

  it("uses the same cost for the dummy a miss compares against", () => {
    expect(passwordHashCost(DUMMY_PASSWORD_HASH)).toBe(PASSWORD_HASH_COST);
  });

  it("leaves no hashing call in the controllers with a cost of its own", () => {
    const dir = path.join(__dirname, "../../apps/auth-service/src/controllers/auth");
    for (const file of ["user-auth.ts", "seller.ts", "password.ts", "admin.ts"]) {
      const source = fs.readFileSync(path.join(dir, file), "utf8");
      expect(source).not.toMatch(/bcrypt\.hash\(/);
    }
  });
});

describe("rehashing on login", () => {
  it("rewrites a hash written at another cost, at the shared one", async () => {
    const old = await bcrypt.hash("Correct1!", 12);
    const save = jest.fn().mockResolvedValue({});

    expect(await rehashPasswordOnLogin(old, "Correct1!", save)).toBe(true);

    const written = save.mock.calls[0][0] as string;
    expect(passwordHashCost(written)).toBe(PASSWORD_HASH_COST);
    // The same password still verifies against what was written.
    expect(await bcrypt.compare("Correct1!", written)).toBe(true);
  });

  it("does nothing when the cost already matches", async () => {
    const save = jest.fn();
    expect(
      await rehashPasswordOnLogin(await hashPassword("Correct1!"), "Correct1!", save),
    ).toBe(false);
    expect(save).not.toHaveBeenCalled();
  });

  it("does not fail the login when the write fails", async () => {
    const old = await bcrypt.hash("Correct1!", 12);
    const save = jest.fn().mockRejectedValue(new Error("database down"));
    expect(await rehashPasswordOnLogin(old, "Correct1!", save)).toBe(false);
  });
});
