import { omitPassword } from "../../apps/auth-service/src/utils/omit-password";

describe("omitPassword", () => {
  it("removes the password hash and keeps the rest", () => {
    const account = { id: "1", email: "a@b.c", password: "$2b$10$hash", avatar: { id: "x" } };
    expect(omitPassword(account)).toEqual({ id: "1", email: "a@b.c", avatar: { id: "x" } });
  });

  it("does not change the original object", () => {
    const account = { id: "1", password: "hash" };
    omitPassword(account);
    expect(account.password).toBe("hash");
  });
});
