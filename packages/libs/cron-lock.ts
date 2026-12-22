import { randomUUID } from "crypto";
import redis from "@packages/libs/redis";
import { createLogger } from "@packages/libs/logs/structured-logger";

const logger = createLogger("cron");

// Release only the claim this caller took. The value is a per-claim token, so
// the compare is exact: a run whose TTL expired mid-flight no longer owns the
// key, and an unconditional DEL there would clear the claim a later tick had
// taken - the same bug as a lease released by whoever finishes last.
export const RELEASE_IF_OURS = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0
`;

// Still ours? 1 or 0. Used where the lease guards work that must not run twice
// and that can outlast the TTL: a caller checks before the side effect, not after.
export const VERIFY_IF_OURS = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return 1
end
return 0
`;

// Write a value under the caller's own token, only while the caller still holds the key. The
// compare and the write are one step for the reason the release is: a caller that checks and then
// writes can be overtaken by its own expiry between the two calls, and its write would land on a
// lease a later caller holds - the window a set-under-our-token closes rather than narrows.
export const SET_IF_OURS = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  redis.call("set", KEYS[1], ARGV[2], "PX", ARGV[3])
  return 1
end
return 0
`;

// Push the expiry out, only while this caller still holds the key.
export const EXTEND_IF_OURS = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pexpire", KEYS[1], ARGV[2])
end
return 0
`;

export type Lease = {
  /** Give the lease back. Only clears it while this caller still holds it. */
  release: () => Promise<void>;
  /**
   * True while this caller still holds the lease. Throws when Redis cannot
   * answer - a caller that guards money treats that as "not ours" and stops,
   * because the safe direction is to do nothing rather than to act unguarded.
   */
  stillOurs: () => Promise<boolean>;
  /** Move the expiry out, only while this caller still holds it. False when it does not. */
  extend: (ttlMs: number) => Promise<boolean>;
  /**
   * Write `value` on the key under this caller's token, only while this caller still holds it, and
   * set the expiry to `ttlMs` **in milliseconds** - the unit the lease itself is taken with
   * (`PX`), not the seconds a marker may be expressed in at the call site. A caller holding seconds
   * multiplies before it gets here. The unit is a convention and the type does not enforce it: both
   * 86400 and 86400000 are numbers, so nothing here can tell them apart. What pins it is the case at
   * `case-decision.spec.ts` that asserts the argument this call passes ("86400000"), which reds if
   * the multiplication goes.
   *
   * False when the lease is no longer ours - expired or taken by another caller - in which case
   * nothing was written. One step rather than a check followed by a write, because a caller that
   * checks first can be overtaken by its own expiry between the two calls.
   *
   * A fail-open lease answers true, for the same reason it answers true to `stillOurs`: it never
   * held anything, and its caller has already decided that a Redis outage does not stop its work.
   * That is harmless for a breadcrumb and is not harmless for anything else - a caller that must not
   * write unguarded must not ask for a fail-open lease, because this member cannot tell it no.
   */
  setIfOurs: (value: string, ttlMs: number) => Promise<boolean>;
};

/**
 * Take a lease on `key` for `ttlMs`, or get null when someone else holds it.
 *
 * The TTL is the backstop for a process that dies holding the lease, not the
 * normal way the lease ends: `release()` is. Keep the TTL long enough to cover
 * a slow run, because a lease that expires while its run is still going lets a
 * second replica start the same work.
 *
 * `failOpen` decides what a Redis error means. A cron claim runs the job
 * anyway, because a duplicate run beats a silently skipped one. A claim that
 * guards money does not, and passes nothing: the error reaches the caller and
 * the work does not start.
 */
export async function claimLease(
  key: string,
  ttlMs: number,
  options: { failOpen?: boolean } = {},
): Promise<Lease | null> {
  const token = randomUUID();
  let got: string | null;
  try {
    got = await redis.set(key, token, "PX", ttlMs, "NX");
  } catch (error) {
    if (!options.failOpen) throw error;
    logger.warning(`lease '${key}' could not be taken (${error}); running anyway`);
    // Nothing was taken, so there is nothing to release - and releasing must
    // never clear a lease this caller does not hold. A fail-open lease answers
    // "ours" to both questions for the same reason: it never held anything, and
    // the caller has already decided a Redis outage does not stop this work.
    return {
      release: async () => undefined,
      stillOurs: async () => true,
      extend: async () => true,
      // Answers "ours" for the same reason the other two do: this lease never held anything, and the
      // caller has already decided that a Redis outage does not stop this work. A caller that must
      // not write unguarded does not ask for a fail-open lease.
      setIfOurs: async () => true,
    };
  }
  if (got !== "OK") return null;

  let released = false;
  return {
    stillOurs: async () => Number(await redis.eval(VERIFY_IF_OURS, 1, key, token)) === 1,
    extend: async (ttlMs: number) =>
      Number(await redis.eval(EXTEND_IF_OURS, 1, key, token, String(ttlMs))) === 1,
    setIfOurs: async (value: string, ttlMs: number) =>
      Number(await redis.eval(SET_IF_OURS, 1, key, token, value, String(ttlMs))) === 1,
    release: async () => {
      if (released) return;
      released = true;
      try {
        await redis.eval(RELEASE_IF_OURS, 1, key, token);
      } catch (error) {
        logger.warning(`lease '${key}' could not be released (${error}); it will expire`);
      }
    },
  };
}

/**
 * One replica runs each cron tick; the others see the claim and skip.
 *
 * Fail-open: with Redis down the job runs anyway - a duplicate run beats a
 * silently skipped job. That means the claim is a duplicate reducer, not a
 * guarantee; a job whose work must not happen twice needs its own per-row
 * guard (a status-guarded update, a stamp before the side effect), because
 * this claim cannot hold when Redis is the thing that is down.
 */
export const claimCronRun = (name: string, ttlMs: number): Promise<Lease | null> =>
  claimLease(`cron-lock:${name}`, ttlMs, { failOpen: true });

/**
 * Run `run` while holding the named cron claim, and give the claim back
 * whether the run finishes or throws. `ran: false` means another replica had
 * it and nothing ran here.
 *
 * This changes what the claim means: "one run at a time" rather than "one run
 * per interval". Every replica schedules its own tick, so a replica whose tick
 * lands seconds after another finished takes the released claim and runs the
 * same job again inside the same interval. That is harmless only when the work
 * is safe to repeat - so a job that adopts this needs a per-row guard (a
 * status-guarded update, a stamp before the side effect) rather than relying on
 * the claim to make its work happen once.
 */
export async function withCronClaim<T>(
  name: string,
  ttlMs: number,
  run: () => Promise<T>,
): Promise<{ ran: true; result: T } | { ran: false }> {
  const claim = await claimCronRun(name, ttlMs);
  if (!claim) return { ran: false };
  try {
    return { ran: true, result: await run() };
  } finally {
    await claim.release();
  }
}

/**
 * Whether this replica may run the tick. Kept for the job files that have not
 * moved to `withCronClaim` yet: it never gives the claim back, so the TTL is
 * the only thing that frees it and the TTL has to stay under the interval
 * until that job adopts the releasing form.
 *
 * @deprecated use `withCronClaim` (or `claimCronRun` where the run is not one
 * call), so the claim ends with the run instead of with its TTL.
 */
export async function acquireCronLock(
  name: string,
  ttlMs: number,
): Promise<boolean> {
  return (await claimCronRun(name, ttlMs)) !== null;
}
