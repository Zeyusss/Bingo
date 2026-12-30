import { ipKeyGenerator } from "express-rate-limit";

/**
 * The key a per-account limiter buckets on, from whichever account the guard populated.
 *
 * `isAuthenticated` puts the account on `req.user` for a buyer and on `req.seller` for a seller
 * (`isAuthenticated.ts:270-271`), so a key that reads `req.user?.id ?? ip` keys every seller on
 * their address. That is one bucket per carrier NAT: a seller meets a refusal produced by other
 * sellers' traffic, on their first call of the day, which is the exact case a per-account key
 * exists to prevent. It is also invisible in a test that signs in one seller at one address.
 *
 * The role is in the key and not only the id, because a user id and a seller id are ObjectIds in
 * the same format: `user-<id>` alone lets a buyer and a seller collide if the two ever share a
 * value. The prefix costs nothing and makes that impossible. The seller-service buckets already
 * wrote `seller:<id>`, and the two that also key a buyer wrote `user:<id>`, so they keep their exact
 * keys - the report-review limiter sits behind `isSeller`, so the buyer arm it gains is never
 * reached. The message delete is the one site whose keys move: its buyer arm wrote `user-<id>` and
 * now writes `user:<id>`, so that single bucket resets once when this lands. Nothing else resets.
 *
 * The address is the last resort, for a request that reached a limiter with no account on it. It
 * exists so the limiter cannot throw, not so it can bucket an anonymous caller: every route that
 * uses it runs behind a guard that refuses such a request first.
 */
export const accountRateLimitKey = (req: any): string => {
  const sellerId = req?.seller?.id;
  if (sellerId) return `seller:${sellerId}`;
  const userId = req?.user?.id;
  if (userId) return `user:${userId}`;
  return ipKeyGenerator(String(req?.ip ?? ""), 56);
};

export default accountRateLimitKey;
