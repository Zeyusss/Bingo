// The two registration flows are two purposes, and this drives the routes to prove the
// wiring rather than the helper: the helper can be right about purposes and the
// controllers can still hand it the same string, which is what they did - the bare
// "register" for both - so a seller's code sat in the key a user registration reads.
//
// The states live in auth.helper.ts; what this case holds is that the two flows are two
// slots at all. One flow's live code must not refuse the other's send, and one flow's code
// must not open the other's registration.
const store = new Map<string, string>();
const expiresAt = new Map<string, number>();
let nowMs = Date.now();
const now = () => nowMs;

const isLive = (k: string) => {
  const at = expiresAt.get(k);
  if (at !== undefined && at <= now()) {
    store.delete(k);
    expiresAt.delete(k);
    return false;
  }
  return store.has(k);
};

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    get: jest.fn(async (k: string) => (isLive(k) ? store.get(k) ?? null : null)),
    set: jest.fn(async (k: string, v: unknown, ...args: unknown[]) => {
      const options = args.map((a) => String(a).toUpperCase());
      if (options.includes("NX") && isLive(k)) return null;
      store.set(k, String(v));
      const ex = options.indexOf("EX");
      if (ex >= 0) expiresAt.set(k, now() + Number(args[ex + 1]) * 1000);
      else expiresAt.delete(k);
      return "OK";
    }),
    incr: jest.fn(async (k: string) => {
      const next = Number((isLive(k) ? store.get(k) : undefined) ?? 0) + 1;
      store.set(k, String(next));
      return next;
    }),
    expire: jest.fn(async (k: string, seconds: number) => {
      if (store.has(k)) expiresAt.set(k, now() + Number(seconds) * 1000);
      return 1;
    }),
    ttl: jest.fn(async (k: string) => {
      const at = expiresAt.get(k);
      if (at === undefined) return store.has(k) ? -1 : -2;
      return Math.max(0, Math.ceil((at - now()) / 1000));
    }),
    sadd: jest.fn(async () => 1),
    scard: jest.fn(async () => 1),
    del: jest.fn(async (...keys: string[]) => {
      let n = 0;
      for (const k of keys) {
        if (store.delete(k)) {
          expiresAt.delete(k);
          n++;
        }
      }
      return n;
    }),
  },
}));

const db = {
  users: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), create: jest.fn() },
  sellers: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), create: jest.fn() },
};
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: db }));

jest.mock("@packages/mail", () => ({ sendEmail: jest.fn().mockResolvedValue(true) }));

const mockRequestLog = {
  info: jest.fn(),
  warning: jest.fn(),
  success: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  dbQuery: jest.fn(),
  externalApiCall: jest.fn(),
};
jest.mock("../../apps/auth-service/src/controllers/auth/shared", () => ({
  __esModule: true,
  logger: { forRequest: () => mockRequestLog, info: jest.fn(), error: jest.fn() },
  stripe: {},
}));

import { sendEmail } from "@packages/mail";
import { userRegistration } from "../../apps/auth-service/src/controllers/auth/user-auth";
import { registerSeller } from "../../apps/auth-service/src/controllers/auth/seller";
import { OTP_PURPOSE, verifyUserRegistrationOtp } from "../../apps/auth-service/src/utils/auth.helper";

const email = "both@example.com";

const reply = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const signUpAsSeller = async (ip: string) => {
  const res = reply();
  const next = jest.fn();
  await registerSeller(
    {
      body: {
        email,
        name: "A",
        password: "Passw0rd1",
        phone_number: "+201012345678",
        country: "EG",
      },
      ip,
      headers: {},
    } as any,
    res,
    next,
  );
  return { res, next };
};

const signUpAsUser = async (ip: string) => {
  const res = reply();
  const next = jest.fn();
  await userRegistration(
    {
      body: { email, name: "A", phone: "+201012345678", password: "Passw0rd1" },
      ip,
      headers: {},
    } as any,
    res,
    next,
  );
  return { res, next };
};

beforeEach(() => {
  store.clear();
  expiresAt.clear();
  nowMs = Date.now();
  jest.clearAllMocks();
  db.users.findMany.mockResolvedValue([]);
  db.sellers.findMany.mockResolvedValue([]);
  db.users.findUnique.mockResolvedValue(null);
  db.sellers.findUnique.mockResolvedValue(null);
  db.sellers.findFirst.mockResolvedValue(null);
});

it("keeps the two registration flows in two slots, so neither locks the other out", async () => {
  await signUpAsSeller("1.2.3.4");
  // The seller flow wrote its own purpose's slot, and only that one.
  expect(store.get(`otp:${OTP_PURPOSE.registerSeller}:${email}`)).toEqual(expect.any(String));
  expect(store.get(`otp:${OTP_PURPOSE.registerUser}:${email}`)).toBeUndefined();
  const sellerCode = (sendEmail as jest.Mock).mock.calls[0][3].otp;

  // The user flow is not refused by the seller's live code: it mails its own, into its
  // own slot, and the seller's code stays where it is.
  await signUpAsUser("1.2.3.4");
  expect(sendEmail).toHaveBeenCalledTimes(2);
  const userCode = (sendEmail as jest.Mock).mock.calls[1][3].otp;
  expect(store.get(`otp:${OTP_PURPOSE.registerUser}:${email}`)).toBe(userCode);
  expect(store.get(`otp:${OTP_PURPOSE.registerSeller}:${email}`)).toBe(sellerCode);
  expect(userCode).not.toBe(sellerCode);

  // Neither code opens the other flow.
  await expect(
    verifyUserRegistrationOtp(email, sellerCode, OTP_PURPOSE.registerUser, "9.9.9.9"),
  ).rejects.toThrow("Incorrect OTP");
  await expect(
    verifyUserRegistrationOtp(email, userCode, OTP_PURPOSE.registerSeller, "9.9.9.9"),
  ).rejects.toThrow("Incorrect OTP");

  // Each flow's own code opens it.
  await expect(
    verifyUserRegistrationOtp(email, userCode, OTP_PURPOSE.registerUser, "9.9.9.9"),
  ).resolves.toBeUndefined();
  await expect(
    verifyUserRegistrationOtp(email, sellerCode, OTP_PURPOSE.registerSeller, "9.9.9.9"),
  ).resolves.toBeUndefined();
});
