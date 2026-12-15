import type { Request, Response } from "express";
import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import { RedisRateLimitStore } from "@packages/libs/redis/rate-limit-store";

// One write allowance per acting ACCOUNT, shared across replicas and routes.
//
// Which account is the caller's: on the thirty-two admin chains the actor is the operator, and
// `isAdmin` has already put them on `req.user`, so the bucket is `admin-<operator id>`. Four
// chains are the exception and are named so a reader is not surprised by them - the
// user-notification writes (mark one read, mark all read, delete one, delete all read), where
// the actor is the customer whose notifications they are. There the bucket is that buyer's
// account, which is deliberate: the volume worth bounding on a customer's own notification
// writes is the buyer's, and keying those on the address would put back the defect this key
// exists to remove, one buyer behind a carrier NAT exhausting the allowance for everyone else
// on it. The `admin-` prefix names the limiter and its store, not the role of the caller.
//
// The key was the client address until the row filed from #1809 moved it here, and two
// things were wrong with that key. A forged page could not spend an admin's allowance
// from another machine - the bucket it spent was the attacker's own address - so the
// protection existed only when the page ran on the admin's own network. And it locked
// out people who had done nothing: sixty forged writes from one address, or one busy
// operator, denied every admin behind that NAT for the rest of the minute. Keying on
// the account fixes both, and it matches the read limiter in this mount
// (`admin-chat-read`), which has always keyed on the account.
//
// The order is a precondition, not a detail: this limiter runs after the identity and
// CSRF guards on every write - scripts/check-route-guards.js enforces that - so a
// forged request is refused before anything is counted. Account keying without that
// order would let a forged request from any machine spend the allowance of the admin
// it targets, which is worse than the address key it replaces.
//
// What this gives up, stated because it is real: an address no longer has one shared
// ceiling across every admin and every route on it. Admin accounts are few enough that
// the per-account bound names the total, and the gateway's own backstop still bounds
// the address. On the four notification chains the same trade runs the other way for one
// buyer: the bound moved from the client address to the buyer's account, which is a
// loosening per address and a tightening per buyer.
//
// The address fallback is not decoration. isAdmin puts the operator on `req.user`
// before this runs, so an authenticated admin always keys on the account; the fallback
// is what a request that somehow reaches the limiter without one gets, and it is the
// key the whole limiter used before this change, so the behaviour there is unchanged.
export const adminWriteKey = (req: Request) => {
  const account = (req as any).user?.id ?? (req as any).admin?.id;
  if (account) return `admin-${String(account)}`;
  return ipKeyGenerator(req.ip || req.socket.remoteAddress || "anonymous");
};

export const createAdminWriteLimiter = (max = 60) => rateLimit({
  windowMs: 60_000,
  max,
  store: new RedisRateLimitStore("admin-writes"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: adminWriteKey,
  handler: (_req: Request, res: Response) => {
    res.set("Retry-After", "60");
    res.status(429).json({ status: "error", message: "Too many changes. Please try again in a minute.", code: "rate_limited" });
  },
});
export const adminWriteLimiter = createAdminWriteLimiter();
