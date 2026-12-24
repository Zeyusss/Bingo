import { NextFunction, Request, Response } from "express";
import crypto from "crypto";
import { ValidationError } from "@packages/error-handler";
import redis from "@packages/libs/redis";
import { MARKETPLACE_TIME_ZONE } from "@packages/utils/day-window";
import { sendEmail } from "@packages/mail";
import prisma from "@packages/libs/prisma";
import { collisionIds, findByAddress, normaliseEmail } from "@packages/utils/email";

const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// 7 to 15 digits, optional leading +. The old pattern accepted a single digit.
export const phoneRegex = /^\+?[1-9]\d{6,14}$/;

// Egyptian mobile numbers (010, 011, 012, 015) are written locally with a
// leading 0, or without it. Both are stored as +20 followed by the 10 digits.
// Anything else must pass the strict international check unchanged.
// Returns the number to store, or null when it is not a phone number.
export const normalizePhone = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const v = value.trim();
  // 01012345678, 1012345678, +201012345678, 201012345678, and the typo
  // +2001012345678 (a 0 left in after the country code) are all the same number.
  const local = v.match(/^(?:\+?200?|0)?(1[0125]\d{8})$/);
  if (local) return "+20" + local[1];
  return phoneRegex.test(v) ? v : null;
};

// Every form the same number can already be stored in. Rows written before the
// Egyptian numbers were canonicalised kept the local 0-prefixed form, so a
// duplicate check that only looks for today's canonical form lets the same
// number register twice.
export const phoneVariants = (value: unknown): string[] => {
  const raw = typeof value === "string" ? value.trim() : "";
  const forms = new Set<string>();
  if (raw) forms.add(raw);
  const canonical = normalizePhone(value);
  if (!canonical) return [...forms];
  forms.add(canonical);
  forms.add(canonical.replace(/[^0-9]/g, ""));
  const egyptian = canonical.match(/^\+20(1[0125]\d{8})$/);
  if (egyptian) {
    // 01012345678, which older builds stored, and 1012345678 without either prefix.
    forms.add(`0${egyptian[1]}`);
    forms.add(egyptian[1]);
  }
  return [...forms];
};

// One password rule for sign up, reset and change: a string of 8 to 128
// characters with an uppercase letter, a lowercase letter and a number.
// (The cap also keeps a huge body from being fed to bcrypt.)
export const validatePasswordStrength = (password: unknown): void => {
  if (typeof password !== "string") {
    throw new ValidationError("Password must be text");
  }
  if (password.length < 8) {
    throw new ValidationError("Password must be at least 8 characters long");
  }
  if (password.length > 128) {
    throw new ValidationError("Password must be at most 128 characters long");
  }
  if (!/[A-Z]/.test(password)) {
    throw new ValidationError("Password must contain at least one uppercase letter");
  }
  if (!/[a-z]/.test(password)) {
    throw new ValidationError("Password must contain at least one lowercase letter");
  }
  if (!/[0-9]/.test(password)) {
    throw new ValidationError("Password must contain at least one number");
  }
};

export const validateRegistrationData = (
  data: any,
  userType: "user" | "seller",
) => {
  const { email, password, phone_number, phone, name, country } = data;
  if (
    !name ||
    !email ||
    !password ||
    (userType === "user" && !phone) ||
    (userType === "seller" && (!phone_number || !country))
  ) {
    throw new ValidationError("All fields are required");
  }

  if (!emailRegex.test(email)) {
    throw new ValidationError("Invalid email format");
  }

  validatePasswordStrength(password);

  if (userType === "user" && phone && normalizePhone(phone) === null) {
    throw new ValidationError("Invalid phone number format");
  }

  if (userType === "seller" && phone_number && normalizePhone(phone_number) === null) {
    throw new ValidationError("Invalid phone number format");
  }
};

