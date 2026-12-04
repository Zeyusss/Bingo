// The same phone number must not register a second seller account. Rows created
// before the Egyptian numbers were canonicalised kept the local 0-prefixed form,
// so the duplicate check has to look for every stored form, not only today's.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });

const db = {
  sellers: { findUnique: jest.fn(), findFirst: jest.fn(), create: jest.fn() },
  users: { findUnique: jest.fn(), findFirst: jest.fn() },
  notifications: { create: jest.fn() },
};
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: db }));
jest.mock("../../apps/auth-service/src/controllers/auth/shared", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  stripe: {},
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("../../apps/auth-service/src/utils/auth.helper", () => {
  const actual = jest.requireActual("../../apps/auth-service/src/utils/auth.helper");
  return {
    ...actual,
    validateRegistrationData: jest.fn(),
    checkOtpRestrictions: jest.fn(),
    trackOtpRequests: jest.fn(),
    sendOtp: jest.fn(),
    verifyUserRegistrationOtp: jest.fn(),
  };
});

import { sendOtp } from "../../apps/auth-service/src/utils/auth.helper";
import { registerSeller } from "../../apps/auth-service/src/controllers/auth/seller";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const signUp = async (phone_number: string) => {
  const res = makeRes();
  await registerSeller(
    {
      body: { email: "seller@example.com", name: "Seller", phone_number, country: "Egypt" },
      ip: "1.2.3.4",
    } as any,
    res,
    jest.fn(),
  );
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.sellers.findUnique.mockResolvedValue(null);
});

it("treats a legacy 0-prefixed seller row as the same number", async () => {
  // What a build before the normalisation stored for +201012345678.
  const stored = "01012345678";
  db.sellers.findFirst.mockImplementation(async ({ where }: any) =>
    where.phone_number.in.includes(stored) ? { id: "seller-legacy" } : null,
  );

  const res = await signUp("+201012345678");

  // No OTP goes out for a number that is already taken, and the answer is the
  // same one a real registration gets.
  expect(sendOtp).not.toHaveBeenCalled();
  expect(res.json.mock.calls[0][0].message).toBe(
    "OTP sent to your email. Please check your inbox.",
  );
});

it("still registers a number nobody has", async () => {
  db.sellers.findFirst.mockResolvedValue(null);

  await signUp("+201012345678");

  expect(sendOtp).toHaveBeenCalled();
});
