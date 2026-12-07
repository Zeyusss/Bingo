// Address input: label must be a real enum value, text fields plain strings of sane length.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
import { checkAddressInput } from "../../apps/auth-service/src/controllers/auth/addresses";

const ok = { label: "Home", name: "A", phone: "+201000000000", street: "S", city: "C", state: "X", zip: "1", country: "EG" };

it("accepts a normal address", () => expect(checkAddressInput(ok, true)).toBeNull());
it("refuses an unknown label", () => expect(checkAddressInput({ ...ok, label: "Castle" }, true)).toMatch(/label/));
it("refuses objects and long text", () => {
  expect(checkAddressInput({ ...ok, street: { $ne: 1 } }, true)).toMatch(/street/);
  expect(checkAddressInput({ ...ok, city: "x".repeat(201) }, true)).toMatch(/city/);
});
it("on edit, an omitted label is fine", () => {
  const { label, ...rest } = ok;
  expect(checkAddressInput(rest, false)).toBeNull();
});

it("refuses an empty text field, which used to blank a saved value", () => {
  expect(checkAddressInput({ ...ok, street: "" }, true)).toMatch(/street/);
  expect(checkAddressInput({ ...ok, name: "   " }, false)).toMatch(/name/);
});

describe("address phone format", () => {
  const base = { label: "Home", name: "A", street: "s", city: "c", state: "st", zip: "1", country: "EG" };
  it("refuses a phone that is not a plausible number", () => {
    for (const phone of ["12", "abc", "0123456789", "+1"]) {
      expect(checkAddressInput({ ...base, phone }, true)).toBe("Invalid phone number format");
    }
  });
  it("accepts a normal number, on add and on edit", () => {
    expect(checkAddressInput({ ...base, phone: "+201000000000" }, true)).toBeNull();
    expect(checkAddressInput({ phone: "201068914750" }, false)).toBeNull();
    expect(checkAddressInput({ phone: "12" }, false)).toBe("Invalid phone number format");
  });
});
