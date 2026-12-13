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
  OTP_PURPOSE,
  sendOtp,
  verifyUserRegistrationOtp,
} from "../../apps/auth-service/src/utils/auth.helper";

const email = "a@b.c";

beforeEach(() => {
  store.clear();
  sets.clear();
  expiresAt.clear();
  nowMs = Date.now();
  jest.clearAllMocks();
});


// One slot, five states, named at the top of auth.helper.ts: expired, claimed, mailed,
// delivered, locked. These are the cases for the model rather than for the symptoms it
// used to produce, one per state, plus the purpose that tells one flow's slot from
// another's.
const USER = OTP_PURPOSE.registerUser;
const SELLER = OTP_PURPOSE.registerSeller;

// The code the nth mail carried, in the order the sends happened.
const codeSent = (n: number) => (sendEmail as jest.Mock).mock.calls[n][3].otp as string;
const mailedKeys = () => [...store.keys()].filter((k) => k.startsWith("otp_mailed:"));

describe("the OTP slot's states", () => {
  it("expired: a code past its life is invalid, and the next send claims a fresh one", async () => {
    await expect(sendOtp(email, "A", "tpl", USER, "1.2.3.4")).resolves.toBe(true);
    const first = codeSent(0);

    nowMs += 301 * 1000;

    await expect(
      verifyUserRegistrationOtp(email, first, USER, "9.9.9.9"),
    ).rejects.toThrow("Invalid or expired OTP");
    // Nothing is left to refuse the next send: the slot lapsed, and the marker that
    // named it mailed went with it, so the next send claims a fresh code.
    expect(mailedKeys().filter((k) => isLive(k))).toHaveLength(0);
    await expect(sendOtp(email, "A", "tpl", USER, "1.2.3.4")).resolves.toBe(true);
    const second = codeSent(1);
    expect(second).not.toBe(first);
    await expect(
      verifyUserRegistrationOtp(email, second, USER, "9.9.9.9"),
    ).resolves.toBeUndefined();
  });

  it("claimed: two sends racing for an empty slot mail once, and the loser writes nothing", async () => {
    // The provider holds the first mail open, so when the second send arrives the slot is
    // claimed and the mail that owns it has not gone out yet.
    let release!: () => void;
    (sendEmail as jest.Mock).mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { release = () => resolve(true); }),
    );

    const first = sendOtp(email, "A", "tpl", USER, "1.2.3.4");
    await expect(sendOtp(email, "A", "tpl", USER, "5.6.7.8")).resolves.toBe(false);
    release();
    await expect(first).resolves.toBe(true);

    // One mail, one slot, one mailed marker: the loser mailed nothing and replaced nothing.
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(store.get(`otp:${USER}:${email}`)).toBe(codeSent(0));
    expect(mailedKeys()).toHaveLength(1);
  });

  it("mailed: a resend mails the code the owner already has instead of refusing it", async () => {
    await expect(sendOtp(email, "A", "tpl", USER, "1.2.3.4")).resolves.toBe(true);
    const first = codeSent(0);

    // The owner never received it: a spam filter, a mailbox they cannot open. The slot
    // used to refuse every resend for the code's whole life, so the only way out was for
    // someone to burn the code's allowance. The same code goes out again instead.
    await expect(sendOtp(email, "A", "tpl", USER, "1.2.3.4")).resolves.toBe(true);
    expect(codeSent(1)).toBe(first);
    expect(store.get(`otp:${USER}:${email}`)).toBe(first);

    // And the code the owner eventually reads still opens the account.
    await expect(
      verifyUserRegistrationOtp(email, first, USER, "9.9.9.9"),
    ).resolves.toBeUndefined();
  });

  it("mailed: a re-mail the provider refuses does not take the owner's code with it", async () => {
    await expect(sendOtp(email, "A", "tpl", USER, "1.2.3.4")).resolves.toBe(true);
    const first = codeSent(0);

    // The provider refuses the second mail. The slot holds the code the owner already has,
    // and this call did not write it, so it must not take it back - the release exists for
    // a claim that never became a mail, and a re-mail is not a claim.
    (sendEmail as jest.Mock).mockResolvedValueOnce(false);
    await expect(sendOtp(email, "A", "tpl", USER, "1.2.3.4")).rejects.toThrow(
      "Failed to send OTP email",
    );
    expect(store.get(`otp:${USER}:${email}`)).toBe(first);

    // And the code in the slot still opens the account.
    await expect(
      verifyUserRegistrationOtp(email, first, USER, "9.9.9.9"),
    ).resolves.toBeUndefined();
  });

  it("delivered: the code is consumed, cannot be used twice, and its counters go with it", async () => {
    await expect(sendOtp(email, "A", "tpl", USER, "1.2.3.4")).resolves.toBe(true);
    const code = codeSent(0);
    await expect(
      verifyUserRegistrationOtp(email, "000000", USER, "9.9.9.9"),
    ).rejects.toThrow("2 attempts remaining");

    await expect(
      verifyUserRegistrationOtp(email, code, USER, "9.9.9.9"),
    ).resolves.toBeUndefined();

    // The slot is gone, and so is every counter that hung off this code's generation.
    expect(store.has(`otp:${USER}:${email}`)).toBe(false);
    expect([...store.keys()].filter((k) => k.startsWith("otp_failed_attempts:"))).toHaveLength(0);
    await expect(
      verifyUserRegistrationOtp(email, code, USER, "9.9.9.9"),
    ).rejects.toThrow("Invalid or expired OTP");
  });

  it("locked: the code answers its allowance, stays open to its owner, and a send replaces it", async () => {
    await expect(sendOtp(email, "A", "tpl", USER, "1.2.3.4")).resolves.toBe(true);
    const code = codeSent(0);

    // Three wrong guesses across two addresses spend the code's allowance.
    await expect(
      verifyUserRegistrationOtp(email, "000000", USER, "1.2.3.4"),
    ).rejects.toThrow("2 attempts remaining");
    await expect(
      verifyUserRegistrationOtp(email, "000001", USER, "1.2.3.4"),
    ).rejects.toThrow("1 attempts remaining");
    await expect(
      verifyUserRegistrationOtp(email, "000002", USER, "7.7.7.7"),
    ).rejects.toThrow("still valid until it expires");

    // Locked is a state of the code, not a delete: it is still in its slot.
    expect(store.get(`otp:${USER}:${email}`)).toBe(code);

    // The address that spent the allowance carries the thirty-minute lock, and it is read
    // where a guess is judged now, so its next wrong guess is refused by the lock rather
    // than counted against a code it can no longer reach.
    await expect(
      verifyUserRegistrationOtp(email, "000003", USER, "7.7.7.7"),
    ).rejects.toThrow("after 30min");

    // A send replaces the locked code, and the replacement is what opens the account.
    await expect(sendOtp(email, "A", "tpl", USER, "8.8.8.8")).resolves.toBe(true);
    const replacement = codeSent(1);
    expect(replacement).not.toBe(code);
    await expect(
      verifyUserRegistrationOtp(email, replacement, USER, "9.9.9.9"),
    ).resolves.toBeUndefined();
  });

  it("one purpose's slot is not another's: a seller code cannot verify a user registration", async () => {
    await expect(sendOtp(email, "A", "seller-tpl", SELLER, "1.2.3.4")).resolves.toBe(true);
    const sellerCode = codeSent(0);

    // The user flow is not refused by the seller's live code, and mails its own.
    await expect(sendOtp(email, "A", "user-tpl", USER, "1.2.3.4")).resolves.toBe(true);
    const userCode = codeSent(1);
    expect(userCode).not.toBe(sellerCode);

    // Neither flow accepts the other's code.
    await expect(
      verifyUserRegistrationOtp(email, sellerCode, USER, "9.9.9.9"),
    ).rejects.toThrow("Incorrect OTP");
    await expect(
      verifyUserRegistrationOtp(email, userCode, SELLER, "9.9.9.9"),
    ).rejects.toThrow("Incorrect OTP");

    // Each flow's own code opens it.
    await expect(
      verifyUserRegistrationOtp(email, userCode, USER, "9.9.9.9"),
    ).resolves.toBeUndefined();
    await expect(
      verifyUserRegistrationOtp(email, sellerCode, SELLER, "9.9.9.9"),
    ).resolves.toBeUndefined();
  });
});
