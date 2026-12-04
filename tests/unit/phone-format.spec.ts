// A phone number has to be a real length. The old pattern accepted one digit,
// so "12" was saved as a phone and COD / WhatsApp had nothing to call.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/libs/imagekit", () => ({ imagekit: {} }));
import { phoneRegex } from "../../apps/auth-service/src/utils/auth.helper";

it.each(["201012345678", "+201012345678", "1234567", "123456789012345"])("accepts %s", (v) => {
  expect(phoneRegex.test(v)).toBe(true);
});

it.each(["1", "12", "123456", "0123456789", "+0123456789", "1234567890123456", "12 345 678", "abc", "", "++201012345678"])(
  "refuses %p",
  (v) => {
    expect(phoneRegex.test(v)).toBe(false);
  },
);
