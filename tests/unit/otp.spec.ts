// A Redis double with the two shapes the code store uses: SET ... EX NX, which
// writes only into an empty slot, and a TTL, so "a live code" here means a live
// key and not a flag kept somewhere beside it.
const store = new Map<string, string>();
const expiresAt = new Map<string, number>();
// The double's clock, moved by the spec that needs time to pass. Global timers
// stay real: the code under test never waits on one, and a spec that replaces
// them for its own convenience leaves handles behind for the rest of the run.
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
      // NX on a live key is the one case that answers without writing.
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
  expiresAt.clear();
  nowMs = Date.now();
  jest.clearAllMocks();
});

describe("OTP", () => {
  it("sends a 6 digit code and stores it", async () => {
    await expect(sendOtp(email, "A", "tpl")).resolves.toBe(true);
    const sentOtp = (sendEmail as jest.Mock).mock.calls[0][3].otp;
    expect(sentOtp).toMatch(/^\d{6}$/);
    expect(store.get(`otp:default:${email}`)).toBe(sentOtp);
  });

  it("accepts the right code once", async () => {
    store.set(`otp:default:${email}`, "123456");
    await expect(verifyUserRegistrationOtp(email, "123456")).resolves.toBeUndefined();
    await expect(verifyUserRegistrationOtp(email, "123456")).rejects.toThrow("Invalid or expired OTP");
  });

  it("counts wrong tries and clears the code at the cap", async () => {
    store.set(`otp:default:${email}`, "123456");
    // Two addresses, because one is now held to its own two wrong guesses and can no
    // longer walk the code's count to the cap on its own.
    await expect(verifyUserRegistrationOtp(email, "000000", "default", "1.2.3.4")).rejects.toThrow("2 attempts remaining");
    await expect(verifyUserRegistrationOtp(email, "000001", "default", "5.6.7.8")).rejects.toThrow("1 attempts remaining");
    await expect(verifyUserRegistrationOtp(email, "000002", "default", "7.7.7.7")).rejects.toThrow("maximum number of OTP attempts");
    // The lock lands on the scoped key checkOtpRestrictions reads, for the address
    // that crossed the cap; the old unscoped otp_lock:<email> write was dead and
    // nothing enforced it.
    expect(store.get(`otp_lock:default:${email}:7.7.7.7`)).toBe("locked");
    expect(store.has(`otp:default:${email}`)).toBe(false);
  });

  it("the verify lock blocks requesting a fresh code", async () => {
    store.set(`otp:register:${email}`, "123456");
    await expect(
      verifyUserRegistrationOtp(email, "000000", "register", "1.2.3.4"),
    ).rejects.toThrow("2 attempts remaining");
    await expect(
      verifyUserRegistrationOtp(email, "000001", "register", "1.2.3.4"),
    ).rejects.toThrow("1 attempts remaining");
    await expect(
      verifyUserRegistrationOtp(email, "000002", "register", "5.6.7.8"),
    ).rejects.toThrow("maximum number of OTP attempts");
    // The lock is on the address that crossed the cap.
    await expect(
      checkOtpRestrictions(email, "register", "5.6.7.8"),
    ).rejects.toThrow("after 30min");
    // The address that only spent its own two guesses is not locked out, and a
    // different visitor of the same inbox is not locked out by the attacker.
    await expect(
      checkOtpRestrictions(email, "register", "1.2.3.4"),
    ).resolves.toBeUndefined();
    await expect(
      checkOtpRestrictions(email, "register", "9.9.9.9"),
    ).resolves.toBeUndefined();
  });

  describe("guesses at a live code", () => {
    // The attempt counter carries no caller address, and the lock the third wrong
    // guess sets is written on the guesser's own address key. So three guesses from
    // anywhere destroyed the code its owner was holding, the guesser was the only
    // one locked out, and nothing stopped a second round.
    it("one address cannot clear a live code, however many times it guesses", async () => {
      store.set(`otp:register:${email}`, "123456");

      for (const wrong of ["000000", "000001", "000002", "000003", "000004"]) {
        await expect(
          verifyUserRegistrationOtp(email, wrong, "register", "1.2.3.4"),
        ).rejects.toThrow();
      }

      // The code the owner is holding is still there, and still opens the account.
      expect(store.has(`otp:register:${email}`)).toBe(true);
      await expect(
        verifyUserRegistrationOtp(email, "123456", "register", "9.9.9.9"),
      ).resolves.toBeUndefined();
    });

    it("the address that spent its guesses cannot spend the code's own allowance", async () => {
      store.set(`otp:register:${email}`, "123456");

      for (const wrong of ["000000", "000001", "000002", "000003"]) {
        await expect(
          verifyUserRegistrationOtp(email, wrong, "register", "1.2.3.4"),
        ).rejects.toThrow();
      }

      // Two guesses against the code, not four: the refused ones moved nothing, so
      // another address's first guess is still the code's third and clears it.
      await expect(
        verifyUserRegistrationOtp(email, "000009", "register", "5.6.7.8"),
      ).rejects.toThrow("maximum number of OTP attempts");
      expect(store.has(`otp:register:${email}`)).toBe(false);
    });

    it("a code issued after one was cleared starts at zero attempts", async () => {
      // The counter got its 300 seconds at the first guess and was never reset when
      // a code was issued, so the code that replaced a cleared one inherited the
      // count and died on its first wrong guess.
      store.set(`otp:register:${email}`, "123456");
      await expect(
        verifyUserRegistrationOtp(email, "000000", "register", "1.2.3.4"),
      ).rejects.toThrow("2 attempts remaining");
      await expect(
        verifyUserRegistrationOtp(email, "000001", "register", "1.2.3.4"),
      ).rejects.toThrow("1 attempts remaining");
      await expect(
        verifyUserRegistrationOtp(email, "000002", "register", "5.6.7.8"),
      ).rejects.toThrow("maximum number of OTP attempts");

      // A fresh code, at an address that never guessed at it.
      store.set(`otp:register:${email}`, "654321");
      await expect(
        verifyUserRegistrationOtp(email, "000000", "register", "5.6.7.8"),
      ).rejects.toThrow("2 attempts remaining");
      expect(store.get(`otp:register:${email}`)).toBe("654321");
    });

    it("a resend does not hand this address a fresh allowance", async () => {
      // SP 800-63B, Sec. 3.1.3.2: generating a new secret must not reset the failed
      // count. Otherwise an address clears its own allowance by forcing a resend, and
      // the send routes are unauthenticated.
      store.set(`otp:register:${email}`, "123456");
      await expect(
        verifyUserRegistrationOtp(email, "000000", "register", "1.2.3.4"),
      ).rejects.toThrow("2 attempts remaining");
      await expect(
        verifyUserRegistrationOtp(email, "000001", "register", "1.2.3.4"),
      ).rejects.toThrow("1 attempts remaining");

      // The code is gone and a new one was issued to the same address.
      store.set(`otp:register:${email}`, "654321");
      await expect(
        verifyUserRegistrationOtp(email, "000000", "register", "1.2.3.4"),
      ).rejects.toThrow("Too many incorrect attempts");
      // The new code is untouched, and another address can still use it.
      expect(store.get(`otp:register:${email}`)).toBe("654321");
      await expect(
        verifyUserRegistrationOtp(email, "654321", "register", "9.9.9.9"),
      ).resolves.toBeUndefined();
    });

    it("a correct code still works after this address mistyped twice", async () => {
      store.set(`otp:register:${email}`, "123456");
      await expect(
        verifyUserRegistrationOtp(email, "000000", "register", "1.2.3.4"),
      ).rejects.toThrow("2 attempts remaining");
      await expect(
        verifyUserRegistrationOtp(email, "000001", "register", "1.2.3.4"),
      ).rejects.toThrow("1 attempts remaining");

      // What the caller holds is not refused for having been careless: the
      // per-address limit bounds wrong guesses, not attempts.
      await expect(
        verifyUserRegistrationOtp(email, "123456", "register", "1.2.3.4"),
      ).resolves.toBeUndefined();
    });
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

  describe("a code that is already live", () => {
    // The send routes are unauthenticated, and the budget in front of them is
    // keyed by the caller's address (otpKey), so a caller who knows an address
    // spends its own allowance into that address's slot. The slot itself carried
    // no caller address, so every send replaced the code the owner was holding.
    it("is not replaced by a send from another address", async () => {
      await sendOtp(email, "A", "tpl", "register", "1.2.3.4");
      const firstCode = (sendEmail as jest.Mock).mock.calls[0][3].otp;

      // A second caller: its own bucket, so the throttle lets it through.
      await expect(
        sendOtp(email, "A", "tpl", "register", "5.6.7.8"),
      ).resolves.toBe(false);

      // The code the owner is holding still opens the account.
      await expect(
        verifyUserRegistrationOtp(email, firstCode, "register", "9.9.9.9"),
      ).resolves.toBeUndefined();
      // The refusal is silent to the caller: the same answer, and no second mail.
      // What it tells the code that called it is false rather than true, so the
      // routes can log a refusal as a refusal instead of as a send.
      expect(sendEmail).toHaveBeenCalledTimes(1);
    });

    it("is in the slot before the mail is handed to the provider", async () => {
      (sendEmail as jest.Mock).mockImplementationOnce(
        async (_to: string, _subject: string, _tpl: string, data: { otp: string }) => {
          expect(store.get(`otp:register:${email}`)).toBe(data.otp);
          return true;
        },
      );
      await sendOtp(email, "A", "tpl", "register", "1.2.3.4");
      expect(sendEmail).toHaveBeenCalledTimes(1);
    });

    it("a refused send does not extend the live code's expiry", async () => {
      // The refusal is a claim that did not happen, not a claim renewed. A later
      // edit that adds an expire on the refusal arm, because keeping a live code
      // alive feels helpful, would hand the caller control of the owner's window.
      const written = new Date("2026-12-10T10:00:00Z");
      nowMs = written.getTime();
      await sendOtp(email, "A", "tpl", "register", "1.2.3.4");
      const firstCode = (sendEmail as jest.Mock).mock.calls[0][3].otp;
      const writtenExpiry = expiresAt.get(`otp:register:${email}`);
      // The code the owner holds is good for five minutes, which is what the
      // slot's expiry is asked for.
      expect(writtenExpiry).toBe(written.getTime() + 300 * 1000);

      // A second caller arrives with 200 of those seconds left.
      nowMs = new Date("2026-12-10T10:03:20Z").getTime();
      await sendOtp(email, "A", "tpl", "register", "5.6.7.8");

      // The refusal wrote nothing: same code in the slot, same expiry on it.
      expect(store.get(`otp:register:${email}`)).toBe(firstCode);
      expect(expiresAt.get(`otp:register:${email}`)).toBe(writtenExpiry);

      // And the slot is gone 300 seconds after it was written, not after the refusal.
      nowMs = new Date("2026-12-10T10:05:01Z").getTime();
      await expect(
        verifyUserRegistrationOtp(email, firstCode, "register", "9.9.9.9"),
      ).rejects.toThrow("Invalid or expired OTP");

      // A send after the expiry is not refused by the slot that just lapsed.
      await sendOtp(email, "A", "tpl", "register", "5.6.7.8");
      expect(sendEmail).toHaveBeenCalledTimes(2);
    });

    it("is not left behind when the provider refuses the mail", async () => {
      (sendEmail as jest.Mock).mockResolvedValueOnce(false);
      await expect(
        sendOtp(email, "A", "tpl", "register", "1.2.3.4"),
      ).rejects.toThrow("Failed to send OTP email");
      expect(store.has(`otp:register:${email}`)).toBe(false);

      // A slot nobody was mailed a code for would answer the owner's next
      // request with silence for the code's whole lifetime.
      await sendOtp(email, "A", "tpl", "register", "5.6.7.8");
      const code = (sendEmail as jest.Mock).mock.calls[1][3].otp;
      await expect(
        verifyUserRegistrationOtp(email, code, "register", "1.2.3.4"),
      ).resolves.toBeUndefined();
    });

    it("is not left behind when the provider throws", async () => {
      (sendEmail as jest.Mock).mockRejectedValueOnce(new Error("smtp down"));
      await expect(
        sendOtp(email, "A", "tpl", "register", "1.2.3.4"),
      ).rejects.toThrow("smtp down");
      expect(store.has(`otp:register:${email}`)).toBe(false);
    });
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
