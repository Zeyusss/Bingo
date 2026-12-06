import { RedisRateLimitStore } from "@packages/libs/redis/rate-limit-store";
import { ipKeyGenerator } from "express-rate-limit";

/**
 * The writes a signed-in buyer or seller makes to their own record, and the
 * bucket each one counts on (row 328).
 *
 * One store prefix per class of write rather than one per route. The four
 * address routes write the same rows, so a loop that alternates between them is
 * one loop and should spend one allowance; the avatar routes get a prefix of
 * their own for the opposite reason, so a burst of image uploads cannot spend
 * the profile budget.
 *
 * Every key is the account. These routes all sit behind an identity guard, so
 * the account is what identifies the caller: two buyers behind one carrier NAT
 * must not share an allowance, and one account must not get a fresh allowance by
 * changing network. The address fallback exists only so the key cannot throw on
 * a request the guard let through without an account - ipKeyGenerator(undefined)
 * throws inside express-rate-limit, and a 500 on a profile write is worse than a
 * shared bucket for a request that should never arrive.
 */
const accountKey = (req: any): string =>
  `account:${req.user?.id ?? req.seller?.id ?? ipKeyGenerator(String(req.ip ?? ""), 56)}`;

/**
 * What each bucket is for, and why its ceiling is the number it is. `store` is
 * the Redis prefix; `max` is requests a minute per account.
 */
export const ACCOUNT_WRITE_BUCKETS = {
  // Address book: add, delete, edit, set-default. Four routes, one bucket.
  // Sixty a minute is the ceiling the buyer order reads already carry (row 26)
  // and it is far past a person - an address is added or edited a handful of
  // times a year. It bounds a client loop that writes a row per request.
  addresses: { store: "auth-address-write", max: 60, what: "address changes" },
  // Following and unfollowing a shop. A person follows a shop once; a loop here
  // writes a follow row and a counter per request.
  follows: { store: "auth-follow-write", max: 60, what: "follow changes" },
  // Profile fields and phone number. One bucket for both because they are the
  // same record, and a loop over one is a loop over the other.
  profile: { store: "auth-profile-write", max: 60, what: "profile changes" },
  // Avatar: update-profile-picture and upload-user-image. Ten a minute, because
  // each of these stores an image rather than a column, so the work per request
  // is orders of magnitude above the three buckets above.
  avatar: { store: "auth-avatar-write", max: 10, what: "image uploads" },
  // Creating a shop. Three a minute: an account has one shop, so a second call
  // in the same minute is an error path or a loop, never a person.
  shop: { store: "auth-shop-create", max: 3, what: "shop creations" },
  // Minting a Stripe onboarding link. Five a minute: every call asks Stripe for
  // a link, so the ceiling protects their budget as much as this service's.
  stripeLink: { store: "auth-stripe-link", max: 5, what: "Stripe link requests" },
} as const;

export type AccountWriteBucket = keyof typeof ACCOUNT_WRITE_BUCKETS;

/**
 * The options for one bucket. The registration calls `rateLimit()` with these
 * inline, so the limiter is built where the route is registered: a limiter
 * constructed here and exported as a middleware is the shape CodeQL does not
 * follow across a module boundary, and these routes are here to be seen as well
 * as counted.
 */
export const accountWriteLimit = (bucket: AccountWriteBucket) => {
  const { store, max, what } = ACCOUNT_WRITE_BUCKETS[bucket];
  return {
    windowMs: 60 * 1000,
    max,
    store: new RedisRateLimitStore(store),
    keyGenerator: accountKey,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      message: `Too many ${what}. Please wait a minute and try again.`,
    },
  };
};
