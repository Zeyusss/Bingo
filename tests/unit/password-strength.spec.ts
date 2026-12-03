// One password rule for sign up, reset and change.
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
import { validatePasswordStrength, validateRegistrationData } from "../../apps/auth-service/src/utils/auth.helper";

it("accepts a password with upper, lower and a number", () => {
  expect(() => validatePasswordStrength("Abcdefg1")).not.toThrow();
});
it("refuses short, long, weak and non-text passwords", () => {
  for (const p of ["Ab1", "abcdefgh1", "ABCDEFGH1", "Abcdefgh", "A1a" + "x".repeat(130), { a: 1 }, ["Abcdefg1"]]) {
    expect(() => validatePasswordStrength(p as any)).toThrow();
  }
});
it("registration data uses the same rule", () => {
  const ok = { name: "A", email: "a@b.co", password: "Abcdefg1", phone: "201012345678" };
  expect(() => validateRegistrationData(ok, "user")).not.toThrow();
  expect(() => validateRegistrationData({ ...ok, password: "weakpass" }, "user")).toThrow();
});
