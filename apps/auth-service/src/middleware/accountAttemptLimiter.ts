import crypto from "crypto";
import { NextFunction, Request, Response } from "express";
import redis from "@packages/libs/redis";

// The per-IP limiters cap one address. They say nothing about an account: a
// thousand addresses each get their own allowance against the same email, so
// the per-IP limit only decides how wide an attack has to be, not how many
// guesses an account can take. This adds a counter per account on top of them.
//
// It is a delay, not a lock, on purpose. A hard lock keyed by email is a cheap
// targeted lockout: anyone who can guess an address could keep its owner out,
// which is the same trap the OTP throttles avoid by keying on the client
// address. A capped delay takes almost everything from an attacker and costs
// the real owner a minute.
const FREE_ATTEMPTS = 5;
const MAX_DELAY_SECONDS = 60;
const COUNTER_TTL_SECONDS = 15 * 60;

// The address never lands in a Redis key: keys show up in MONITOR, in dumps and
// in anyone's debugging, and a keyed email is a list of who tried to log in.
const accountKey = (email: string) =>
  crypto.createHash("sha256").update(email.trim().toLowerCase()).digest("hex");

const countKey = (key: string) => `login_fail:${key}`;
const delayKey = (key: string) => `login_delay:${key}`;

// 2s, 4s, 8s ... capped. At the cap one account accepts one guess a minute
// however many addresses the attacker has, and the owner waits a minute.
const delayFor = (failures: number) =>
  Math.min(2 ** Math.max(1, failures - FREE_ATTEMPTS), MAX_DELAY_SECONDS);

/**
 * Counts one failed login for this address and, past the free attempts, opens a
 * delay window for it. Called for addresses with no account as well, so the
 * window cannot be used to tell real accounts from invented ones. Never throws:
 * Redis being down must not take the login route with it.
 */
export const recordAccountFailure = async (email: unknown) => {
  if (typeof email !== "string" || !email.trim()) return;
  try {
    const key = accountKey(email);
    const failures = await redis.incr(countKey(key));
    if (failures === 1) {
      await redis.expire(countKey(key), COUNTER_TTL_SECONDS);
    }
    if (failures > FREE_ATTEMPTS) {
      await redis.set(delayKey(key), "1", "EX", delayFor(failures));
    }
  } catch {
    // No counter this time; the per-IP limiter still applies.
  }
};

/** A login that proved the password clears the counter. */
export const clearAccountFailures = async (email: unknown) => {
  if (typeof email !== "string" || !email.trim()) return;
  try {
    const key = accountKey(email);
    await redis.del(countKey(key), delayKey(key));
  } catch {
    // Nothing to clear if Redis is unreachable.
  }
};

/**
 * Refuses while this account is inside its delay window, before the password is
 * looked at, and answers the same way for accounts that do not exist.
 */
export const accountAttemptGate = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const email = (req.body as { email?: unknown } | undefined)?.email;
  if (typeof email !== "string" || !email.trim()) return next();
  try {
    const ttl = await redis.ttl(delayKey(accountKey(email)));
    if (ttl > 0) {
      res.setHeader("Retry-After", String(ttl));
      return res.status(429).json({
        status: "error",
        message:
          "Too many failed attempts for this account. Please wait before trying again.",
        retryAfter: ttl,
      });
    }
  } catch {
    // Fall through to the per-IP limiter and the password check.
  }
  return next();
};
