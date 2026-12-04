// A phone number has to be a real length. The old pattern accepted one digit,
// so "12" was saved as a phone and COD / WhatsApp had nothing to call.
// Egyptian local forms are accepted and stored as +20...
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/libs/imagekit", () => ({ imagekit: {} }));
import { normalizePhone, phoneRegex, phoneVariants } from "../../apps/auth-service/src/utils/auth.helper";
import { checkAddressInput } from "../../apps/auth-service/src/controllers/auth/addresses";

it.each(["+441234567890", "+14155552671", "1234567", "123456789012345"])("accepts %s", (v) => {
  expect(phoneRegex.test(v)).toBe(true);
  expect(normalizePhone(v)).toBe(v);
});

it.each([
  ["01012345678", "+201012345678"],
  ["1012345678", "+201012345678"],
  ["+201012345678", "+201012345678"],
  ["01512345678", "+201512345678"],
  ["+2001012345678", "+201012345678"],
  ["2001012345678", "+201012345678"],
  ["201212345678", "+201212345678"],
  ["201012345678", "+201012345678"],
])("normalises %s to %s", (input, out) => {
  expect(normalizePhone(input)).toBe(out);
});

it.each(["1", "12", "123456", "0123456789", "+0123456789", "1234567890123456", "12 345 678", "abc", "", "++201012345678", "01312345678", "junk", 12345678, null])(
  "refuses %p",
  (v) => {
    expect(normalizePhone(v)).toBeNull();
  },
);

it("the address check accepts the local Egyptian form and refuses junk", () => {
  const base = { label: "Home", name: "A", street: "s", city: "c", state: "x", zip: "1", country: "EG" };
  expect(checkAddressInput({ ...base, phone: "01012345678" }, true)).toBeNull();
  expect(checkAddressInput({ ...base, phone: "junk" }, true)).toBe("Invalid phone number format");
});

it("seller registration accepts the local form and refuses junk", () => {
  const { validateRegistrationData } = require("../../apps/auth-service/src/utils/auth.helper");
  const base = { email: "s@x.com", password: "Passw0rdOk", name: "S", country: "EG" };
  expect(() => validateRegistrationData({ ...base, phone_number: "01012345678" }, "seller")).not.toThrow();
  expect(() => validateRegistrationData({ ...base, phone_number: "12" }, "seller")).toThrow(/phone/i);
});

it("lists every stored form of an Egyptian number for the duplicate check", () => {
  // The forms a seller row can already carry: what was typed, today's canonical
  // form, its digits, and the local 0-prefixed form older builds stored.
  const forms = phoneVariants("+201012345678");
  expect(forms).toEqual(
    expect.arrayContaining([
      "+201012345678",
      "201012345678",
      "01012345678",
      "1012345678",
    ]),
  );
});

it("keeps the typed form for a number that is not an Egyptian mobile", () => {
  expect(phoneVariants("+441234567890")).toEqual(
    expect.arrayContaining(["+441234567890", "441234567890"]),
  );
  expect(phoneVariants("junk")).toEqual(["junk"]);
});
