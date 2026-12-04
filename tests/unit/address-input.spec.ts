// Address input: label must be a real enum value, text fields plain strings of sane length.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
import { checkAddressInput } from "../../apps/auth-service/src/controllers/auth/addresses";

const ok = { label: "Home", name: "A", phone: "1", street: "S", city: "C", state: "X", zip: "1", country: "EG" };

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
