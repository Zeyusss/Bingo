import { createHash } from "crypto";
// A Redis double with the two shapes the code store uses: SET ... EX NX, which
// writes only into an empty slot, and a TTL, so "a live code" here means a live
// key and not a flag kept somewhere beside it.
const store = new Map<string, string>();
// The one set-shaped key the helper uses: which addresses guessed at a code.
const sets = new Map<string, Set<string>>();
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
    sets.delete(k);
    expiresAt.delete(k);
    return false;
  }
  return store.has(k) || sets.has(k);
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
    sadd: jest.fn(async (k: string, member: string) => {
      const set = isLive(k) ? sets.get(k) ?? new Set<string>() : new Set<string>();
      const before = set.size;
      set.add(String(member));
      sets.set(k, set);
      return set.size - before;
    }),
    scard: jest.fn(async (k: string) => (isLive(k) ? sets.get(k)?.size ?? 0 : 0)),
    // The one script the helper runs: give the slot back only while it still holds the
    // value this call wrote. The double answers that contract, and it refuses any other
    // script, so a delete that stopped comparing would not pass here. It does not run
    // Lua: the script's atomicity is Redis's single-threaded execution and is not proven
    // by this suite.
    eval: jest.fn(
      async (script: string, _numKeys: number, key: string, value: string) => {
        // The script is Redis's to run, and this double does not run Lua. It reads the one
        // comparison the script may contain and applies that comparison, so a script that
        // compares the wrong way, or deletes without comparing, fails here instead of
        // passing on the strength of the double's own opinion.
        const comparison = script.match(
          /redis\.call\("get", KEYS\[1\]\)\s*(==|~=)\s*ARGV\[1\]/,
        );
        const deletes = /redis\.call\("del", KEYS\[1\]\)/.test(script);
        if (!comparison || !deletes) {
          throw new Error(
            `unexpected script: ${script.replace(/\s+/g, " ").slice(0, 60)}`,
          );
        }
        const equal = isLive(key) && store.get(key) === String(value);
        const matches = comparison[1] === "==" ? equal : !equal;
        if (!matches) return 0;
        store.delete(key);
        expiresAt.delete(key);
        return 1;
      },
    ),
    del: jest.fn(async (...keys: string[]) => {
      let n = 0;
      for (const k of keys) {
        const hadSet = sets.delete(k);
        if (store.delete(k) || hadSet) {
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
  MAX_JUDGED_GUESSES_PER_CODE,
  checkOtpRestrictions,
  sendOtp,
  trackOtpRequests,
  verifyUserRegistrationOtp,
} from "../../apps/auth-service/src/utils/auth.helper";

const email = "a@b.c";

// A code its owner is holding: the slot, plus the marker the send path writes once the
// provider accepts the mail. Seeding only the slot is the claimed state - the mail is still
// in flight - and a guess there is refused before any counter moves.
const sha = (code: string) =>
  createHash("sha256").update(code).digest("hex").slice(0, 16);
const seedMailedCode = (scope: string, code: string, ttlSeconds?: number) => {
  store.set(`otp:${scope}:${email}`, code);
  store.set(`otp_mailed:${scope}:${email}:${sha(code)}`, "1");
  if (ttlSeconds !== undefined) {
    expiresAt.set(`otp:${scope}:${email}`, nowMs + ttlSeconds * 1000);
    expiresAt.set(`otp_mailed:${scope}:${email}:${sha(code)}`, nowMs + ttlSeconds * 1000);
  }
};

beforeEach(() => {
  store.clear();
  sets.clear();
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
    seedMailedCode("default", "123456");
    await expect(verifyUserRegistrationOtp(email, "123456")).resolves.toBeUndefined();
    await expect(verifyUserRegistrationOtp(email, "123456")).rejects.toThrow("Invalid or expired OTP");
  });

  it("counts wrong tries and refuses at the cap without clearing the code", async () => {
    seedMailedCode("default", "123456");
    // Two addresses, because one is now held to its own two wrong guesses and can no
    // longer walk the code's count to the cap on its own.
    await expect(verifyUserRegistrationOtp(email, "000000", "default", "1.2.3.4")).rejects.toThrow("2 attempts remaining");
    await expect(verifyUserRegistrationOtp(email, "000001", "default", "5.6.7.8")).rejects.toThrow("1 attempts remaining");
    await expect(verifyUserRegistrationOtp(email, "000002", "default", "7.7.7.7")).rejects.toThrow("still valid until it expires");
    // The lock lands on the key that names what it gates, for the address that crossed
    // the cap. It is read where a code is requested and where a guess is judged, so the
    // thirty minutes an address earns by spending an allowance stop its guessing rather
    // than only refusing it a new code.
    expect(store.get(`otp_guess_lock:default:${email}:7.7.7.7`)).toBe("locked");
    // The cap stops the guessing. The code its owner is holding is still in its slot,
    // and still opens the account.
    expect(store.get(`otp:default:${email}`)).toBe("123456");
    await expect(
      verifyUserRegistrationOtp(email, "123456", "default", "9.9.9.9"),
    ).resolves.toBeUndefined();
  });

  it("the verify lock blocks requesting a fresh code", async () => {
    seedMailedCode("register", "123456");
    await expect(
      verifyUserRegistrationOtp(email, "000000", "register", "1.2.3.4"),
    ).rejects.toThrow("2 attempts remaining");
    await expect(
      verifyUserRegistrationOtp(email, "000001", "register", "1.2.3.4"),
    ).rejects.toThrow("1 attempts remaining");
    await expect(
      verifyUserRegistrationOtp(email, "000002", "register", "5.6.7.8"),
    ).rejects.toThrow("still valid until it expires");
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

  describe("a code its owner has not been given yet", () => {
    // The send path writes the slot before it calls the provider, so a live slot with no
    // mailed marker is a code whose mail has not been accepted. Every guess judged against
    // it spends the allowance the owner is about to receive, and the ceiling makes that
    // twenty guesses rather than three - but the window is real and nothing else says so.
    it("refuses a guess before any counter moves, and answers as an invalid code", async () => {
      store.set(`otp:register:${email}`, "123456");

      await expect(
        verifyUserRegistrationOtp(email, "000000", "register", "1.2.3.4"),
      ).rejects.toThrow("Invalid or expired OTP");

      // Nothing moved: not the code's own count, not the judged ceiling, not the set of
      // addresses that guessed, and not this caller's allowance.
      const generation = sha("123456");
      expect(store.get(`otp_failed_attempts:register:${email}:${generation}`)).toBeUndefined();
      expect(store.get(`otp_judged_guesses:register:${email}:${generation}`)).toBeUndefined();
      expect(sets.get(`otp_guessers:register:${email}:${generation}`)).toBeUndefined();
      expect(store.get(`otp_caller_attempts:register:${email}:1.2.3.4`)).toBeUndefined();

      // The mail lands and the same guess is judged, so the refusal above was the marker
      // and not something else about the code.
      seedMailedCode("register", "123456");
      await expect(
        verifyUserRegistrationOtp(email, "000000", "register", "1.2.3.4"),
      ).rejects.toThrow("2 attempts remaining");
    });

    it("an address carrying the lock is refused a guess, not only a request", async () => {
      seedMailedCode("register", "123456");
      store.set(`otp_guess_lock:register:${email}:1.2.3.4`, "locked");

      await expect(
        verifyUserRegistrationOtp(email, "000000", "register", "1.2.3.4"),
      ).rejects.toThrow("after 30min");

      // Refused before the code's count moved: the lock is about the address, not the code.
      expect(store.get(`otp_failed_attempts:register:${email}:${sha("123456")}`)).toBeUndefined();
      // And the person holding the code still gets in from an address that is not locked.
      await expect(
        verifyUserRegistrationOtp(email, "123456", "register", "9.9.9.9"),
      ).resolves.toBeUndefined();
    });
  });

  describe("guesses at a live code", () => {
    // The code's counter carries no caller address, and the lock is written on the
    // guesser's own address key. What these pin is that neither of those lets a caller
    // who knows an address take the code away from the person holding it: the count
    // stops the guessing, and the code stays in its slot.
    it("one address cannot clear a live code, however many times it guesses", async () => {
      seedMailedCode("register", "123456");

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

    it("two addresses cannot clear a live code between them", async () => {
      seedMailedCode("register", "123456");

      for (const wrong of ["000000", "000001", "000002", "000003"]) {
        await expect(
          verifyUserRegistrationOtp(email, wrong, "register", "1.2.3.4"),
        ).rejects.toThrow();
      }

      // The first address spent its own allowance, so the code's count stopped at two.
      // A second address's first guess is the code's third, and that is the guess that
      // used to run the delete and leave the owner with nothing to enter.
      await expect(
        verifyUserRegistrationOtp(email, "000009", "register", "5.6.7.8"),
      ).rejects.toThrow("still valid until it expires");

      // The code the owner is holding is still there, and still opens the account.
      expect(store.get(`otp:register:${email}`)).toBe("123456");
      await expect(
        verifyUserRegistrationOtp(email, "123456", "register", "9.9.9.9"),
      ).resolves.toBeUndefined();
    });

    it("a code that replaces a guessed-at one starts at zero attempts", async () => {
      // The counter hung off the address and the clock once, so the code that replaced
      // a guessed-at one inherited the count and died on its first wrong guess. It hangs
      // off the code's own generation now.
      seedMailedCode("register", "123456");
      await expect(
        verifyUserRegistrationOtp(email, "000000", "register", "1.2.3.4"),
      ).rejects.toThrow("2 attempts remaining");
      await expect(
        verifyUserRegistrationOtp(email, "000001", "register", "1.2.3.4"),
      ).rejects.toThrow("1 attempts remaining");
      await expect(
        verifyUserRegistrationOtp(email, "000002", "register", "5.6.7.8"),
      ).rejects.toThrow("still valid until it expires");

      // A fresh code, at an address that already guessed at the old one. Not 5.6.7.8:
      // the address that crossed the cap carries the thirty-minute guess lock, and the
      // next wrong guess from it is refused by that lock instead of being counted.
      seedMailedCode("register", "654321");
      await expect(
        verifyUserRegistrationOtp(email, "000000", "register", "6.6.6.6"),
      ).rejects.toThrow("2 attempts remaining");
      expect(store.get(`otp:register:${email}`)).toBe("654321");
    });

    it("a resend does not hand this address a fresh allowance", async () => {
      // SP 800-63B, Sec. 3.1.3.2: generating a new secret must not reset the failed
      // count. Otherwise an address clears its own allowance by forcing a resend, and
      // the send routes are unauthenticated.
      seedMailedCode("register", "123456");
      await expect(
        verifyUserRegistrationOtp(email, "000000", "register", "1.2.3.4"),
      ).rejects.toThrow("2 attempts remaining");
      await expect(
        verifyUserRegistrationOtp(email, "000001", "register", "1.2.3.4"),
      ).rejects.toThrow("1 attempts remaining");

      // The code is gone and a new one was issued to the same address.
      seedMailedCode("register", "654321");
      await expect(
        verifyUserRegistrationOtp(email, "000000", "register", "1.2.3.4"),
      ).rejects.toThrow("Too many incorrect attempts");
      // The new code is untouched, and another address can still use it.
      expect(store.get(`otp:register:${email}`)).toBe("654321");
      await expect(
        verifyUserRegistrationOtp(email, "654321", "register", "9.9.9.9"),
      ).resolves.toBeUndefined();
    });

    it("one code answers only so many guesses in total, however many addresses ask", async () => {
      seedMailedCode("register", "123456");
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});

      // A fresh address each time, so neither the per-address allowance nor the shared
      // count is what stops this: the total is. The bound on the loop is capped so that
      // raising the constant out of reach fails this case quickly instead of running it
      // for a million guesses.
      const guesses = Math.min(MAX_JUDGED_GUESSES_PER_CODE + 1, 60);
      // A loop that never runs would pass this case by doing nothing.
      expect(guesses).toBeGreaterThan(0);
      for (let i = 0; i < guesses; i++) {
        await expect(
          verifyUserRegistrationOtp(email, "000000", "register", `10.0.0.${i}`),
        ).rejects.toThrow();
      }

      // Past the ceiling the code answers nobody, and it is still in its slot.
      await expect(
        verifyUserRegistrationOtp(email, "000001", "register", "10.9.9.9"),
      ).rejects.toThrow("still valid until it expires");
      expect(store.get(`otp:register:${email}`)).toBe("123456");

      // One line, naming the scope and how wide the guessing got.
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0][0]);
      expect(line).toContain("scope=register");
      expect(line).toContain(`judged_guesses=${MAX_JUDGED_GUESSES_PER_CODE + 1}`);
      expect(line).toContain(`addresses=${MAX_JUDGED_GUESSES_PER_CODE + 1}`);
      warn.mockRestore();
    });

    it("the person holding the code still gets in at the ceiling", async () => {
      seedMailedCode("register", "123456");
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});

      const guesses = Math.min(MAX_JUDGED_GUESSES_PER_CODE + 1, 60);
      // A loop that never runs would pass this case by doing nothing.
      expect(guesses).toBeGreaterThan(0);
      for (let i = 0; i < guesses; i++) {
        await expect(
          verifyUserRegistrationOtp(email, "000000", "register", `10.0.0.${i}`),
        ).rejects.toThrow();
      }

      // The ceiling refuses guesses; it does not delete the code and it does not take
      // the owner's code away, because the comparison runs before every counter.
      await expect(
        verifyUserRegistrationOtp(email, "123456", "register", "10.9.9.9"),
      ).resolves.toBeUndefined();
      expect(store.has(`otp:register:${email}`)).toBe(false);
      warn.mockRestore();
    });

    it("the address set stops at the ceiling, so a refused guess adds no member", async () => {
      seedMailedCode("register", "123456");
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      // This set was the one unbounded thing the guessing path wrote: one member per
      // guess, refused or not, for as long as the code lived, and nothing ever removed
      // one. Its width is read once, at the ceiling, so a member past that is memory no
      // reader looks at.
      const guessersKey = () =>
        [...sets.keys()].find((k) => k.startsWith(`otp_guessers:register:${email}:`)) ?? "";
      const wrongGuess = (ip: string) =>
        verifyUserRegistrationOtp(email, "000000", "register", ip);

      // Every guess up to and including the one that crosses the ceiling is judged, so
      // each of those addresses is part of how wide the guessing got.
      const judgedGuesses = MAX_JUDGED_GUESSES_PER_CODE + 1;
      for (let i = 0; i < judgedGuesses; i++) {
        await expect(wrongGuess(`10.1.0.${i}`)).rejects.toThrow();
      }
      expect(sets.get(guessersKey())?.size).toBe(judgedGuesses);

      // Past it every guess is refused by the ceiling, and the set does not move: two
      // hundred more addresses, two hundred more refusals, no new member. The refusal
      // costs the counter that was already being written and nothing that accumulates.
      for (let i = 0; i < 200; i++) {
        await expect(wrongGuess(`10.2.0.${i}`)).rejects.toThrow(
          "still valid until it expires",
        );
      }
      expect(sets.get(guessersKey())?.size).toBe(judgedGuesses);

      // And the bound is not bought from the person holding the code.
      expect(store.get(`otp:register:${email}`)).toBe("123456");
      await expect(
        verifyUserRegistrationOtp(email, "123456", "register", "10.9.9.9"),
      ).resolves.toBeUndefined();
      warn.mockRestore();
    });

    it("a correct code still works after this address mistyped twice", async () => {
      seedMailedCode("register", "123456");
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
    seedMailedCode("password-reset", "123456");

    await expect(
      verifyUserRegistrationOtp(email, "123456", "register", "1.2.3.4"),
    ).rejects.toThrow("Invalid or expired OTP");

    // The code still works for the purpose it was issued for.
    await expect(
      verifyUserRegistrationOtp(email, "123456", "password-reset", "1.2.3.4"),
    ).resolves.toBeUndefined();
  });

  it("guessing at one purpose does not burn another purpose's code", async () => {
    seedMailedCode("password-reset", "123456");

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

  describe("a code that has answered its allowance", () => {
    // Live ones only: the double reaps an expired key when something asks about it, so a
    // raw key listing would still show a marker whose life has run out.
    const exhaustedKeys = () =>
      [...store.keys()].filter(
        (key) => key.startsWith("otp_exhausted:register:") && isLive(key),
      );

    // Two addresses, because one cannot walk the shared count to its cap on its own.
    const exhaust = async () => {
      seedMailedCode("register", "123456");
      await expect(
        verifyUserRegistrationOtp(email, "000000", "register", "1.2.3.4"),
      ).rejects.toThrow("2 attempts remaining");
      await expect(
        verifyUserRegistrationOtp(email, "000001", "register", "1.2.3.4"),
      ).rejects.toThrow("1 attempts remaining");
      await expect(
        verifyUserRegistrationOtp(email, "000002", "register", "5.6.7.8"),
      ).rejects.toThrow("still valid until it expires");
    };

    it("is marked exhausted instead of deleted, and the marker names the state", async () => {
      await exhaust();

      // The code is still in its slot: nothing was destroyed.
      expect(store.get(`otp:register:${email}`)).toBe("123456");
      expect(exhaustedKeys()).toHaveLength(1);
      expect(store.get(exhaustedKeys()[0])).toBe("1");
    });

    it("is replaced by the next send, so the owner is never stranded", async () => {
      await exhaust();

      await expect(
        sendOtp(email, "A", "tpl", "register", "9.9.9.9"),
      ).resolves.toBe(true);

      const fresh = store.get(`otp:register:${email}`);
      expect(fresh).toMatch(/^\d{6}$/);
      expect(fresh).not.toBe("123456");
      // The marker described the old code, and it went with it.
      expect(exhaustedKeys()).toHaveLength(0);

      // The replacement starts the count at zero, because the generation moved.
      await expect(
        verifyUserRegistrationOtp(email, "000000", "register", "7.7.7.7"),
      ).rejects.toThrow("2 attempts remaining");

      // And the code the owner was sent opens the account.
      await expect(
        verifyUserRegistrationOtp(email, String(fresh), "register", "7.7.7.7"),
      ).resolves.toBeUndefined();
    });

    it("is replaced once, and the replacement is re-mailed rather than replaced again", async () => {
      await exhaust();

      await expect(
        sendOtp(email, "A", "tpl", "register", "9.9.9.9"),
      ).resolves.toBe(true);
      const replacement = (sendEmail as jest.Mock).mock.calls.at(-1)[3].otp;
      // The replacement went out, so the slot is in the mailed state: a further send
      // mails that same code again rather than writing a third one over a code the owner
      // may already be looking at. One replacement per locked code, and the code the
      // owner ends up holding is the one that was mailed.
      await expect(
        sendOtp(email, "A", "tpl", "register", "9.9.9.8"),
      ).resolves.toBe(true);
      expect((sendEmail as jest.Mock).mock.calls.at(-1)[3].otp).toBe(replacement);
      expect(store.get(`otp:register:${email}`)).toBe(replacement);
    });

    it("keeps the marker no longer than the code it describes", async () => {
      // The code with the life a real send gives it, so the marker's expiry has something
      // to be measured against.
      seedMailedCode("register", "123456", 300);
      await expect(
        verifyUserRegistrationOtp(email, "000000", "register", "1.2.3.4"),
      ).rejects.toThrow("2 attempts remaining");
      await expect(
        verifyUserRegistrationOtp(email, "000001", "register", "1.2.3.4"),
      ).rejects.toThrow("1 attempts remaining");
      await expect(
        verifyUserRegistrationOtp(email, "000002", "register", "5.6.7.8"),
      ).rejects.toThrow("still valid until it expires");
      expect(exhaustedKeys()).toHaveLength(1);
      // The marker took the code's remaining life, not a window of its own.
      expect(expiresAt.get(exhaustedKeys()[0])).toBe(expiresAt.get(`otp:register:${email}`));

      // Past the code's own life, both are gone.
      nowMs += 301 * 1000;
      expect(isLive(`otp:register:${email}`)).toBe(false);
      expect(exhaustedKeys()).toHaveLength(0);
    });
  });

  describe("a code that is already live", () => {
    // The send routes are unauthenticated, and the budget in front of them is
    // keyed by the caller's address (otpKey), so a caller who knows an address
    // spends its own allowance into that address's slot. The slot itself carried
    // no caller address, so every send replaced the code the owner was holding.
    it("is not replaced by a send from another address, which re-mails the same code", async () => {
      await sendOtp(email, "A", "tpl", "register", "1.2.3.4");
      const firstCode = (sendEmail as jest.Mock).mock.calls[0][3].otp;

      // A second caller: its own bucket, so the throttle lets it through. The slot holds
      // a mailed code, so this mails that same code again. The owner receives a second
      // copy of the code they already have - never a different code - and the slot is
      // untouched, which is what stops a caller who knows an address from replacing the
      // code its owner is about to enter.
      await expect(
        sendOtp(email, "A", "tpl", "register", "5.6.7.8"),
      ).resolves.toBe(true);
      expect((sendEmail as jest.Mock).mock.calls[1][3].otp).toBe(firstCode);
      expect(store.get(`otp:register:${email}`)).toBe(firstCode);

      // The code the owner is holding still opens the account.
      await expect(
        verifyUserRegistrationOtp(email, firstCode, "register", "9.9.9.9"),
      ).resolves.toBeUndefined();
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

    it("a re-mail does not extend the live code's expiry", async () => {
      // The second send mails the code that is already there; it is not a claim renewed.
      // A later edit that adds an expire on that arm, because keeping a live code alive
      // feels helpful, would hand the caller control of the owner's window.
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

      // The re-mail wrote no new code and no new expiry: same code in the slot, same
      // expiry on it.
      expect(store.get(`otp:register:${email}`)).toBe(firstCode);
      expect(expiresAt.get(`otp:register:${email}`)).toBe(writtenExpiry);

      // And the slot is gone 300 seconds after it was written, not after the re-mail.
      nowMs = new Date("2026-12-10T10:05:01Z").getTime();
      await expect(
        verifyUserRegistrationOtp(email, firstCode, "register", "9.9.9.9"),
      ).rejects.toThrow("Invalid or expired OTP");

      // A send after the expiry claims the empty slot, so this is a third mail: the first
      // code, its re-mail, and this one.
      await sendOtp(email, "A", "tpl", "register", "5.6.7.8");
      expect(sendEmail).toHaveBeenCalledTimes(3);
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

    it("a code whose mail is still in flight answers no guess, and a failed send leaves nothing behind", async () => {
      // The mail is handed over after the slot is written, so between the two the slot holds
      // a live code nobody has been given yet. It used to be guessable: three wrong guesses
      // exhausted it and opened the slot for a second send, spending the allowance the owner
      // was about to receive. It answers no guess now, and the send that failed takes back
      // only its own code.
      let failFirst: (sent: boolean) => void = () => {};
      const firstMail = new Promise<boolean>((resolve) => {
        failFirst = resolve;
      });
      (sendEmail as jest.Mock).mockImplementationOnce(() => firstMail);

      const first = sendOtp(email, "A", "tpl", "register", "1.2.3.4");
      await new Promise((resolve) => setImmediate(resolve));
      const firstCode = store.get(`otp:register:${email}`);
      expect(firstCode).toBeTruthy();

      // A caller who knows the address cannot spend the code's allowance before its owner
      // has the code, and cannot open the slot by exhausting it.
      await expect(
        verifyUserRegistrationOtp(email, "000000", "register", "7.7.7.7"),
      ).rejects.toThrow("Invalid or expired OTP");
      expect(store.get(`otp:register:${email}`)).toBe(firstCode);

      // A second send in the same window mails nothing: the first caller still owns the
      // transition, and the owner is not told to expect two codes.
      await expect(sendOtp(email, "A", "tpl", "register", "9.9.9.9")).resolves.toBe(false);
      expect(store.get(`otp:register:${email}`)).toBe(firstCode);

      // The first send's mail fails. Its release takes the code it wrote - still the one in
      // the slot - and the owner's next request gets a code of its own.
      failFirst(false);
      await expect(first).rejects.toThrow("Failed to send OTP email");
      expect(store.has(`otp:register:${email}`)).toBe(false);
      await expect(sendOtp(email, "A", "tpl", "register", "9.9.9.9")).resolves.toBe(true);
      const secondCode = store.get(`otp:register:${email}`);
      expect(secondCode).toBeTruthy();
      await expect(
        verifyUserRegistrationOtp(email, String(secondCode), "register", "1.1.1.1"),
      ).resolves.toBeUndefined();
    });

    it("a send whose mail fails leaves the code that replaced an expired one", async () => {
      // No caller needed for this one: the first send's mail is slow enough that its code
      // lapses, the owner asks for another, and the second code is the one the first
      // send's failure must not touch.
      let failFirst: (sent: boolean) => void = () => {};
      const firstMail = new Promise<boolean>((resolve) => {
        failFirst = resolve;
      });
      (sendEmail as jest.Mock).mockImplementationOnce(() => firstMail);

      const first = sendOtp(email, "A", "tpl", "register", "1.2.3.4");
      await new Promise((resolve) => setImmediate(resolve));
      expect(store.has(`otp:register:${email}`)).toBe(true);

      // The code lapses while its mail is still in flight, and the owner asks again.
      nowMs += 301 * 1000;
      await expect(
        sendOtp(email, "A", "tpl", "register", "1.2.3.4"),
      ).resolves.toBe(true);
      const secondCode = store.get(`otp:register:${email}`);
      expect(secondCode).toBeTruthy();

      failFirst(false);
      await expect(first).rejects.toThrow("Failed to send OTP email");
      expect(store.get(`otp:register:${email}`)).toBe(secondCode);
      await expect(
        verifyUserRegistrationOtp(email, String(secondCode), "register", "1.1.1.1"),
      ).resolves.toBeUndefined();
    });
  });

  it("a wrong length code is just wrong", async () => {
    seedMailedCode("default", "123456");
    await expect(verifyUserRegistrationOtp(email, "1234")).rejects.toThrow("Incorrect OTP");
  });

  it("allows two sends per hour and blocks the third", async () => {
    await trackOtpRequests(email);
    await trackOtpRequests(email);
    await expect(trackOtpRequests(email)).rejects.toThrow("maximum number of OTP requests");
    expect(store.get(`otp_spam_lock:default:${email}:unknown`)).toBe("locked");
  });
});
