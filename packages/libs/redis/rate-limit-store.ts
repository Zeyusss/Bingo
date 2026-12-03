import type { IncrementResponse, Store } from "express-rate-limit";
import redis from "@packages/libs/redis";
import { createLogger } from "@packages/libs/logs/structured-logger";

const logger = createLogger("rate-limit");

/**
 * Redis-backed fixed-window store for express-rate-limit. The default
 * in-memory store counts per process, so N replicas each allow the full
 * limit; one shared counter per key is what makes the limit real.
 *
 * Fail-open: when Redis is unreachable the request goes through (totalHits
 * 0). A broken rate limiter beats a broken site, and the error is logged.
 */
export class RedisRateLimitStore implements Store {
  private windowMs = 60_000;

  constructor(private readonly keyPrefix: string) {}

  init(options: { windowMs: number }): void {
    this.windowMs = options.windowMs;
  }

  private key(key: string): string {
    return `ratelimit:${this.keyPrefix}:${key}`;
  }

  async increment(key: string): Promise<IncrementResponse> {
    const redisKey = this.key(key);
    try {
      const totalHits = await redis.incr(redisKey);
      if (totalHits === 1) {
        await redis.pexpire(redisKey, this.windowMs);
      }
      let ttl = await redis.pttl(redisKey);
      if (ttl < 0) {
        // A key that lost its expiry (crash between INCR and PEXPIRE) would
        // otherwise block the client forever; restart its window.
        await redis.pexpire(redisKey, this.windowMs);
        ttl = this.windowMs;
      }
      return { totalHits, resetTime: new Date(Date.now() + ttl) };
    } catch (error) {
      logger.warning(`rate-limit store unreachable, allowing request: ${error}`);
      return { totalHits: 0, resetTime: new Date(Date.now() + this.windowMs) };
    }
  }

  async decrement(key: string): Promise<void> {
    try {
      await redis.decr(this.key(key));
    } catch {
      // Best effort only.
    }
  }

  async resetKey(key: string): Promise<void> {
    try {
      await redis.del(this.key(key));
    } catch {
      // Best effort only.
    }
  }
}