// The purposes a code can be issued for. One slot per purpose, per address, and the
// purpose is part of the key - so the states below are states of one purpose's slot and
// never of "the address's code" in general.
//
// This used to be the bare string "register" for both registration flows, and the two
// flows share an address's slot: a seller's code sat in the same key a user registration
// reads, so the seller flow's send refused the user flow's send and the seller's code
// opened the user's registration. Naming the flow in the purpose is what makes the slot
// belong to one flow.
export const OTP_PURPOSE = {
  registerUser: "register:user",
  registerSeller: "register:seller",
  passwordReset: "password-reset",
} as const;

// The five states one purpose's slot can be in, and where each one lives:
//
//   expired    no key. The code's life ran out, or nothing was ever issued. A send claims.
//   claimed    the slot key, written with SET NX before the mail goes out. Nobody has the
//              code yet, so a second send refuses: replacing here would mail a second code
//              the first caller is already telling its user to expect.
//   mailed     the slot key plus a marker keyed by the code's generation. The provider
//              accepted the mail. A resend in this state re-mails the same code (see
//              sendOtp), which is the state that used to strand a person whose mail never
//              arrived: the slot was live, so every resend was refused for the code's whole
//              life, and only a guesser could end that.
//   delivered  the slot's DEL returned 1 in verify: the owner entered the code. Counters
//              for that generation are cleared and the code cannot be used again.
//   locked     the code answered its allowance or the judged ceiling. It stays in its slot
//              for its owner, a send replaces it, and the address that spent it carries a
//              thirty-minute guess lock.
//
// Nothing infers a state from "the key is there": claimed and mailed are both a live slot
// and differ only by the marker, which is why the marker exists.

// Throttle keys are scoped by purpose AND client address: keyed by email
// alone, two anonymous registration attempts with someone's address locked
// that person out of registration AND password reset for an hour - a cheap
// targeted lockout. With the scope and client ip in the key, an attacker's
// requests only ever throttle themselves, and the lock lasts minutes.
// Every builder here normalises the address, for the reason otpCodeKey's own comment gives about
// one spelling: a slot written under one spelling and read under another is a slot that does not
// exist. The cooldown in particular was silently not applying - a registration with a capital and
// a registration with lowercase wrote and read different keys - so the throttle that is supposed
// to stop a second mail went past. Normalising here rather than at the call sites is what closes
// the whole family: every write and every read of every OTP slot goes through these builders.
const otpKey = (name: string, scope: string, email: string, ip: string) =>
  `otp_${name}:${scope}:${normaliseEmail(email)}:${ip || "unknown"}`;

// The slot one live code lives in: one per purpose, per address. The write, the read
// and the failed-send delete all go through this builder. The template used to be
// spelled out at each of those three places, and a slot written under one spelling and
// cleared under another is a slot that outlives its code.
export const otpCodeKey = (scope: string, email: string) =>
  `otp:${scope}:${normaliseEmail(email)}`;

