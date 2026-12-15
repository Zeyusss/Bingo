// The same phone number must not register a second seller account. Rows created
// before the Egyptian numbers were canonicalised kept the local 0-prefixed form,
// so the duplicate check has to look for every stored form, not only today's.
//
// Row 1751: a taken number was answered with "OTP sent to your email" and no code
// was sent anywhere, so a seller whose number was already on an account waited for a
// mail that could never arrive - the address they typed was not that account's, and
// the page had no way to say why. The code now goes to the address that owns the
// number. These cases pin both halves: the number still registers no second account,
// and the answer a caller sees is the one a fresh signup gets, byte for byte.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });

const db = {
  sellers: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), create: jest.fn() },
  users: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn() },
  notifications: { create: jest.fn() },
};
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: db }));
jest.mock("../../apps/auth-service/src/controllers/auth/shared", () => ({
  logger: { info: jest.fn(), error: jest.fn(), debug: jest.fn() },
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

import { checkOtpRestrictions, sendOtp, trackOtpRequests } from "../../apps/auth-service/src/utils/auth.helper";
import { registerSeller } from "../../apps/auth-service/src/controllers/auth/seller";

const FRESH_MESSAGE = "OTP sent to your email. Please check your inbox.";
const OWNER = { id: "seller-legacy", email: "owner@example.com", name: "Owner" };

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const signUp = async (phone_number: string) => {
  const res = makeRes();
  const next = jest.fn();
  await registerSeller(
    {
      body: { email: "seller@example.com", name: "Seller", phone_number, country: "Egypt" },
      ip: "1.2.3.4",
    } as any,
    res,
    next,
  );
  return { res, next };
};

// The stored row a build before the normalisation wrote for +201012345678, answered
// only for the form the request actually carries.
const legacyRowOwns = (number = "01012345678") =>
  // Answers the phone probe only. The email lookup is also a findFirst now, and a row with no
  // phone match is simply not the row either query is looking for.
  db.sellers.findFirst.mockImplementation(async ({ where }: any) =>
    where?.phone_number?.in?.includes(number) ? OWNER : null,
  );

beforeEach(() => {
  // reset, not clear: two cases below install their own implementations (a spent budget,
  // a failing send) and a clear would leave those in place for the cases after them.
  jest.resetAllMocks();
  db.sellers.findMany.mockResolvedValue([]);
  db.sellers.findFirst.mockResolvedValue(null);
});

it("treats a legacy 0-prefixed seller row as the same number", async () => {
  legacyRowOwns();

  const { res } = await signUp("+201012345678");

  // One number, one account: no second seller is created for it.
  expect(db.sellers.create).not.toHaveBeenCalled();
  expect(res.json.mock.calls[0][0].message).toBe(FRESH_MESSAGE);
});

it("sends the code to the address that owns a taken number, not to the one that was typed", async () => {
  legacyRowOwns();

  await signUp("+201012345678");

  // The typed address is not the account's, so a code sent there could never be read by
  // anyone who owns the number. This is the half the old case asserted backwards: it
  // required sendOtp not to have been called, which encoded the dead end as the intent.
  expect(sendOtp).toHaveBeenCalledTimes(1);
  expect((sendOtp as jest.Mock).mock.calls[0][0]).toBe("owner@example.com");
  expect((sendOtp as jest.Mock).mock.calls[0][0]).not.toBe("seller@example.com");
});

it("answers a taken number exactly as it answers a free one", async () => {
  legacyRowOwns();
  const { res: taken } = await signUp("+201012345678");
  const takenAnswer = JSON.stringify(taken.json.mock.calls[0][0]);

  db.sellers.findFirst.mockResolvedValue(null);
  const { res: free } = await signUp("+201099999999");

  // Byte for byte, so the endpoint still tells an anonymous caller nothing about which
  // numbers are registered.
  expect(takenAnswer).toBe(JSON.stringify(free.json.mock.calls[0][0]));
  expect(taken.status.mock.calls[0][0]).toBe(free.status.mock.calls[0][0]);
});

it("sends the code to the address on an account that already exists, and creates no second one", async () => {
  db.sellers.findMany.mockResolvedValue([{ id: "seller-1", email: "seller@example.com", name: "Seller" }]);

  const { res } = await signUp("+201012345678");

  // This is the same dead end as the number, and the old case asserted the silence as the
  // intent. The address is the account's own, so sending there discloses nothing: the
  // person gets a code, verifySeller answers "Seller already exists with this email", and
  // they have a way forward instead of an inbox that stays empty.
  expect(db.sellers.create).not.toHaveBeenCalled();
  expect(sendOtp).toHaveBeenCalledTimes(1);
  expect((sendOtp as jest.Mock).mock.calls[0][0]).toBe("seller@example.com");
  expect(res.json.mock.calls[0][0].message).toBe(FRESH_MESSAGE);
  // The budget above already ran on this address, so the owner's is not counted twice.
  expect(trackOtpRequests).toHaveBeenCalledTimes(1);
});

it("sends nothing when the caller's allowance for the owner's address is spent", async () => {
  legacyRowOwns();
  (checkOtpRestrictions as jest.Mock).mockImplementation(async (address: string) => {
    if (address === OWNER.email) throw new Error("too many OTP requests");
  });

  const { res } = await signUp("+201012345678");

  // These keys carry the client address, so this is the caller's bucket for the owner's
  // address, not a budget the owner holds: it stops one caller filling an inbox, and it
  // does not stop a caller who moves between addresses. The answer does not change either
  // way, because letting that error out would say the number is registered.
  expect(sendOtp).not.toHaveBeenCalled();
  expect(res.json.mock.calls[0][0].message).toBe(FRESH_MESSAGE);
});

it("lets a failed send on a taken number reach the error handler, as a fresh signup does", async () => {
  legacyRowOwns();
  (sendOtp as jest.Mock).mockRejectedValueOnce(new Error("mail provider is down"));

  const { next } = await signUp("+201012345678");

  // Only the budget is swallowed. A send that fails is the same fault on every path, so it
  // reaches next() here exactly as it does for a free number - otherwise the two paths
  // would answer differently whenever the provider is down.
  expect(next).toHaveBeenCalled();
});

it("still registers a number nobody has", async () => {
  const { res } = await signUp("+201012345678");

  expect(sendOtp).toHaveBeenCalledTimes(1);
  expect((sendOtp as jest.Mock).mock.calls[0][0]).toBe("seller@example.com");
  expect(res.json.mock.calls[0][0].message).toBe(FRESH_MESSAGE);
});
