const store = new Map<string, string>();

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    get: jest.fn(async (k: string) => store.get(k) ?? null),
    set: jest.fn(async (k: string, v: any) => {
      store.set(k, String(v));
      return "OK";
    }),
    incr: jest.fn(async (k: string) => {
      const next = Number(store.get(k) ?? 0) + 1;
      store.set(k, String(next));
      return next;
    }),
    expire: jest.fn(async () => 1),
    del: jest.fn(async (...keys: string[]) => {
      let n = 0;
      for (const k of keys) if (store.delete(k)) n++;
      return n;
    }),
  },
}));

jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/mail", () => ({
  sendEmail: jest.fn().mockResolvedValue(true),
}));

import { sendEmail } from "@packages/mail";
import {
  checkOtpRestrictions,
  sendOtp,
  trackOtpRequests,
  verifyUserRegistrationOtp,
} from "../../apps/auth-service/src/utils/auth.helper";

const email = "a@b.c";

beforeEach(() => {
  store.clear();
  jest.clearAllMocks();
});

describe("OTP", () => {
  it("sends a 6 digit code and stores it", async () => {
    await sendOtp(email, "A", "tpl");
    const sentOtp = (sendEmail as jest.Mock).mock.calls[0][3].otp;
    expect(sentOtp).toMatch(/^\d{6}$/);
    expect(store.get(`otp:default:${email}`)).toBe(sentOtp);
  });

  it("accepts the right code once", async () => {
    store.set(`otp:default:${email}`, "123456");
    await expect(verifyUserRegistrationOtp(email, "123456")).resolves.toBeUndefined();
    await expect(verifyUserRegistrationOtp(email, "123456")).rejects.toThrow("Invalid or expired OTP");
  });

  it("counts wrong tries and locks on the third", async () => {
    store.set(`otp:default:${email}`, "123456");
    await expect(verifyUserRegistrationOtp(email, "000000")).rejects.toThrow("2 attempts remaining");
    await expect(verifyUserRegistrationOtp(email, "000001")).rejects.toThrow("1 attempts remaining");
    await expect(verifyUserRegistrationOtp(email, "000002")).rejects.toThrow("maximum number of OTP attempts");
    // The lock lands on the scoped key checkOtpRestrictions reads; the old
    // unscoped otp_lock:<email> write was dead and nothing enforced it.
    expect(store.get(`otp_lock:default:${email}:unknown`)).toBe("locked");
    expect(store.has(`otp:default:${email}`)).toBe(false);
  });

  it("the verify lock blocks requesting a fresh code", async () => {
    store.set(`otp:register:${email}`, "123456");
    for (const wrong of ["000000", "000001", "000002"]) {
      await expect(
        verifyUserRegistrationOtp(email, wrong, "register", "1.2.3.4"),
      ).rejects.toThrow();
    }
    await expect(
      checkOtpRestrictions(email, "register", "1.2.3.4"),
    ).rejects.toThrow("after 30min");
    // A different visitor of the same inbox is not locked out by the attacker.
    await expect(
      checkOtpRestrictions(email, "register", "5.6.7.8"),
    ).resolves.toBeUndefined();
  });

  it("a code for one purpose cannot be used at another", async () => {
    // A password-reset code used to sit under a single otp:<email> key, so it
    // also passed at the registration endpoint and could create a seller
    // account on someone else's email.
    store.set(`otp:password-reset:${email}`, "123456");

    await expect(
      verifyUserRegistrationOtp(email, "123456", "register", "1.2.3.4"),
    ).rejects.toThrow("Invalid or expired OTP");

    // The code still works for the purpose it was issued for.
    await expect(
      verifyUserRegistrationOtp(email, "123456", "password-reset", "1.2.3.4"),
    ).resolves.toBeUndefined();
  });

  it("guessing at one purpose does not burn another purpose's code", async () => {
    store.set(`otp:password-reset:${email}`, "123456");

    for (const wrong of ["000000", "000001", "000002"]) {
      await expect(
        verifyUserRegistrationOtp(email, wrong, "register", "1.2.3.4"),
      ).rejects.toThrow();
    }

    // The reset code is still there and still usable.
    await expect(
      verifyUserRegistrationOtp(email, "123456", "password-reset", "1.2.3.4"),
    ).resolves.toBeUndefined();
  });

  it("the resend cooldown is enforced after sending", async () => {
    await sendOtp(email, "A", "tpl", "register", "1.2.3.4");
    await expect(
      checkOtpRestrictions(email, "register", "1.2.3.4"),
    ).rejects.toThrow("wait for 1 minute");
  });

  it("a wrong length code is just wrong", async () => {
    store.set(`otp:default:${email}`, "123456");
    await expect(verifyUserRegistrationOtp(email, "1234")).rejects.toThrow("Incorrect OTP");
  });

  it("allows two sends per hour and blocks the third", async () => {
    await trackOtpRequests(email);
    await trackOtpRequests(email);
    await expect(trackOtpRequests(email)).rejects.toThrow("maximum number of OTP requests");
    expect(store.get(`otp_spam_lock:default:${email}:unknown`)).toBe("locked");
  });
});