// Taking the slot back is only safe for the code this call wrote. The send used to delete
// whatever was in the slot, and by the time its mail came back the slot could hold a code
// another send had written and mailed to the owner: one caller's failed mail then
// destroyed a code the owner was holding, and the owner was told the code they had just
// received was invalid. The comparison and the delete are one command, so nothing can be
// written between them.
const RELEASE_SLOT_IF_OURS = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0
`;

// The slot's builder is called here too, so the write, the read and the delete all reach
// the slot through it, and a later edit cannot move one of the three to another spelling.
const releaseSlotIfOurs = async (
  scope: string,
  email: string,
  code: string,
): Promise<boolean> =>
  Number(await redis.eval(RELEASE_SLOT_IF_OURS, 1, otpCodeKey(scope, email), code)) === 1;

// The claimed -> mailed transition, keyed by the code's generation so the marker cannot
// describe a code other than the one it was written for. Its life is the code's own
// remaining life, taken from the slot when the mail is accepted.
const otpMailedKey = (scope: string, email: string, generation: string) =>
  `otp_mailed:${scope}:${normaliseEmail(email)}:${generation}`;

// The thirty-minute lock an address carries after it spends a code's allowance. Named for
// what it gates - guessing - because it used to be read only on the send path, where it
// could not stop a guess and only ever told a sender about "OTP requests".
const OTP_GUESS_LOCK_SECONDS = 1800;

const otpGuessLockKey = (scope: string, email: string, ip: string) =>
  `otp_guess_lock:${scope}:${normaliseEmail(email)}:${ip || "unknown"}`;

// How long a code stays usable, and therefore how long its slot is held.
const OTP_TTL_SECONDS = 300;

export const checkOtpRestrictions = async (
  email: string,
  scope = "default",
  ip = "",
) => {
  // An address that spent a code's allowance is still refused a new code for thirty
  // minutes: a fresh code is a fresh allowance of guesses. The sentence names the guesses,
  // because that is what the address did - the old one told a sender it had made too many
  // requests, which it had not.
  if (await redis.get(otpGuessLockKey(scope, email, ip))) {
    throw new ValidationError(
      "Too many incorrect attempts at a code from here. Please try again after 30min.",
    );
  }
  if (await redis.get(otpKey("spam_lock", scope, email, ip))) {
    throw new ValidationError(
      "You are sending OTP requests too frequently. Please try again in a few minutes.",
    );
  }
  if (await redis.get(otpKey("cooldown", scope, email, ip))) {
    throw new ValidationError(
      "You have already requested an OTP. Please wait for 1 minute before requesting again.",
    );
  }
};

export const trackOtpRequests = async (
  email: string,
  scope = "default",
  ip = "",
) => {
  const otpRequestKey = otpKey("request_count", scope, email, ip);
  // INCR is atomic, so parallel requests cannot all slip under the limit.
  const otpRequests = await redis.incr(otpRequestKey);
  if (otpRequests === 1) {
    await redis.expire(otpRequestKey, 3600);
  }
  if (otpRequests > 2) {
    await redis.set(otpKey("spam_lock", scope, email, ip), "locked", "EX", 600);
    throw new ValidationError(
      "You have reached the maximum number of OTP requests. Please try again in a few minutes.",
    );
  }
};

// How many wrong guesses one code is counted against in total, from any address. Reaching
// it refuses the guess, and this used to be the number that deleted the code: the counter
// behind it carries no address, so the guesses that reached it could come from as many
// addresses as the per-caller allowance below allows, and the person holding the code paid
// for every one of them. The code stays where its owner can still enter it, because the
// comparison runs before every counter.
const MAX_OTP_ATTEMPTS = 3;

// One address may not spend a code's whole allowance. After this many wrong guesses
// from the same address it is refused before the code's own count moves, so a single
// caller cannot clear a code however many times it asks, and the refusal costs the
// code nothing. A correct guess is never refused by this: the limit bounds wrong
// guesses, so someone who mistyped twice can still enter the code they were sent.
const MAX_WRONG_ATTEMPTS_PER_CALLER = 2;

// How many guesses one code answers in total, from any number of addresses, before it
// stops answering anyone but the person holding it. The per-address allowance bounds what
// one caller can try and the shared count bounds what any caller can add to; neither
// bounds the total, because addresses are cheap and the send routes are unauthenticated,
// so a live code was a guess surface that grew with the number of addresses an attacker
// had. This is that total: twenty against a six-digit code is one chance in fifty
// thousand, and a code lives five minutes, so the surface stops growing.
//
// Refusal, never a delete, and the comparison still runs first: a guess past the ceiling
// is refused, and the person holding the code is accepted on the guess that matches
// however many came before it.
export const MAX_JUDGED_GUESSES_PER_CODE = 20;

const sameCode = (a: string, b: string) => {
  const hash = (value: string) =>
    crypto.createHash("sha256").update(String(value)).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
};

// A code's generation, named by the code itself and not by the address or the clock.
// Both attempt counters hang off it, so a code issued after this one starts at zero
// attempts however long the counters for the old one live: the delete of a cleared
// code cannot be followed by a fresh one that inherits the count and dies on its
// first wrong guess.
const otpGeneration = (code: string) =>
  crypto.createHash("sha256").update(String(code)).digest("hex").slice(0, 16);

const otpFailedAttemptsKey = (
  scope: string,
  email: string,
  generation: string,
) => `otp_failed_attempts:${scope}:${normaliseEmail(email)}:${generation}`;

// This one deliberately does NOT carry the generation, and its window is longer than a
// code's life. SP 800-63B, Sec. 3.1.3.2: "Generating a new authentication secret SHALL
// NOT reset the failed authentication count" - an address that could clear its own count
// by forcing a resend would get a fresh allowance per code, and the send routes are
// unauthenticated, so forcing one costs it a send from its own bucket and nothing else.
const otpCallerAttemptsKey = (scope: string, email: string, ip: string) =>
  `otp_caller_attempts:${scope}:${normaliseEmail(email)}:${ip || "unknown"}`;

// Every guess one code answers, from everywhere, and the addresses that made them. Both
// hang off the code's generation and expire with the slot, so the ceiling below is per
// code and cannot be inherited by the code that replaces it.
const otpJudgedGuessesKey = (scope: string, email: string, generation: string) =>
  `otp_judged_guesses:${scope}:${email}:${generation}`;

const otpGuessersKey = (scope: string, email: string, generation: string) =>
  `otp_guessers:${scope}:${email}:${generation}`;

// A code that has answered its whole allowance is exhausted, not gone. It stays in its
// slot for whoever holds it, and this marker is what tells a send that the slot may be
// replaced: without it the slot reads as live and the send is refused, which is the
// lockout an unauthenticated caller could re-arm every cycle. Its life is the code's own
// remaining life, so it cannot outlive the code it describes.
const otpExhaustedKey = (scope: string, email: string, generation: string) =>
  `otp_exhausted:${scope}:${email}:${generation}`;

// How long one address's wrong guesses are remembered. Longer than a code lives, so a
// resend does not hand the same address a new allowance.
const CALLER_GUESS_WINDOW_SECONDS = 900;

export const verifyUserRegistrationOtp = async (
  email: string,
  otp: string,
  scope = "default",
  ip = "",
) => {
  // One code per purpose. A single `otp:<email>` key meant a password-reset
  // code could be replayed at the registration endpoint, creating a seller
  // account on someone else's email. The same builder writes it, so the read
  // here and the write in sendOtp cannot drift apart.
  const otpStoreKey = otpCodeKey(scope, email);
  const cachedOtp = await redis.get(otpStoreKey);
  if (!cachedOtp) {
    throw new ValidationError("Invalid or expired OTP");
  }

  // A correct code is accepted whatever this address has typed before. Counting the
  // guess before comparing it, as this used to, is what let a wrong guess from one
  // address move the shared count toward the cap, and what would refuse a code its
  // owner holds because they had been careless.
  if (sameCode(cachedOtp, String(otp ?? ""))) {
    // DEL tells us whether this request is the one that used the code.
    const used = await redis.del(otpStoreKey);
    const generation = otpGeneration(cachedOtp);
    await redis.del(otpFailedAttemptsKey(scope, email, generation));
    await redis.del(otpCallerAttemptsKey(scope, email, ip));
    await redis.del(otpJudgedGuessesKey(scope, email, generation));
    await redis.del(otpGuessersKey(scope, email, generation));
    if (used === 0) {
      throw new ValidationError("Invalid or expired OTP");
    }
    return;
  }

  // The lock the cap writes, read here as well as on the send path. It used to be read
  // only where a code is requested, so the thirty minutes an address earned by spending a
  // code's allowance never stopped it guessing at the next code - it only refused that
  // address a new code, which is a different sentence about a different act. It sits
  // after the comparison above, so the person holding the code is never refused by it.
  if (await redis.get(otpGuessLockKey(scope, email, ip))) {
    throw new ValidationError(
      "Too many incorrect attempts at a code from here. Please try again after 30min.",
    );
  }

  // The code's own count hangs off the code's generation and expires with the slot, so
  // a code issued after this one starts at zero attempts. The address's allowance is
  // deliberately the other way round, for the reason given at otpCallerAttemptsKey.
  const generation = otpGeneration(cachedOtp);
  // A code that is still in flight to its owner is not a code anyone can guess at. The send
  // path writes the slot before the provider call (SET NX, then sendEmail), so between those
  // two moments the slot holds a live code its owner has not been given - and every guess
  // judged against it spends the shared allowance below, which the owner then receives
  // already partly used. The marker is the state: absent means claimed, and a claimed code
  // answers no guess.
  //
  // Answered as an invalid code rather than with a sentence of its own: a caller that could
  // tell "not mailed yet" from "wrong guess" would learn when a send is in flight for an
  // address it does not own. The owner is unaffected either way - the comparison above
  // accepts the code whether or not the marker is there, so a marker that failed to write
  // cannot lock anyone out of their own code.
  if (!(await redis.get(otpMailedKey(scope, email, generation)))) {
    throw new ValidationError("Invalid or expired OTP");
  }

  const failedAttemptsKey = otpFailedAttemptsKey(scope, email, generation);
  const callerAttemptsKey = otpCallerAttemptsKey(scope, email, ip);
  // The code's own count lives as long as the code; the address's allowance spans
  // resends. sendOtp is the only writer of this slot and every claim carries EX 300, so
  // this read is the code's remaining life; the floor of one second only bites in the
  // race where the slot went between the read and here, and in that race the code it
  // counts is already gone.
  const counterTtl = Math.max(await redis.ttl(otpStoreKey), 1);

  // Every guess this code answers, from everywhere, counted before any allowance below
  // decides anything: this is the outer bound on guessing, and the comparison above has
  // already accepted a correct code. The ceiling refuses; it never deletes the code, so
  // the person holding it is not left without one.
  const judgedKey = otpJudgedGuessesKey(scope, email, generation);
  const guessersKey = otpGuessersKey(scope, email, generation);
  const judged = await redis.incr(judgedKey);
  // The addresses are recorded only while the code still answers a guess, so the set's
  // membership is bounded by the same constant that bounds judging. The write used to sit
  // above the ceiling check, which made every refused guess past the ceiling a new member:
  // the set grew one entry per request for the code's whole life, nothing ever removed
  // one, and the only thing limiting it was the route limiter, which answers a different
  // question. One member per judged guess is all the width reading needs, and the count
  // that crosses the ceiling is the last one recorded - its address is part of how wide
  // the guessing got. Past that the code is exhausted, the width cannot change, and
  // nothing is written. The INCR is atomic, so however many requests arrive at once, at
  // most MAX_JUDGED_GUESSES_PER_CODE + 1 of them reach this write for one code.
  if (judged <= MAX_JUDGED_GUESSES_PER_CODE + 1) {
    await redis.sadd(guessersKey, ip || "unknown");
  }
  if (judged === 1) {
    await redis.expire(judgedKey, counterTtl);
    await redis.expire(guessersKey, counterTtl);
  }
  if (judged > MAX_JUDGED_GUESSES_PER_CODE) {
    // One line per code, not one per guess: the ceiling is crossed once, and every guess
    // after it would say the same thing. The address count is what an abuse read needs,
    // because it is the difference between one caller mistyping and a spread of them.
    if (judged === MAX_JUDGED_GUESSES_PER_CODE + 1) {
      const addresses = await redis.scard(guessersKey);
      console.warn(
        `[auth-service] OTP guess ceiling reached: scope=${scope} code_generation=${generation} judged_guesses=${judged} addresses=${addresses}`,
      );
    }
    // Nobody may answer this code any more, so its owner has to be able to replace it.
    await redis.set(otpExhaustedKey(scope, email, generation), "1", "EX", counterTtl);
    throw new ValidationError(
      "Too many incorrect attempts at this code. The code that was sent to you is still valid until it expires.",
    );
  }

  // This address's own allowance first: a caller that has spent it is refused here,
  // before the code's count moves, so it never reaches the cap below. The attempt is
  // counted before it is judged, so a burst of parallel guesses from one address
  // cannot all slip under it.
  const callerAttempts = await redis.incr(callerAttemptsKey);
  if (callerAttempts === 1) {
    await redis.expire(callerAttemptsKey, CALLER_GUESS_WINDOW_SECONDS);
  }
  if (callerAttempts > MAX_WRONG_ATTEMPTS_PER_CALLER) {
    throw new ValidationError(
      "Too many incorrect attempts at this code from here. Enter the code that was sent to you.",
    );
  }

  // Then the code's own count, which is what a code can never exceed from anywhere:
  // attempts are counted per purpose too, so guessing at a registration code must not
  // burn the victim's live password-reset code.
  const attempts = await redis.incr(failedAttemptsKey);
  if (attempts === 1) {
    await redis.expire(failedAttemptsKey, counterTtl);
  }
  if (attempts >= MAX_OTP_ATTEMPTS) {
    // The code's allowance is spent, so no further guess is judged against it - but the
    // code itself stays. The delete that used to sit here is what let a caller who knows
    // an address destroy the code that person was holding: this counter carries no
    // address, so two wrong guesses from one address inside its own allowance and one
    // from another were enough to run it, and the owner then had no code to enter. The
    // cap stops guessing; it does not take the code away.
    //
    // The lock is still written, and it is keyed by the guesser's own address, so it
    // throttles that caller's own requests and never the owner's.
    await redis.set(otpGuessLockKey(scope, email, ip), "locked", "EX", OTP_GUESS_LOCK_SECONDS);
    // Exhausted, not deleted. The marker is what lets the owner's next send replace this
    // code: without it the slot would read as live and the send would be refused, which
    // is the lockout this is fixing.
    await redis.set(otpExhaustedKey(scope, email, generation), "1", "EX", counterTtl);
    throw new ValidationError(
      "Too many incorrect attempts at this code. The code that was sent to you is still valid until it expires.",
    );
  }
  throw new ValidationError(
    `Incorrect OTP. ${MAX_OTP_ATTEMPTS - attempts} attempts remaining.`,
  );
};

// True when a code for this purpose was mailed. Three things can happen to the slot, and
// each one is a state named at the top of this file rather than a key that happens to be
// there:
//
//   expired (or nothing)  the slot is claimed with SET NX and a fresh code is mailed.
//   claimed               the slot holds a code whose mail is still in flight. Nothing is
//                         mailed and nothing is written: replacing it here would mail a
//                         second code while the first caller is telling its user to expect
//                         the one it has not sent yet. Answers false.
//   mailed                the slot holds a code the provider accepted. The SAME code is
//                         mailed again. A person whose mail never arrived used to be
//                         stranded for the code's whole life - the slot was live, so every
//                         resend was refused, and only a guesser could end that. Re-mailing
//                         the code that is already there adds no surface: a caller who knows
//                         an address can only make the owner receive another copy of the
//                         code the owner already has, and the caller's own budget bounds how
//                         often.
//   locked                the code answered its allowance. It is replaced, because the owner
//                         must never be stranded on a code an unauthenticated caller spent.
//
// A send that fails does not answer false - it takes back the slot it wrote and throws, so
// a failure and a refusal leave this function by different doors. It takes back only a slot
// this call wrote: a failed re-mail must not delete the code the owner is holding.
export const sendOtp = async (
  email: string,
  name: string,
  template: string,
  scope = "default",
  ip = "",
): Promise<boolean> => {
  const freshCode = crypto.randomInt(100000, 1000000).toString();
  // The code this call will mail. It is the fresh one unless the slot already holds a
  // mailed code, in which case the owner gets that code again.
  let otp = freshCode;
  // Whether this call wrote the slot. Only a slot this call wrote may be taken back by a
  // failed send below.
  let wroteSlot = false;
  const otpStoreKey = otpCodeKey(scope, email);
  // Claim the slot before the mail goes out, and only while it is empty. Every
  // route that sends a code here is unauthenticated, and the budget in front of
  // them is keyed by the caller's address, so a caller who knows an address can
  // spend its own allowance into that address's slot: a plain write let them
  // replace the code its owner was about to enter with one they cannot read.
  // SET NX settles the claim in one round trip, so two sends racing for an empty
  // slot cannot both go on to mail a code.
  const claimed = await redis.set(
    otpStoreKey,
    freshCode,
    "EX",
    OTP_TTL_SECONDS,
    "NX",
  );
  wroteSlot = !!claimed;
  if (!claimed) {
    // The slot holds a code. If that code has answered its whole allowance it is
    // exhausted and this send replaces it, because the owner must never be stranded on a
    // code an unauthenticated caller spent. A live code is still refused, and answering
    // differently would say which addresses are holding one, so the caller is answered
    // exactly as a send answers and no second mail goes out.
    //
    // The marker goes first and its delete is the claim: only one caller can take it, so
    // only one of two racing sends replaces the code. Between that delete and the write
    // below the slot holds the old code with no marker, which reads as live - and that
    // window is safe rather than absent: the old code's count is already at its ceiling,
    // so the next wrong guess re-marks it exhausted instead of moving anything, and a
    // correct guess in it is the owner using the code they were sent. Marker-last would
    // be the trap, because a write that lands and a delete that fails leaves a fresh live
    // code marked exhausted, which is the lockout itself.
    const held = await redis.get(otpStoreKey);
    if (!held) return false;
    const heldGeneration = otpGeneration(held);
    const replaced = await redis.del(otpExhaustedKey(scope, email, heldGeneration));
    if (replaced) {
      await redis.set(otpStoreKey, freshCode, "EX", OTP_TTL_SECONDS);
      wroteSlot = true;
    } else {
      // Not locked, so the slot holds a code that was claimed. If its mail has gone out,
      // this is the state a person who never received it is stuck in, and the same code
      // goes out again. If the mail has not gone out yet, the first caller still owns the
      // transition and this one mails nothing.
      if (!(await redis.get(otpMailedKey(scope, email, heldGeneration)))) return false;
      otp = held;
    }
  }
  let sent = false;
  try {
    sent = await sendEmail(normaliseEmail(email), "Your OTP Code", template, { otp, name });
  } finally {
    // The slot is written before the send, so a send that does not go through has
    // to take it back: a slot holding a code nobody received refuses its owner a
    // new one for the code's whole lifetime, which is worse than the replacement
    // this prevents. It runs in `finally` so the throw below, and a throw from the
    // mail provider, both clear it first - and it takes back only the code this call
    // wrote, because by now the slot may hold a code a later send has written and
    // mailed to the owner.
    if (!sent && wroteSlot) await releaseSlotIfOurs(scope, email, otp);
  }
  if (!sent) {
    throw new ValidationError(
      "Failed to send OTP email. Please try again later.",
    );
  }
  // The claimed -> mailed transition, recorded for the code that was actually mailed and
  // for as long as that code has left. Without it a live slot reads as claimed and a
  // resend is refused, which is the stranding this fixes.
  const slotTtl = Math.max(await redis.ttl(otpStoreKey), 1);
  await redis.set(otpMailedKey(scope, email, otpGeneration(otp)), "1", "EX", slotTtl);
  // Same scoped key checkOtpRestrictions reads, or the resend cooldown is dead.
  // Set only on a send that happened: a refused or failed one mailed nothing, and
  // spending the caller's cooldown for it would slow its next real attempt without
  // a mail behind it.
  await redis.set(otpKey("cooldown", scope, email, ip), "true", "EX", 60);
  return true;
};

// A password change is the moment an account takeover becomes visible, so the
// account owner hears about it even when they did not ask for it: the email is
// the only signal a locked-out owner gets. Best effort, because a mail failure
// must not undo a password that was already changed.
export const sendPasswordChangedEmail = async (
  email: string,
  name: string,
  accountType: "user" | "seller",
) => {
  try {
    const sent = await sendEmail(email, "Your Bingo password was changed", "password-changed", {
      name: name || "there",
      accountType: accountType === "seller" ? "seller" : "customer",
      // The marketplace's zone, imported rather than spelled, and the note beside it derived from the
      // same constant. A literal "(Cairo time)" next to a zone read from the constant is a second name
      // for the zone: move the constant and the sentence prints the new zone's time under the old
      // zone's name, which is the drift this cut exists to stop. For Africa/Cairo the note still reads
      // "(Cairo time)" and the sentence is byte-identical.
      changedAt:
        new Date().toLocaleString("en-GB", { timeZone: MARKETPLACE_TIME_ZONE }) +
        ` (${MARKETPLACE_TIME_ZONE.split("/").pop()!.replace(/_/g, " ")} time)`,
    });
    if (!sent) {
      console.error(`Password changed for ${accountType} ${email} but the confirmation email was not sent.`);
    }
  } catch (error) {
    console.error(`Password changed for ${accountType} ${email} but the confirmation email failed:`, error);
  }
};

export const handleForgetPassword = async (
  req: any,
  res: any,
  next: NextFunction,
  userType: "user" | "seller",
) => {
  try {
    const { email } = req.body;
    if (!email) {
      throw new ValidationError("Email is required");
    }
    // Case-insensitive, or a stranded row is told "if an account exists" and never gets a code -
    // and the spelling that misses it is the ordinary lowercase one.
    const match = await findByAddress<any>(
      {
        byNormalised: async (value) =>
          userType === "user"
            ? await prisma.users.findMany({ where: { emailNormalised: value }, take: 2 })
            : await prisma.sellers.findMany({ where: { emailNormalised: value }, take: 2 }),
        byStoredEmail: async (forms) =>
          userType === "user"
            ? await prisma.users.findMany({ where: { email: { in: forms } }, take: 2 })
            : await prisma.sellers.findMany({ where: { email: { in: forms } }, take: 2 }),
      },
      email,
    );
    if (match.kind === "many") {
      // Two rows for one address: a code would open whichever of them this code chose to write
      // for, so none is sent. The person hears the same sentence as everyone else, and the ids
      // go to the log.
      console.error(
        `handleForgetPassword(${userType}): ${match.rows.length} rows match one address (ids: ${collisionIds(match.rows)}); no code sent`,
      );
      return res.status(200).json({
        status: "success",
        message:
          "If an account exists for this email, a code has been sent. Please check your inbox.",
      });
    }
    const user = match.kind === "one" ? match.row : null;
    // One answer either way, so the response cannot reveal whether the
    // email has an account.
    const sentMessage = "If an account exists for this email, a code has been sent. Please check your inbox.";
    if (!user) {
      return res.status(200).json({ status: "success", message: sentMessage });
    }
    await checkOtpRestrictions(email, OTP_PURPOSE.passwordReset, req.ip);
    await trackOtpRequests(email, OTP_PURPOSE.passwordReset, req.ip);
    await sendOtp(
      email,
      user.name,
      userType === "user"
        ? "forgot-password-user-mail"
        : "forgot-password-seller-mail",
      OTP_PURPOSE.passwordReset,
      req.ip,
    );
    res.status(200).json({
      status: "success",
      message: sentMessage,
    });
  } catch (error) {
    return next(error);
  }
};

const RESET_ALLOWED_TTL_SECONDS = 600; // 10 minutes

export const getResetAllowedKey = (
  userType: "user" | "seller",
  email: string,
) => `reset_allowed:${userType}:${normaliseEmail(email)}`;

export const grantPasswordReset = async (
  userType: "user" | "seller",
  email: string,
) => {
  await redis.set(
    getResetAllowedKey(userType, email),
    "1",
    "EX",
    RESET_ALLOWED_TTL_SECONDS,
  );
};

export const isPasswordResetAllowed = async (
  userType: "user" | "seller",
  email: string,
) => !!(await redis.get(getResetAllowedKey(userType, email)));

export const consumePasswordResetGrant = async (
  userType: "user" | "seller",
  email: string,
) => {
  await redis.del(getResetAllowedKey(userType, email));
};

export const verifyForgetPasswordOtp = async (
  req: Request,
  res: Response,
  next: NextFunction,
  userType: "user" | "seller",
) => {
  try {
    const { email, otp } = req.body;
    if (!email || !otp) {
      throw new ValidationError("Email and OTP are required");
    }
    await verifyUserRegistrationOtp(email, otp, OTP_PURPOSE.passwordReset, req.ip);
    await grantPasswordReset(userType, email);
    res.status(200).json({
      status: "success",
      message: "OTP verified successfully",
    });
  } catch (error) {
    return next(error);
  }
};
