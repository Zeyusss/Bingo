import { NextFunction, Request, Response } from "express";
import crypto from "crypto";
import { ValidationError } from "@packages/error-handler";
import redis from "@packages/libs/redis";
import { sendEmail } from "@packages/mail";
import prisma from "@packages/libs/prisma";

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

// Throttle keys are scoped by purpose AND client address: keyed by email
// alone, two anonymous registration attempts with someone's address locked
// that person out of registration AND password reset for an hour - a cheap
// targeted lockout. With the scope and client ip in the key, an attacker's
// requests only ever throttle themselves, and the lock lasts minutes.
const otpKey = (name: string, scope: string, email: string, ip: string) =>
  `otp_${name}:${scope}:${email}:${ip || "unknown"}`;

export const checkOtpRestrictions = async (
  email: string,
  scope = "default",
  ip = "",
) => {
  if (await redis.get(otpKey("lock", scope, email, ip))) {
    throw new ValidationError(
      "You have reached the maximum number of OTP requests. Please try again after 30min.",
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

const MAX_OTP_ATTEMPTS = 3;

const sameCode = (a: string, b: string) => {
  const hash = (value: string) =>
    crypto.createHash("sha256").update(String(value)).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
};

export const verifyUserRegistrationOtp = async (
  email: string,
  otp: string,
  scope = "default",
  ip = "",
) => {
  // One code per purpose. A single `otp:<email>` key meant a password-reset
  // code could be replayed at the registration endpoint, creating a seller
  // account on someone else's email.
  const otpStoreKey = `otp:${scope}:${email}`;
  const cachedOtp = await redis.get(otpStoreKey);
  if (!cachedOtp) {
    throw new ValidationError("Invalid or expired OTP");
  }

  // Count the try first, so a burst of parallel guesses is still limited.
  // Attempts are counted per purpose too: guessing at a registration code
  // must not burn the victim's live password-reset code.
  const failedAttemptsKey = `otp_failed_attempts:${scope}:${email}`;
  const attempts = await redis.incr(failedAttemptsKey);
  if (attempts === 1) {
    await redis.expire(failedAttemptsKey, 300);
  }

  if (!sameCode(cachedOtp, String(otp ?? ""))) {
    if (attempts >= MAX_OTP_ATTEMPTS) {
      // Lock the SAME scoped key checkOtpRestrictions reads, so requesting a
      // fresh code is blocked for 30 minutes after three wrong guesses.
      await redis.set(otpKey("lock", scope, email, ip), "locked", "EX", 1800);
      await redis.del(otpStoreKey);
      throw new ValidationError(
        "You have exceeded the maximum number of OTP attempts. Please try again after 30 minutes.",
      );
    }
    throw new ValidationError(
      `Incorrect OTP. ${MAX_OTP_ATTEMPTS - attempts} attempts remaining.`,
    );
  }

  // DEL tells us whether this request is the one that used the code.
  const used = await redis.del(otpStoreKey);
  await redis.del(failedAttemptsKey);
  if (used === 0) {
    throw new ValidationError("Invalid or expired OTP");
  }
};

export const sendOtp = async (
  email: string,
  name: string,
  template: string,
  scope = "default",
  ip = "",
) => {
  const otp = crypto.randomInt(100000, 1000000).toString();
  const sent = await sendEmail(email, "Your OTP Code", template, { otp, name });
  if (!sent) {
    throw new ValidationError(
      "Failed to send OTP email. Please try again later.",
    );
  }
  await redis.set(`otp:${scope}:${email}`, otp, "EX", 300);
  // Same scoped key checkOtpRestrictions reads, or the resend cooldown is dead.
  await redis.set(otpKey("cooldown", scope, email, ip), "true", "EX", 60);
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
      changedAt: new Date().toLocaleString("en-GB", { timeZone: "Africa/Cairo" }) + " (Cairo time)",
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
    const user =
      userType === "user"
        ? await prisma.users.findUnique({ where: { email } })
        : await prisma.sellers.findUnique({ where: { email } });
    // One answer either way, so the response cannot reveal whether the
    // email has an account.
    const sentMessage = "If an account exists for this email, a code has been sent. Please check your inbox.";
    if (!user) {
      return res.status(200).json({ status: "success", message: sentMessage });
    }
    await checkOtpRestrictions(email, "password-reset", req.ip);
    await trackOtpRequests(email, "password-reset", req.ip);
    await sendOtp(
      email,
      user.name,
      userType === "user"
        ? "forgot-password-user-mail"
        : "forgot-password-seller-mail",
      "password-reset",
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
) => `reset_allowed:${userType}:${email.toLowerCase()}`;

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
    await verifyUserRegistrationOtp(email, otp, "password-reset", req.ip);
    await grantPasswordReset(userType, email);
    res.status(200).json({
      status: "success",
      message: "OTP verified successfully",
    });
  } catch (error) {
    return next(error);
  }
};
