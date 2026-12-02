import { NextFunction, Request, Response } from "express";
import redis from "@packages/libs/redis";

/**
 * Short-lived Redis cache for public, read-only product lists (home page and popular lists).
 * The cache key is the full URL plus a version number. Creating, updating, deleting or restoring
 * a product bumps the version, so old entries are never read again and simply expire.
 * If Redis is slow or down the request just goes to the database as before.
 */
const VERSION_KEY = "product-cache:version";
const REDIS_WAIT_MS = 300;

const withTimeout = <T>(promise: Promise<T>): Promise<T | null> =>
  Promise.race([
    promise,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), REDIS_WAIT_MS)),
  ]).catch(() => null);

export const cacheProductList =
  (ttlSeconds = 30) =>
  async (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "GET") return next();

    const version = (await withTimeout(redis.get(VERSION_KEY))) || "0";
    const key = `product-cache:${version}:${req.baseUrl}${req.url}`;
    const hit = await withTimeout(redis.get(key));

    if (hit) {
      try {
        return res.status(200).json(JSON.parse(hit));
      } catch {
        // bad cache entry, fall through to the real handler
      }
    }

    const sendJson = res.json.bind(res);
    res.json = (body: any) => {
      if (res.statusCode === 200) {
        withTimeout(redis.set(key, JSON.stringify(body), "EX", ttlSeconds));
      }
      return sendJson(body);
    };
    return next();
  };

/**
 * Put on product write routes. Clears the list cache after a successful change.
 * The version is bumped just before the response goes out, so a read right after
 * the write never sees the old list.
 */
export const clearProductListCache = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const sendJson = res.json.bind(res);
  res.json = (body: any) => {
    if (res.statusCode < 400) {
      withTimeout(redis.incr(VERSION_KEY));
    }
    return sendJson(body);
  };
  next();
};
