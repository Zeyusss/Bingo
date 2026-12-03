// Admin edits of name/email: strings only, plain email, sane length; omitted fields are fine.
import { checkNameEmail } from "../../apps/admin-service/src/utils/name-email";

it("accepts good values and omitted fields", () => {
  expect(checkNameEmail({ name: "Sara", email: "sara@example.com" })).toBeNull();
  expect(checkNameEmail({})).toBeNull();
  expect(checkNameEmail({ name: "Only name" })).toBeNull();
});
it("refuses objects, blanks, bad emails and long names", () => {
  expect(checkNameEmail({ name: { a: 1 } })).toMatch(/Name/);
  expect(checkNameEmail({ name: "  " })).toMatch(/Name/);
  expect(checkNameEmail({ name: "x".repeat(101) })).toMatch(/Name/);
  expect(checkNameEmail({ email: "nope" })).toMatch(/Email/);
  expect(checkNameEmail({ email: { $ne: 1 } })).toMatch(/Email/);
});
