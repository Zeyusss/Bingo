import redis from "@packages/libs/redis";
import { createLogger } from "@packages/libs/logs/structured-logger";

const logger = createLogger("cron");

/**
 * One replica runs each cron tick; the others see the lock and skip. The
 * lock expires on its own (shorter than the job's interval), so a crashed
 * run never blocks the next tick. Fail-open: with Redis down the job runs
 * anyway - a duplicate run beats a silently skipped job.
 */
export async function acquireCronLock(
  name: string,
  ttlMs: number,
): Promise<boolean> {
  try {
    const got = await redis.set(`cron-lock:${name}`, "1", "PX", ttlMs, "NX");
    return got === "OK";
  } catch (error) {
    logger.warning(
      `cron lock '${name}' could not be taken (${error}); running anyway`,
    );
    return true;
  }
}
