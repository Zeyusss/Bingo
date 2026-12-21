#!/usr/bin/env node
// Route guard contract: every handler carries the guard its path and method
// imply, and every route that is deliberately reachable without a session says
// so here, once, with a reason.
//
// The check is static: it reads the route files the way a reviewer would and
// compares each registration's middleware chain against the rules below. It
// exists because the gateway forwards /admin and /order unauthenticated
// (apps/api-gateway/src/main.ts:349-352), so the route table is the only thing
// standing between a client and an operator's data - and a handler registered
// without its guard looks exactly like one registered with it until someone
// reads that line.
//
// It fails closed. Anything this reader cannot follow - a route file nobody
// mounted, an app-level registration in a service main, a `router.route()`
// chain, a path that is not a literal - is a violation rather than a line
// quietly left out, because a checker that skips what it does not understand
// reports "ok" on exactly the route that needed checking.
//
// Run it directly (`node scripts/check-route-guards.js`) or through
// tests/unit/route-guards.spec.ts, which CI runs with `npm run test:unit`.
//
// Adding a route that is genuinely public: add it to ALLOWED with a reason. If
// its reason says a guard still applies (a buyer route on the seller mount is
// guarded by hasUserAccount), say so in its `guard` field too, and the entry
// stops waiving anything the moment that guard is gone.
//
// Removing a route: delete its entry, or the "every entry matches a route" check
// fails - an allowlist entry for a path nobody serves is a hole waiting for a
// future route to land on it.

const fs = require("node:fs");
const path = require("node:path");
const { stripComments } = require("./lib/strip-comments");

const ROOT = path.resolve(__dirname, "..");

// Where each route file is mounted, as the path a client calls through the
// gateway. Mirrors apps/api-gateway/src/main.ts plus each service's own main.ts.
const MOUNT = {
  "apps/auth-service/src/routes/auth.routes.ts": "/api",
  "apps/product-service/src/routes/product.routes.ts": "/product/api",
  "apps/product-service/src/routes/cart.routes.ts": "/product/api/cart",
  "apps/product-service/src/routes/wishlist.routes.ts": "/product/api/wishlist",
  "apps/product-service/src/routes/abandoned-cart.routes.ts": "/product/api/abandoned-cart",
  "apps/seller-service/src/routes/seller.routes.ts": "/seller/api",
  "apps/order-service/src/routes/order.routes.ts": "/order/api",
  "apps/admin-service/src/routes/admin.routes.ts": "/admin/api",
  "apps/admin-service/src/routes/cron-jobs.routes.ts": "/admin/api/cron-jobs",
  "apps/admin-service/src/routes/slider.routes.ts": "/admin/api/sliders",
  "apps/chatting-service/src/routes/chat.routes.ts": "/chatting/api",
  "apps/recommendation-service/src/routes/recommendation.routes.ts": "/recommendation/api",
  "apps/blog-service/src/routes/blog.routes.ts": "/blogs",
};

// Registrations made on the app rather than a router. Only the order-service
// webhook is an API endpoint; the "/" probes and the swagger mounts are not part
// of the route contract and are left out on purpose.
const APP_LEVEL = [{ file: "apps/order-service/src/main.ts", prefix: "/order" }];

// App-level registrations that are not API routes, whatever service they are in:
// a liveness probe, a swagger document, a "this service is up" banner. Anything
// else registered on the app is a route and has to be declared above, because a
// route registered on the app is not in any router and nothing else reads it.
const NON_API_APP_PATHS = [
  { test: /^\/$/, why: "the service's own banner, not an API route" },
  { test: /^\/docs(-json)?$/, why: "the swagger UI and its document" },
  { test: /^\/(gateway-)?health$/, why: "a liveness probe" },
  { test: /^\/api$/, why: "logger-service's banner" },
];

// The identity guards. A route "carries" a guard when the name appears in its
// middleware chain, including a `router.use(...)` registered above it in its
// file.
const GUARDS = {
  isAuthenticated: "auth",
  isAuthenticatedFresh: "auth+fresh",
  isAdmin: "admin",
  isSeller: "seller",
  isVerifiedSeller: "seller+verified",
  isUser: "user",
  hasUserAccount: "user-account",
};

// Middleware that is not an identity guard: limiters, caches, audit rows.
const NON_GUARD =
  /(RateLimiter|Limiter|limit|rateLimit|cache|Cache|auditRoute|plainBodyFields|bodyParser|swaggerUi|accountAttemptGate|Csrf)/;

// Markers a route mounts to widen one named rule, never an identity guard: they
// decide nothing about who the caller is, they tell a guard further down that this
// particular route asked for something. Listed rather than folded into the regex
// above so a reader sees every one of them by name.
//   allowClosedAccountOrderReads  row 26: lets isAuthenticated treat a soft-deleted
//                                 buyer as an identity on the two order reads, and
//                                 nowhere else.
//   expressRateLimit              row 334: express-rate-limit's named export. It
//                                 belongs here rather than in the regex above
//                                 because that regex is an unanchored substring
//                                 test: a `[Rr]ateLimit` alternative would also
//                                 accept a name that merely contains it, such as
//                                 `rateLimitBypass`, and pass a route that carries
//                                 no limiter at all. An exact name cannot.
const NON_GUARD_NAMES = new Set([
  "allowClosedAccountOrderReads",
  "expressRateLimit",
  // row 289: the per-handler origin check a GET that writes carries. A helper,
  // never an identity guard: it says where the request came from, not who sent it.
  "requireBrowserOrigin",
  // row 299: express's cookie parser, mounted on the one recommendation route that
  // reads a session. A parser, never a guard: it makes req.cookies readable and
  // decides nothing about who sent the request.
  "cookieParser",
  // The seller's password re-entry check on the payout destination writes
  // (packages/middleware/requireRecentReauth.ts). It is not an identity guard: the
  // session has already been established by isAuthenticated and isSeller, and this
  // decides only whether that session re-entered the password recently enough to
  // move where the money goes. It refuses on its own (403 REAUTH_REQUIRED, or 503
  // when the marker cannot be read), so a route carrying it without a session guard
  // is still a route with no session guard, which the mount and path rules catch.
  "requireRecentReauth",
  // The same check where the route asks in its own words (requireRecentReauthSaying, the
  // seller's delivery step: it starts the shop's payout but changes no destination, so the
  // destination sentence would name an action the seller is not taking). A factory that
  // returns the helper above, not a second guard.
  "requireRecentReauthSaying",
  // The admin half of that check (packages/middleware/requireRecentAdminMfa.ts), on the six
  // admin routes that move money. Same reasoning: the session is established by
  // isAuthenticated and isAdmin, and this decides only whether that session entered an
  // authenticator code recently enough. It refuses on its own (403 REAUTH_REQUIRED, 503
  // REAUTH_UNAVAILABLE), so a route carrying it with no session guard is still a route with
  // no session guard, and the mount and path rules catch that.
  "requireRecentAdminMfa",
]);

// A rate limiter, by name. Anchored at the end of the identifier, unlike the
// NON_GUARD regex above: `adminWriteLimiter` and `rateLimit` are limiters,
// `rateLimitBypass` is not. The regex above answers "is this something other than
// an identity guard", which is a different question, and an unanchored `limit`
// alternative there is why this rule keeps its own matcher instead of reusing it.
//
// What this can see: a middleware on the registration whose name has a limiter
// shape. What it cannot: the ceiling, the store, the key, or whether the limiter
// ever refuses anything. A limiter built with `max: 0`, or one backed by a
// MemoryStore behind three replicas, passes this exactly as a real one does.
//
// Because middlewareNames() cuts each argument at its first bracket, a wrapped
// limiter is named by its wrapper: `rateLimit(accountWriteLimit("shop"))` arrives
// as `rateLimit`. So this rule proves a limiter-shaped wrapper is on the route,
// and nothing more - `rateLimit(anything())` reads the same here. What proves a
// route refuses is a spec that drives it and asserts the 429, which is why
// tests/unit/auth-write-limits.spec.ts exists next to this rule.
const LIMITER_NAME = /(?:Limiter|RateLimiter|RateLimit|rateLimit|expressRateLimit)$/;

// The name on a mount line, which is a different question from the name of a
// route's middleware: the api group mounts a limiter off a map, so
// `apiRouteLimiters.product` is a limiter whose last segment says nothing about
// it. The object a dotted name hangs off is what has to say it is one, and a
// plural map (`...Limiters`) is one.
//
// What this cannot see, and does not claim to: a limiter built inline on the
// mount line (`app.use("/x", createApiRouteLimiter("x"), ...)`), one reached
// through brackets (`apiRouteLimiters["product"]`), one spread in from an array,
// or a head that is lowercase and does not end in a name this test knows. None of
// those exists in main.ts today, and a mount written that way is reported with no
// limiter at all - which fails closed, since a mount with no limiter cannot cover
// an exemption.
const LIMITER_MOUNT_NAME = /(?:Limiter|Limiters|RateLimiter|RateLimit|rateLimit|expressRateLimit)$/;
const isLimiterOnMount = (name) => LIMITER_MOUNT_NAME.test(name.split(".")[0]);

// The local factories that build a limiter, by exact name, for the case where one
// is mounted directly instead of being wrapped. `accountWriteLimit` returns the
// options object rather than a middleware, so it cannot be mounted as it stands;
// naming it here is a guard for the next person who changes that, so the route
// they add is read as limited rather than reported as unguarded.
const LIMITER_FACTORIES = new Set([
  "accountWriteLimit",
  "createRateLimiter",
  "createAdminWriteLimiter",
  "refreshLimiterOptions",
]);

// What makes a limiter-shaped name a limiter: it is bound to something that builds one.
// Two bindings count - a local `const x = rateLimit({...})` (or one of the factories this
// file knows), and an import from a module whose path says it builds limiters. The name
// alone does not, and that is the point: `const noLimiter = (_req, _res, next) => next()`
// is shaped like a limiter, limits nothing, and passed every rule below while it counted
// as one. A name that is a claim and not the thing it claims is reported by rule 6a.
const LIMITER_FACTORY_CALL =
  /^(?:rateLimit|expressRateLimit|createRateLimiter|createAdminWriteLimiter|create[A-Za-z]*Limiter)$/;
//
// Known false positive, and the shape it takes: a limiter imported from a module whose path
// does not say limiter - `import { writeLimiter } from "../middleware/guards"` - is bound to a
// real limiter and is still reported by rule 6a and by missing-limiter, because this reads the
// module's path rather than what the module exports. No route in the tree does it today. The
// remedy is to name the module for what it holds (`rateLimiters.ts`), or to extend the import
// arm to recognise a limiter-shaped export from a module that also exports a limiter factory.
// A register entry is the wrong fix: LIMITER_BEFORE_GUARD is about position, and this is about
// binding.
const LIMITER_MODULE = /(?:^|\/)[^"']*(?:limiter|rate-?limit)/i;
const limiterBindingCache = new Map();

// A name bound to a chooser rather than to a factory: an arrow that picks between two real
// limiters by role. It limits - through one of two buckets - so it counts as a limiter, and
// the entry says which two, so the check verifies the claim instead of trusting the name.
const LIMITER_CHOOSERS = [
  {
    name: "caseReadRateLimiter",
    chooses: ["caseAdminReadRateLimiter", "caseBuyerReadRateLimiter"],
    reason:
      "apps/order-service/src/routes/order.routes.ts: one bucket for an admin reading the case and one for the buyer who owns it, chosen on the caller's role. The route is limited either way; the choice is which allowance it spends.",
  },
];

function limiterBindings(root, file) {
  const key = `${root}::${file}`;
  const cached = limiterBindingCache.get(key);
  if (cached) return cached;
  const names = new Set();
  let src = "";
  try {
    src = stripForFile(file, fs.readFileSync(path.join(root, file), "utf8"));
  } catch {
    src = "";
  }
  for (const m of src.matchAll(/(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (LIMITER_FACTORY_CALL.test(m[2]) || LIMITER_FACTORIES.has(m[2])) names.add(m[1]);
  }
  for (const m of src.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)) {
    if (!LIMITER_MODULE.test(m[2])) continue;
    for (const part of m[1].split(",")) {
      const piece = part.trim().split(/\s+as\s+/);
      const local = (piece[1] || piece[0] || "").trim();
      if (/^[A-Za-z_$][\w$]*$/.test(local)) names.add(local);
    }
  }
  for (const chooser of LIMITER_CHOOSERS) {
    if (!chooser.chooses.every((half) => names.has(half))) continue;
    if (new RegExp(`const\\s+${chooser.name}\\s*(?::[^=]+)?=`).test(src)) names.add(chooser.name);
  }
  limiterBindingCache.set(key, names);
  return names;
}

// `bound` is the binding index for the route's file. Rules that read real routes pass it,
// so a name bound to nothing does not count as a limiter; the call with no index answers
// the narrower question "is this limiter-shaped", which is what the spec's direct calls ask.
const carriesLimiter = (route, bound = null) =>
  (route.middleware ?? []).some((name) => {
    const base = name.split("(")[0].trim();
    if (!(LIMITER_NAME.test(base) || LIMITER_FACTORIES.has(base))) return false;
    if (!bound) return true;
    return LIMITER_FACTORIES.has(base) || LIMITER_FACTORY_CALL.test(base) || bound.has(base);
  });

// Limiters that run in front of the route's identity guard. A limiter there cannot see the
// account the guard sets - the guard has not run yet - so its key is the client address by
// construction, which is sometimes the right design and is never something to arrive at by
// accident. Each name is here with the reason the address is the right key, in the
// limiter's own words where it has them; a new one in front of a guard is a violation
// until it is registered, and an entry whose limiter no longer runs there is stale.
//
// This does not claim any limiter is account-keyed. The key lives behind a helper in
// another file (adminWriteKey, accountKey, perIpAndRoute, ADMIN_CASE_LIMIT.key), and a
// checker that guessed at it would be making a claim it cannot read.
const LIMITER_BEFORE_GUARD = [
  {
    name: "blogAuthenticatedRateLimiter",
    reason:
      'The limiter\'s own comment: "Per-user would be the better key, but the limiter is the first handler on every route on purpose, so it counts unauthenticated hits too - moving it behind the auth guard would put it behind the thing it protects." (apps/blog-service/src/middleware/rateLimiter.ts.) One address is one bucket for the service, deliberately.',
  },
  // The seven inline limiters below have no name to register: the limiter is the object on the
  // registration, so the registration is what the entry names. Each is the address bucket of a
  // two-bucket door - the address in front of the guards, the account behind them - which is why
  // the entry is by route rather than by name.
  {
    method: "POST",
    path: "/order/api/seller/help-requests/:id/answer",
    reason:
      "The address bucket of a two-bucket door: the one in front of the guards counts the address, which is the only thing there is to count before anyone is authenticated, and the one behind the role guard counts the account with the CSRF check between them.",
  },
  {
    method: "POST",
    path: "/order/api/admin/seller-withdrawals/:id/verify-account",
    reason:
      "Its own bucket because it is its own action - an admin checking three accounts before approving one must not eat the decision route's clicks - and it runs in front of the guards, keyed on the address, because a limiter behind the auth guard is behind the thing it protects and the analysis that decides whether a route is rate-limited only counts a limiter in front of the authorization it guards.",
  },
  {
    method: "POST",
    path: "/order/api/seller/close-uncollected-cod/:orderId",
    reason:
      "The address bucket of the close-cash door: it bounds unauthenticated load on a route about to read an order for whoever asks, and it is the limiter the static analysis needs to see ahead of the authorization check. The account bucket behind the role guard reads req.user, and in front of the guard it would be this same address bucket.",
  },
  {
    method: "POST",
    path: "/order/api/admin-close-uncollected-cod/:orderId",
    reason:
      "The admin half of the close-cash door, the same two buckets the seller route carries: address in front of the guards, account behind the role check, with the CSRF check between them.",
  },
  {
    method: "GET",
    path: "/order/api/admin-reconciliation-work-items",
    reason:
      "The reconciliation door's address bucket: in front of the guards it bounds unauthenticated load on a read of the queue, and the account bucket behind the role guard reads req.user.",
  },
  {
    method: "POST",
    path: "/order/api/admin-reconciliation-work-items/:id/take",
    reason:
      "The reconciliation door's address bucket on the take route: in front of the guards it bounds unauthenticated load, and the account bucket sits behind the role guard and the CSRF check.",
  },
  {
    method: "POST",
    path: "/order/api/admin-reconciliation-work-items/:id/decide",
    reason:
      "The reconciliation door's address bucket on the decide route: in front of the guards it bounds unauthenticated load, and the account bucket sits behind the role guard and the CSRF check.",
  },
  {
    name: "changePasswordLimiter",
    position: "before-role",
    reason:
      'The limiter\'s own comment: "Keyed on the account, whichever kind it is: a seller token has no req.user, so without req.seller the seller route would fall back to the address and five tries per seller would become five per network." It sits after isAuthenticatedFresh and before isSeller, and the account is already there: isAuthenticated sets req.seller for a seller token (packages/middleware/isAuthenticated.ts:262), so req.user?.id ?? req.seller?.id resolves to the account on all three routes. The role guard only checks the role the session already carries.',
  },
  {
    name: "reviewWriteRateLimiter",
    reason:
      "The three review writes share one counter, so the delete-then-create pair that changes a review spends one allowance rather than two (apps/product-service/src/middleware/rateLimiter.ts), and it sits first so a script that never authenticates is counted on the route it is aiming at. The product-service limiter keys on the client address by construction (ipKeyGenerator over req.ip).",
  },
];

// The writes a GET must not make quietly: a row created, changed or removed, or a
// cache key set or dropped. Selects are not in here - a GET that only reads is
// what a GET is for.
// `auditAdminAction` is in here by name because the write it makes is a row
// insert one call away from the handler that calls it: admin-service's chat view
// reads messages and records the read, and the prisma call is inside the helper.
// A reader that only looked at the handler body would pass that route.
//
// This is a tripwire over the shapes it knows, not a proof that a GET cannot
// write. `prisma.$transaction` is here because the repo uses it (the cancel path)
// and the callback writes through `tx`, which no plain `prisma.x.update` match
// would see. The Redis arm covers the commands this repo actually uses rather
// than the whole API, and a command it does not list passes. When a new shape
// appears, add it here and add the probe case with it.
const WRITES_ON_A_READ =
  /\b(?:prisma\.(?:[A-Za-z_$][\w$]*\.)?(?:create|createMany|update|updateMany|upsert|delete|deleteMany)\s*\(|prisma\.\$transaction\s*\(|redis\.(?:set|setex|psetex|setnx|mset|del|unlink|incr|decr|incrby|decrby|expire|pexpire|hset|hmset|hsetnx|hdel|hincrby|lpush|rpush|lpop|rpop|sadd|srem|zadd|zrem|zincrby)\s*\(|auditAdminAction\s*\()/;

// What a read that has to be bounded looks like: a handler that reaches the
// database or the cache for a row it is about to return. Selects only - the writes
// are WRITES_ON_A_READ's business above. This is a tripwire over the shapes the
// repository uses (`prisma.<model>.<read>`, `$queryRaw`, `redis.get`), not a proof
// that a handler does no work: a read that goes through a service helper the reader
// cannot follow simply does not match here, which is the same limit the write
// tripwire has and the reason the baseline exists.
const READS_THE_DATABASE =
  /\b(?:prisma\.(?:[A-Za-z_$][\w$]*\.)?(?:findUnique|findUniqueOrThrow|findFirst|findFirstOrThrow|findMany|count|aggregate|groupBy)\s*\(|prisma\.\$queryRaw|prisma\.\$queryRawUnsafe|redis\.(?:get|mget|hget|hgetall|lrange|smembers|zrange)\s*\()/;


// Routes a client may reach with no session at all, each with the reason it is
// safe. A route here still has to answer for itself: this list is the register of
// decisions, not an exemption from review.
//
// Every entry names a `basis`, and the checker verifies what the basis can
// prove. The reason is documentation only: it waives nothing by itself.
//   no-session     no `guard`; only the routes in NO_SESSION_ROUTES (sign-up, sign-in, reset, session plumbing).
//   signed-webhook POST, no `guard`: a provider's signed delivery.
//   public-read    GET, no `guard`: a storefront read of published rows.
//   signed-link    GET, no `guard`: a link whose own token is the credential.
//                  public-read and signed-link are the same shape to the checker
//                  (GET, no guard); they differ only in what a reader is told.
//                  Nothing here verifies that a read is public or a token signed.
//   signed-link-write
//                  POST, no `guard`: the confirm form behind such a link. The
//                  page was reached with the token in its URL and the form posts
//                  that token back, so there is no session and no cookie - a
//                  double-submit check would have nothing to compare. What makes
//                  this more than a label is the proof: the handler has to verify
//                  the token before the write, in that order.
//   guarded        needs `guard`, and that guard must be on the route. It waives
//                  only the mount and path rules; the guard stands in for them.
// A basis never waives the unknown-middleware rule, and a `guarded` entry whose
// guard is only a session (auth, auth+fresh) may not name a role in its reason,
// because a session check does not refuse the other role.
const BASES = {
  "no-session": { methods: ["POST"], guard: false },
  "signed-webhook": { methods: ["POST"], guard: false },
  "public-read": { methods: ["GET"], guard: false },
  "signed-link": { methods: ["GET"], guard: false },
  "signed-link-write": { methods: ["POST"], guard: false },
  guarded: { methods: null, guard: true },
};
// What a valid ALLOWED entry is allowed to waive, by exact rule id.
//
// An entry answers one question - "this route carries no identity guard, and
// here is why that is safe" - so it waives the identity rules that ask it and
// nothing else. Before this map existed the entry short-circuited every rule
// below it, and the keeper measured what that covered by deletion: eight rule
// ids went quiet behind one valid entry, five of them the CSRF family. A seller
// route with userCsrf swapped for sellerCsrf, or with the check after the
// controller, passed the run while the entry existed and failed without it.
//
// The CSRF family is deliberately absent from every basis: no entry may waive
// it. A write that carries no cookie to ride says so in CSRF_NO_COOKIE_WRITES,
// which is the register that rule reads, and that register is now the only way
// past it.
const IDENTITY_RULES = ["mount-guard", "path-guard", "unguarded-route"];
const BASIS_WAIVERS = {
  "no-session": IDENTITY_RULES,
  "signed-webhook": IDENTITY_RULES,
  "public-read": IDENTITY_RULES,
  "signed-link": IDENTITY_RULES,
  "signed-link-write": IDENTITY_RULES,
  // The BASES comment is the spec: "guarded needs `guard`, and that guard must
  // be on the route. It waives only the mount and path rules; the guard stands
  // in for them." So it waives those two and not unguarded-route. That is a
  // no-op on the tree this landed against - the twelve `guarded` entries are
  // buyer routes on the seller and admin mounts, and all twelve raise mount-guard
  // and none raises unguarded-route - but a route that lost its guard and kept
  // its entry now fails, which is what the entry's own sentence says should
  // happen.
  guarded: ["mount-guard", "path-guard"],
};

// The only routes a no-session entry may name: sign-up, sign-in, password reset
// and session plumbing, where the caller has no session by definition. A write
// that is merely unguarded is not on this list, so deleting a guard from a buyer
// write and listing it here does not pass; adding a route here is a change to
// the checker and gets read as one.
const NO_SESSION_ROUTES = new Set([
  "POST /api/user-registration",
  "POST /api/verify-user",
  "POST /api/login-user",
  "POST /api/seller-registration",
  "POST /api/verify-seller",
  "POST /api/login-seller",
  "POST /api/login-admin",
  // The admin second factor's four pre-session routes: they run on the challenge cookie
  // the password step leaves behind, and a session by definition does not exist yet.
  "POST /api/admin-mfa/verify",
  "POST /api/admin-mfa/recovery",
  "POST /api/admin-mfa/enrol/start",
  "POST /api/admin-mfa/enrol/confirm",
  "POST /api/forget-password-user",
  "POST /api/verify-password-user",
  "POST /api/reset-password-user",
  "POST /api/forget-password-seller",
  "POST /api/verify-password-seller",
  "POST /api/reset-password-seller",
  "POST /api/refresh-token",
  "POST /api/logout-user",
  "POST /api/logout-seller",
]);
const SESSION_ONLY_GUARDS = ["auth", "auth+fresh"];

// Row 297: a route that reads the auth cookies and changes something has to carry
// a double-submit CSRF check as well as its guard. The guard answers "who is
// this", not "did this browser mean to send it": a Lax cookie still rides a
// sibling-subdomain or COOKIE_SAME_SITE=none request. The names are the three
// scoped checks auth.routes.ts builds (userCsrf, sellerCsrf, anyCsrf); a route
// renamed or added without one fails here rather than shipping the gap quietly.
// The no-session routes are exempt because there is no cookie to ride yet - but
// refresh and both logouts read the cookies with no guard, so they are not.
// Row 299: which route files this rule reads. It grows with the mounts - one
// file per service PR, added in the same commit that mounts that service's
// writes - so main is green at every step and coverage only ever increases. A
// service is not listed before it is mounted: a rule that is red for work not yet
// done either blocks everyone else or gets an allowlist, and an allowlist of
// services still to be done is a to-do list nobody closes once the row is marked
// done. The last service to land leaves every cookie-reading write in the repo
// read by this rule, with nothing exempt.
const CSRF_SCOPED_FILES = [
  "apps/auth-service/src/routes/auth.routes.ts",
  "apps/blog-service/src/routes/blog.routes.ts",
  "apps/seller-service/src/routes/seller.routes.ts",
  "apps/admin-service/src/routes/admin.routes.ts",
  "apps/chatting-service/src/routes/chat.routes.ts",
  "apps/order-service/src/routes/order.routes.ts",
  "apps/product-service/src/routes/product.routes.ts",
  "apps/product-service/src/routes/cart.routes.ts",
  "apps/product-service/src/routes/wishlist.routes.ts",
  "apps/product-service/src/routes/abandoned-cart.routes.ts",
  // Row 1031: absent while its one route was a GET, which is outside
  // CSRF_WRITE_METHODS. The route became a POST - the handler rewrites the caller's
  // cached picks - so its writes are read here rather than exempted below, because
  // the route carries userCsrf and an exemption would say it carries none.
  "apps/recommendation-service/src/routes/recommendation.routes.ts",
];

// Row 485: the register above is a list of files this rule reads, and a write in
// a file that is not on it used to be skipped in silence - the file mounted, the
// route shipped, and the run stayed green. The register grows one service at a
// time, so the gap was always a file somebody had not added yet, and nothing said
// so. A write in an unlisted file now fails the run: either the file joins the
// register and its writes are read, or the exact route is recorded below as one
// no browser session reaches.
const CSRF_WRITE_METHODS = ["POST", "PUT", "PATCH", "DELETE"];

// Writes that carry no cookie to ride, by exact route, with the reason. Both
// rules read it: a write in a file outside the register, and a write in a file
// inside it that has no session to check. An entry that stops matching a write
// fails the run, so this cannot outlive the thing it describes.
const CSRF_NO_COOKIE_WRITES = new Map([
  [
    "POST /order/api/create-order",
    "the Stripe webhook: createOrder authenticates it with stripe-signature over the raw body, and it is mounted before checkInternalToken, so no browser session reaches it",
  ],
  [
    "POST /product/api/abandoned-cart/unsubscribe-by-link",
    "the unsubscribe confirm form (row 1691): the page is reached from an email link and posts the link's own signed token back, so no session and no cookie ride it and a double-submit check would have nothing to compare. The token in the form body is the credential, and the signed-link-write proof in ALLOWED requires it to be verified before the write",
  ],
]);

// The writes this rule cannot see.
const unscopedWrites = (routes, scoped = CSRF_SCOPED_FILES, exempt = CSRF_NO_COOKIE_WRITES) => {
  const violations = [];
  for (const route of routes) {
    if (!CSRF_WRITE_METHODS.includes(route.method)) continue;
    if (scoped.includes(route.file)) continue;
    const labelled = `${route.method} ${route.path}`;
    if (exempt.has(labelled)) continue;
    violations.push({
      rule: "csrf-unscoped-write",
      route,
      message: `${labelled} is a write in ${route.file}, which is not in CSRF_SCOPED_FILES, so no CSRF rule reads it; add the file to the register, or record in CSRF_NO_COOKIE_WRITES why this write carries no cookie to ride`,
    });
  }
  return violations;
};

// And the exemptions that no longer describe a write.
const deadCsrfExemptions = (routes, exempt = CSRF_NO_COOKIE_WRITES) => {
  const seen = new Set(
    routes.filter((r) => CSRF_WRITE_METHODS.includes(r.method)).map((r) => `${r.method} ${r.path}`),
  );
  return [...exempt.keys()]
    .filter((labelled) => !seen.has(labelled))
    .map((labelled) => ({
      rule: "dead-csrf-exemption",
      route: { file: "CSRF_NO_COOKIE_WRITES", line: 0, method: "", path: "" },
      message: `${labelled} is exempt from the CSRF rules but no write matches it; delete the entry`,
    }));
};

// The checks that actually verify something, by exact name.
const CSRF_CHECKS = ["userCsrf", "sellerCsrf", "adminCsrf", "anyCsrf"];

// Every rule above credits a NAME. That is one step short of what this checker is
// claimed to prove: a file can keep the name and throw the check away -
// `const userCsrf = (_req, _res, next) => next()` - and every rule above still passes,
// because none of them reads the binding. The money review on #1811 measured exactly
// that: rebinding userCsrf in blog.routes.ts:50 left this checker green while the routes
// it guards stopped checking anything. So the binding is a rule of its own. In a file
// this checker reads, every CSRF name the file uses has to be bound to requireCsrf in
// that same file. A name imported from somewhere else is not accepted: a reader would
// have to follow the import to know what it is, and the argument for this checker is
// that it does not leave that to a reader.
//
// Two shapes are read on purpose. The file is stripped of comments before it is
// searched, because the way a rebinding actually happens is that the real binding is
// left in the file commented out - `// const userCsrf = requireCsrf(["user"]);` above the
// no-op - and a raw read would credit the comment. And a binding may carry a type
// annotation (`const userCsrf: RequestHandler = requireCsrf(["user"])`), which is a
// correct binding and must not be reported as a wrong one: a census that teaches people
// to distrust it is worse than one that misses a shape. What is not chased, and is known
// rather than missed: a string literal that contains the pattern. Nothing writes one in a
// route file, and a rule that chased it would be reading prose to decide what code means.
const CSRF_BINDING = /const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*requireCsrf\s*\(/g;
const csrfBindingProblems = (root = ROOT, files = CSRF_SCOPED_FILES) =>
  files.flatMap((file) => {
    let source;
    try {
      source = stripForFile(file, fs.readFileSync(path.join(root, file), "utf8"));
    } catch {
      return [
        {
          rule: "csrf-check-binding",
          route: { file, line: 0, method: "", path: "" },
          message: `${file} is in CSRF_SCOPED_FILES but cannot be read, so none of its checks is verified; fix the path or add the file`,
        },
      ];
    }
    const bound = new Set();
    for (const match of source.matchAll(CSRF_BINDING)) bound.add(match[1]);
    const lines = source.split("\n");
    return CSRF_CHECKS.filter((name) => {
      const used = new RegExp(`\\b${name}\\b`);
      return lines.some((line) => used.test(line)) && !bound.has(name);
    }).map((name) => {
      const used = new RegExp(`\\b${name}\\b`);
      const line = lines.findIndex((l) => used.test(l)) + 1;
      return {
        rule: "csrf-check-binding",
        route: { file, line, method: "", path: "" },
        message: `${name} is used but not bound to requireCsrf( in ${file}; the name alone is not a check, so bind it to the factory or delete it`,
      };
    });
  });
const CSRF_ISSUER = /^issueCsrfCookie\b/;
// Which identity guard each role-scoped check needs on the route.
const CSRF_ROLE_GUARDS = {
  userCsrf: ["user-account", "user"],
  sellerCsrf: ["seller", "seller+verified"],
  adminCsrf: ["admin"],
};
// anyCsrf accepts a token for any of the browser's sessions, so it belongs only
// where the route serves whichever session the cookie holds.
const CSRF_ANY_ROUTES = new Set([
  "POST /api/refresh-token",
  "POST /api/logout-user",
  "POST /api/logout-seller",
  // Row 485: taking a chat message back is the one write both sides make - a
  // buyer retracts what they sent, a seller the same - and `deleteMessage`
  // (apps/chatting-service/src/controllers/chatting.ts) decides the acting
  // identity itself: its `actingRole`/`callerId` block refuses anything that is
  // neither, and it compares that identity to the message's senderType before
  // writing. So this route serves whichever session the browser presented, which
  // is the test the comment above states for anyCsrf, and the token proves
  // same-origin intent rather than authorization. It is not a widened role check:
  // userCsrf would refuse every seller, sellerCsrf every buyer, and
  // requireCsrf(["user","seller"]) would accept either session's token for
  // either actor.
  "DELETE /chatting/api/message/:messageId",
]);
const CSRF_EXEMPT = new Set(
  [...NO_SESSION_ROUTES].filter(
    (r) => !["POST /api/refresh-token", "POST /api/logout-user", "POST /api/logout-seller"].includes(r),
  ),
);
// What a reason says when it leans on a guard. The names in GUARDS are exact:
// a reason that names one must carry that guard's value in `guard`. The prose
// forms are looser ("guarded", "requires a login", "signed in"): an entry with
// no `guard` may not use them, because prose is the thing 288 found waiving
// unconditionally.
//
// What this net covers and what it does not: the names are exact, derived from
// GUARDS' keys, and matched without regard to case. The prose half is a short
// list of phrases and a partial net: "behind the session", "needs auth",
// "auth'd", "for members only", "requires a token" and "account holders only" all
// pass it. A reason worded some other way is not caught; do not read a green run
// as proof that no reason leans on a guard it does not name.
const GUARD_PROSE = /\b(guarded|gated|authenticated|requires? (?:an? )?(?:login|sign-?in|session|account)|(?:logged|signed)[- ]in)\b/i;
const guardNamesIn = (text) => Object.keys(GUARDS).filter((name) => new RegExp(`\\b${name}\\b`, "i").test(text));
const ROLE_WORDS = /\b(buyers?|customers?|sellers?|admins?|users?|shoppers?)\b/i;

// What an entry may claim, checked against what its basis can prove. Returns the
// problems; an entry with any is not a waiver.
function entryProblems(entry, root = ROOT) {
  const where = `${entry.method} ${entry.path}`;
  const out = [];
  const basis = BASES[entry.basis];
  if (!basis) return [`${where} has basis ${JSON.stringify(entry.basis)}; it must be one of ${Object.keys(BASES).join(", ")}`];
  if (typeof entry.reason !== "string" || !entry.reason.trim()) out.push(`${where} has no reason`);
  if (basis.methods && !basis.methods.includes(entry.method)) {
    out.push(`${where} is ${entry.basis}, which only covers ${basis.methods.join("/")}; its reason is wider than that`);
  }
  if (entry.basis === "no-session" && !NO_SESSION_ROUTES.has(where)) {
    out.push(`${where} is no-session but is not a sign-up, sign-in, reset or session route; a write that is only unguarded is not covered`);
  }
  if (String(entry.path).includes("*")) out.push(`${where} is a wildcard; list each route`);
  if (basis.guard && !entry.guard) out.push(`${where} is guarded but names no guard`);
  if (!basis.guard && entry.guard) out.push(`${where} is ${entry.basis} but names guard ${entry.guard}; use basis guarded`);
  if (entry.guard && !Object.values(GUARDS).includes(entry.guard)) out.push(`${where} names unknown guard ${entry.guard}`);
  if (entry.guard && SESSION_ONLY_GUARDS.includes(entry.guard) && ROLE_WORDS.test(entry.reason || "")) {
    out.push(`${where} is guarded only by ${entry.guard}, which accepts any role, but its reason names a role; say what the session proves or use a role guard`);
  }
  const reason = typeof entry.reason === "string" ? entry.reason : "";
  const named = guardNamesIn(reason);
  for (const name of named) {
    if (GUARDS[name] !== entry.guard) {
      out.push(`${where} says ${name} in its reason but its guard field is ${entry.guard ? JSON.stringify(entry.guard) : "empty"}, not ${GUARDS[name]}; the reason is a claim the checker does not check unless the guard field says it`);
    }
  }
  if (!entry.guard && named.length === 0 && GUARD_PROSE.test(reason)) {
    out.push(`${where} leans on a guard in prose (${JSON.stringify((GUARD_PROSE.exec(reason) || [""])[0])}) but names none in \`guard\`; name it and use basis guarded, or reword what the reason proves`);
  }
  if (entry.basis === "signed-webhook" || entry.basis === "signed-link" || entry.basis === "signed-link-write") {
    out.push(...proofProblems(entry, root));
  }
  return out;
}

const ALLOWED = [
  // Sign-up and sign-in: the caller has no session yet, by definition.
  { method: "POST", path: "/api/user-registration", basis: "no-session", reason: "sign-up" },
  { method: "POST", path: "/api/verify-user", basis: "no-session", reason: "sign-up OTP; no session exists until it passes" },
  { method: "POST", path: "/api/login-user", basis: "no-session", reason: "sign-in" },
  { method: "POST", path: "/api/seller-registration", basis: "no-session", reason: "sign-up" },
  { method: "POST", path: "/api/verify-seller", basis: "no-session", reason: "sign-up OTP; no session exists until it passes" },
  { method: "POST", path: "/api/login-seller", basis: "no-session", reason: "sign-in" },
  { method: "POST", path: "/api/login-admin", basis: "no-session", reason: "sign-in" },
  // The admin second factor (docs/security/admin-2fa.md). None of these four has a session
  // to guard: they run on the single-use challenge cookie the password step leaves behind,
  // which is a JWT in Redis that only these routes read. A session is what they mint.
  { method: "POST", path: "/api/admin-mfa/verify", basis: "no-session", reason: "the code step of the admin sign-in; proved by the challenge cookie, and the session is what it mints" },
  { method: "POST", path: "/api/admin-mfa/recovery", basis: "no-session", reason: "the recovery-code step of the admin sign-in; proved by the challenge cookie plus one unused code" },
  { method: "POST", path: "/api/admin-mfa/enrol/start", basis: "no-session", reason: "shows a pending key to the operator who just proved the password; it opens nothing until a code confirms it" },
  { method: "POST", path: "/api/admin-mfa/enrol/confirm", basis: "no-session", reason: "a code from the pending key turns it into the account's factor and starts the session" },
  // Password recovery: proved by the OTP in the request, not by a session.
  { method: "POST", path: "/api/forget-password-user", basis: "no-session", reason: "reset request; no session by definition" },
  { method: "POST", path: "/api/verify-password-user", basis: "no-session", reason: "reset OTP check" },
  { method: "POST", path: "/api/reset-password-user", basis: "no-session", reason: "reset; proved by the OTP, not a session" },
  { method: "POST", path: "/api/forget-password-seller", basis: "no-session", reason: "reset request; no session by definition" },
  { method: "POST", path: "/api/verify-password-seller", basis: "no-session", reason: "reset OTP check" },
  { method: "POST", path: "/api/reset-password-seller", basis: "no-session", reason: "reset; proved by the OTP, not a session" },
  // Session plumbing.
  { method: "POST", path: "/api/refresh-token", basis: "no-session", reason: "mints a session from the refresh cookie and its Redis record; no access token yet" },
  { method: "POST", path: "/api/logout-user", basis: "no-session", reason: "clears the cookies; needs no session to clear them" },
  { method: "POST", path: "/api/logout-seller", basis: "no-session", reason: "clears the cookies; needs no session to clear them" },
  // Storefront reads.
  { method: "GET", path: "/blogs/", basis: "public-read", reason: "published posts" },
  { method: "GET", path: "/blogs/:blogId", basis: "public-read", reason: "a published post; the handler filters status=Accepted" },
  { method: "GET", path: "/blogs/:blogId/comments", basis: "public-read", reason: "comments on a published post; the handler applies the same Accepted + not-deleted + author-not-deleted gate as the post read" },
  // Row 1691: the GET asks and the POST writes. The proof carries both halves,
  // because the defect was that a read wrote: the GET must still check the token
  // (it decides what the page says) and must not reach the opt-out helper at all.
  { method: "GET", path: "/product/api/abandoned-cart/unsubscribe-by-link",
    basis: "signed-link",
    proof: { file: "apps/product-service/src/routes/abandoned-cart.routes.ts", method: "get", route: "/unsubscribe-by-link", handler: "unsubscribeByLinkController", mustCall: "\\bisValidUnsubscribeToken\\s*\\(", mustNotCall: "\\boptOutOfCartEmails\\s*\\(", helper: { file: "packages/utils/unsubscribe-token.ts", mustCall: "\\.createHmac\\s*\\(" } },
    reason: "the confirm page for an unsubscribe link: it reads the signed token to decide what to show and writes nothing, so a mail scanner or a link previewer that opens it changes nothing" },
  { method: "POST", path: "/product/api/abandoned-cart/unsubscribe-by-link",
    basis: "signed-link-write",
    proof: { file: "apps/product-service/src/routes/abandoned-cart.routes.ts", method: "post", route: "/unsubscribe-by-link", handler: "confirmUnsubscribeByLinkController", mustCall: "\\bisValidUnsubscribeToken\\s*\\(", before: "optOutOfCartEmails(", helper: { file: "packages/utils/unsubscribe-token.ts", mustCall: "\\.createHmac\\s*\\(" } },
    reason: "the confirm form behind the unsubscribe link: the buyer's click posts the signed token back, and the handler verifies it before the opt-out is written" },
  { method: "GET", path: "/seller/api/get-seller/:id", basis: "public-read", reason: "public shop page, by id or slug" },
  { method: "GET", path: "/seller/api/get-seller-products/:id", basis: "public-read", reason: "public shop catalogue" },
  { method: "GET", path: "/seller/api/get-seller-events/:id", basis: "public-read", reason: "public shop deals" },
  { method: "GET", path: "/seller/api/get-reviews/:id", basis: "public-read", reason: "public shop reviews" },
  { method: "GET", path: "/admin/api/sliders/active", basis: "public-read", reason: "the homepage sliders" },
  // The public catalogue. These are the storefront's reads: the same rows a
  // signed-out visitor sees on the shop pages, so they carry no guard by design
  // and answer with published products only. Each is listed rather than waved
  // through, because an unguarded read of private rows would look identical.
  { method: "GET", path: "/product/api/get-categories", basis: "public-read", reason: "the catalogue's category tree" },
  { method: "GET", path: "/product/api/get-all-products", basis: "public-read", reason: "the storefront listing; published products only" },
  { method: "GET", path: "/product/api/get-all-events", basis: "public-read", reason: "the storefront's offers listing; Active products from shops the public can see (visibleShopIds)" },
  { method: "GET", path: "/product/api/get-product/:slug", basis: "public-read", reason: "a public product page, by slug" },
  { method: "GET", path: "/product/api/get-reviews/:id", basis: "public-read", reason: "a product's public reviews; the product must be Active and in a shop the public can see, and hidden reviews are filtered out" },
  { method: "GET", path: "/product/api/get-filtered-products", basis: "public-read", reason: "the storefront listing with filters" },
  { method: "GET", path: "/product/api/get-filtered-offers", basis: "public-read", reason: "the storefront's filtered offers" },
  { method: "GET", path: "/product/api/get-todays-deals", basis: "public-read", reason: "the storefront's deals rail" },
  { method: "GET", path: "/product/api/get-trending-products", basis: "public-read", reason: "the storefront's trending rail; Active products from shops the public can see (visibleShopIds)" },
  { method: "GET", path: "/product/api/get-filtered-shops", basis: "public-read", reason: "the public shop directory" },
  { method: "GET", path: "/product/api/search-products", basis: "public-read", reason: "public search over published products" },
  { method: "GET", path: "/product/api/search-advanced", basis: "public-read", reason: "public search over published products" },
  { method: "GET", path: "/product/api/search-suggestions", basis: "public-read", reason: "public type-ahead over published products" },
  { method: "GET", path: "/product/api/search-popular", basis: "public-read", reason: "public popular searches" },
  { method: "GET", path: "/product/api/search-filters", basis: "public-read", reason: "the public filter vocabulary" },
  { method: "GET", path: "/product/api/price-ceiling", basis: "public-read", reason: "the public price range for the filter UI" },
  { method: "GET", path: "/product/api/top-shops", basis: "public-read", reason: "the public top-shops rail" },
  { method: "GET", path: "/product/api/categories-with-count", basis: "public-read", reason: "public category counts" },
  { method: "GET", path: "/product/api/colors-with-count", basis: "public-read", reason: "public colour counts" },
  { method: "GET", path: "/product/api/best-sellers", basis: "public-read", reason: "the public best-sellers rail" },
  { method: "GET", path: "/product/api/brands/showcase", basis: "public-read", reason: "the public brand showcase; only shops the public can see (visibleShopIds)" },
  { method: "GET", path: "/product/api/get-three-products", basis: "public-read", reason: "the storefront's three-product rail" },
  { method: "GET", path: "/product/api/get-new-products", basis: "public-read", reason: "the storefront's new-arrivals rail" },
  // Buyer routes that live on the seller mount: the actor is a customer, and
  // each is guarded by hasUserAccount, which refuses a seller session.
  { method: "POST", path: "/seller/api/follow-shop", basis: "guarded", guard: "user-account", reason: "a buyer follows a shop" },
  { method: "POST", path: "/seller/api/unfollow-shop", basis: "guarded", guard: "user-account", reason: "a buyer unfollows a shop" },
  { method: "GET", path: "/seller/api/is-following/:id", basis: "guarded", guard: "user-account", reason: "a buyer's own follow state" },
  { method: "POST", path: "/seller/api/create-review", basis: "guarded", guard: "user-account", reason: "a buyer's shop review" },
  { method: "DELETE", path: "/seller/api/delete-review", basis: "guarded", guard: "user-account", reason: "a buyer deleting their own review" },
  { method: "GET", path: "/seller/api/get-user-review/:id", basis: "guarded", guard: "user-account", reason: "the caller's own review of a shop" },
  { method: "POST", path: "/seller/api/track-visitor", basis: "guarded", guard: "user-account", reason: "a buyer's visit ping; writes only the caller's own visitor row, takes no seller action" },
  // The buyer's own notifications, served from admin-service.
  { method: "GET", path: "/admin/api/get-user-notifications", basis: "guarded", guard: "user-account", reason: "the caller's own notifications" },
  { method: "PATCH", path: "/admin/api/user-notifications/mark-all-read", basis: "guarded", guard: "user-account", reason: "the caller's own notifications" },
  { method: "DELETE", path: "/admin/api/user-notifications/delete-all-read", basis: "guarded", guard: "user-account", reason: "the caller's own notifications" },
  { method: "PATCH", path: "/admin/api/user-notifications/:id/read", basis: "guarded", guard: "user-account", reason: "the caller's own notification" },
  { method: "DELETE", path: "/admin/api/user-notifications/:id", basis: "guarded", guard: "user-account", reason: "the caller's own notification" },
  // Registered on the app, not a router.
  { method: "POST", path: "/order/api/create-order", basis: "signed-webhook",
    proof: { file: "apps/order-service/src/main.ts", method: "post", route: "/api/create-order", handler: "createOrder", rawBody: true, mustCall: "\\.webhooks\\.constructEvent(?:Async)?\\s*\\(" },
    reason: "the Stripe webhook: the signature is verified in the handler and Stripe carries no session; the route limits the unsigned path per address and never refuses a signed delivery (utils/create-order-limiter.ts)" },
];

// ---------------------------------------------------------------------------
// Routes that change state and carry no limiter of their own
// ---------------------------------------------------------------------------
// The register of state-changing routes whose only bound is the edge. The basis
// is the same for every entry and it is proved rather than asserted: the mount
// this path lives under carries a limiter in apps/api-gateway/src/main.ts, so the
// request is counted per client before any service sees it. What that coverage
// actually is, measured rather than implied: one address bucket per mount -
// api-<service>, 200 requests a minute per client address with IPv6 folded to /56 -
// plus a group backstop of 600 a minute per address across the api mounts. It is
// not a ceiling chosen for any handler here, it is not per account, and it gives
// nothing at all to a caller already inside the network.
// A route here wants its own limiter the next time someone touches it; the list
// is meant to shrink, and adding to it is a decision someone writes down.
//
// A route can be in ALLOWED and here at once. ALLOWED answers who may call it;
// this answers what bounds it.
//
// Every reason names the bound it rests on and says which of the two is doing the
// work - the scope, the role, or the bucket - with the number next to it.
// limiter-exemption-bound fails an entry that only describes its route, and the
// numbers are read from the limiter source rather than restated here, so a mount
// whose max moves fails the entries that quoted the old one.
//
// Generated from the tree in the commit that added the rule, so it describes
// what exists rather than what should.
const LIMITER_BASELINE = [
  { method: "POST", path: "/product/api/abandoned-cart/admin/force-trigger/:userId", basis: "edge-limiter", reason: "mails one buyer a real reminder to the userId in the path, and reads the whole abandoned-cart table to find that cart. The api-product mount's 200 a minute per address is the only rate bound and it counts requests, not emails - sufficiency is queue row 487" },
  { method: "PUT", path: "/product/api/abandoned-cart/opt-out", basis: "edge-limiter", reason: "sets one flag on the caller's own row (optOutOfCartEmails(req.user.id)); scope does the work and the api-product mount's 200 a minute per address bounds the rate" },
  { method: "POST", path: "/product/api/abandoned-cart/unsubscribe-by-link", basis: "edge-limiter", reason: "the unsubscribe confirm form (row 1691): the link's signed token is the credential and the write sets one flag, so the token does the work and the api-product mount's 200 a minute per address is the whole rate bound; a per-account bucket would only punish everyone behind a shared address, and the GET beside it writes nothing" },
  { method: "POST", path: "/product/api/abandoned-cart/process", basis: "edge-limiter", reason: "runs the whole reminder batch, mailing every abandoned cart, and the scheduler already implies one run per window. The api-product mount's 200 a minute per address counts requests, not runs or emails - sufficiency is queue row 488" },
  { method: "DELETE", path: "/product/api/abandoned-cart/remove", basis: "edge-limiter", reason: "clears the caller's own abandoned-cart row (removeAbandonedCartRecord(req.user.id)); scope does the work and the api-product mount's 200 a minute per address bounds the rate" },
  { method: "POST", path: "/product/api/abandoned-cart/test-email", basis: "edge-limiter", reason: "mails one buyer a real reminder: the userId comes from the request body and the handler reads the whole abandoned-cart table to find that cart. The api-product mount's 200 a minute per address counts requests, not emails - sufficiency is queue row 489" },
  { method: "POST", path: "/product/api/abandoned-cart/test-processing", basis: "edge-limiter", reason: "runs the real reminder batch and sends real emails, whatever the path calls it. The api-product mount's 200 a minute per address counts requests, not runs - sufficiency is queue row 490" },
  { method: "POST", path: "/product/api/abandoned-cart/track", basis: "edge-limiter", reason: "records the caller's own cart activity (trackAbandonedCart with the session user id); scope does the work and the api-product mount's 200 a minute per address bounds the rate" },
  { method: "POST", path: "/product/api/abandoned-cart/trigger/:userId", basis: "edge-limiter", reason: "mails one buyer a real reminder to the userId in the path. The api-product mount's 200 a minute per address is the only rate bound and it counts requests, not emails - sufficiency is queue row 491" },
  { method: "DELETE", path: "/product/api/admin-delete-product/:productId", basis: "edge-limiter", reason: "an operator soft-deletes one listing; the isAdmin role does the work and the api-product mount's 200 a minute per address bounds how fast one operator repeats it" },
  { method: "PUT", path: "/product/api/admin-restore-product/:productId", basis: "edge-limiter", reason: "an operator restores one listing; the isAdmin role does the work and the api-product mount's 200 a minute per address bounds how fast one operator repeats it" },
  { method: "PUT", path: "/product/api/admin-update-product/:productId", basis: "edge-limiter", reason: "an operator edits one listing; the isAdmin role does the work and the api-product mount's 200 a minute per address bounds how fast one operator repeats it" },
  { method: "POST", path: "/product/api/cart/add", basis: "edge-limiter", reason: "adds one line to the caller's own cart, with the user id taken from the session; scope does the work and the api-product mount's 200 a minute per address bounds the rate" },
  { method: "DELETE", path: "/product/api/cart/clear", basis: "edge-limiter", reason: "empties the caller's own cart (deleteMany on the session user id); scope does the work and the api-product mount's 200 a minute per address bounds the rate" },
  { method: "DELETE", path: "/product/api/cart/remove/:productId", basis: "edge-limiter", reason: "removes one line from the caller's own cart, filtered on the session user id and the product id; scope does the work and the api-product mount's 200 a minute per address bounds the rate" },
  { method: "PUT", path: "/product/api/cart/update", basis: "edge-limiter", reason: "changes one quantity in the caller's own cart; scope does the work and the api-product mount's 200 a minute per address bounds the rate" },
  { method: "POST", path: "/product/api/create-discount-code", basis: "edge-limiter", reason: "mints one discount code for the caller's own shop, with the claim taken on req.seller.id; scope does the work and the api-product mount's 200 a minute per address bounds the rate - 200 codes a minute, one row each" },
  { method: "POST", path: "/product/api/create-product", basis: "edge-limiter", reason: "creates one listing under the caller's own shop, which the handler requires on req.seller.shop.id; scope does the work and the api-product mount's 200 a minute per address bounds the rate" },
  { method: "DELETE", path: "/product/api/delete-discount-code/:id", basis: "edge-limiter", reason: "deletes one of the caller's own discount codes, filtered on req.seller.id; scope does the work and the api-product mount's 200 a minute per address bounds the rate" },
  { method: "DELETE", path: "/product/api/delete-product-image", basis: "edge-limiter", reason: "deletes one image the caller's own shop uploaded, checked against req.seller.shop.id; scope does the work and the api-product mount's 200 a minute per address bounds the rate" },
  { method: "DELETE", path: "/product/api/delete-product/:productId", basis: "edge-limiter", reason: "soft-deletes one of the caller's own listings, with the where clause on req.seller.shop.id; scope does the work and the api-product mount's 200 a minute per address bounds the rate" },
  { method: "PUT", path: "/product/api/restore-product/:productId", basis: "edge-limiter", reason: "restores one of the caller's own listings, with the where clause on req.seller.shop.id; scope does the work and the api-product mount's 200 a minute per address bounds the rate" },
  { method: "POST", path: "/product/api/track-event", basis: "edge-limiter", reason: "records one storefront event for the caller; the handler's own 120 a minute per user id does the work and sits under the api-product mount's 200 a minute per address. It is per replica and in-process, and it is the tighter of the two" },
  { method: "PUT", path: "/product/api/update-product-images/:productId", basis: "edge-limiter", reason: "replaces the image list on one of the caller's own listings; scope does the work and the api-product mount's 200 a minute per address bounds the rate" },
  { method: "PUT", path: "/product/api/update-product/:productId", basis: "edge-limiter", reason: "edits one of the caller's own listings, with Shop.sellerId in the where clause; scope does the work and the api-product mount's 200 a minute per address bounds the rate" },
  { method: "POST", path: "/product/api/upload-product-image", basis: "edge-limiter", reason: "stores one image for the caller's shop in ImageKit and records it; scope does the work and the api-product mount's 200 a minute per address is the rate bound. What that bound does not count is bytes: 200 uploads a minute of any size is allowed, and nothing caps the total" },
  { method: "POST", path: "/product/api/wishlist/add", basis: "edge-limiter", reason: "adds one item to the caller's own wishlist; scope does the work and the api-product mount's 200 a minute per address bounds the rate" },
  { method: "DELETE", path: "/product/api/wishlist/clear", basis: "edge-limiter", reason: "empties the caller's own wishlist (deleteMany on the session user id); scope does the work and the api-product mount's 200 a minute per address bounds the rate" },
  { method: "DELETE", path: "/product/api/wishlist/remove/:productId", basis: "edge-limiter", reason: "removes one item from the caller's own wishlist, filtered on the session user id and the product id; scope does the work and the api-product mount's 200 a minute per address bounds the rate" },

  // The read side. Rule 7 above asks an authenticated read that reaches the
  // database to carry its own limiter; these are the ones that do not, with what
  // bounds them instead. Same basis and same proof as the writes: the mount the
  // path lives under carries a limiter in apps/api-gateway/src/main.ts, checked by
  // limiterProblems, so the request is counted per client address before any
  // service sees it - one service-wide bucket, not a ceiling chosen for the route
  // and nothing at all to a caller already inside the network. The point of the
  // rule is that a new read cannot join this list without a line here.
  { method: "GET", path: "/api/admin-mfa/status", basis: "edge-limiter", reason: "reads the operator's own second-factor state: one indexed count of their unused recovery codes plus one Redis read of their session's step-up marker. The isAdmin role does the work and the api mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/admin/api/get-all-products", basis: "edge-limiter", reason: "reads the admin product list one page at a time, capped at 100 rows; the isAdmin role does the work and the api-admin mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/admin/api/reviews/reported", basis: "edge-limiter", reason: "reads the reported-review queue one page at a time, capped at 100; the isAdmin role does the work and the api-admin mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/admin/api/chats", basis: "edge-limiter", reason: "reads the admin chat list one page at a time, capped at 50, with the search text trimmed to 100 characters; the isAdmin role does the work and the api-admin mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/admin/api/audit-logs", basis: "edge-limiter", reason: "reads the audit log one page at a time, capped at 100; the isAdmin role does the work and the api-admin mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/admin/api/reviews/hidden", basis: "edge-limiter", reason: "reads the hidden-review queue one page at a time, capped at 100; the isAdmin role does the work and the api-admin mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/admin/api/get-all-events", basis: "edge-limiter", reason: "reads the admin event list one page at a time, capped at 100; the isAdmin role does the work and the api-admin mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/admin/api/get-all-admins", basis: "edge-limiter", reason: "reads the whole admin account list, with no pagination and a table that is only the platform's admins; the isAdmin role does the work and the api-admin mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/admin/api/get-all-users", basis: "edge-limiter", reason: "reads the user list one page at a time, capped at 100; the isAdmin role does the work and the api-admin mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/admin/api/get-all-sellers", basis: "edge-limiter", reason: "reads the seller list one page at a time, capped at 100; the isAdmin role does the work and the api-admin mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/admin/api/get-all-notifications", basis: "edge-limiter", reason: "reads the platform notification list one page at a time, capped at 100; the isAdmin role does the work and the api-admin mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/admin/api/get-user-notifications", basis: "edge-limiter", reason: "reads the caller's own notifications, filtered on receiverId = req.user.id, one page at a time capped at 100; scope does the work and the api-admin mount's 200 a minute per address bounds the rate. It sits under /admin/api, and its guard is hasUserAccount rather than isAdmin" },
  { method: "GET", path: "/admin/api/users/:userId/details", basis: "edge-limiter", reason: "reads one user's detail record and its includes; the isAdmin role does the work and the api-admin mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/admin/api/sellers/:sellerId/details", basis: "edge-limiter", reason: "reads one seller's detail record and its includes; the isAdmin role does the work and the api-admin mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/admin/api/config", basis: "edge-limiter", reason: "reads the single site_config row; the isAdmin role does the work and the api-admin mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/admin/api/verifications/pending", basis: "edge-limiter", reason: "reads the pending verification queue one page at a time, capped at 100; the isAdmin role does the work and the api-admin mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/admin/api/verifications/stats", basis: "edge-limiter", reason: "reads eight counts over the sellers table in one call; the isAdmin role does the work and the api-admin mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/admin/api/verifications/history", basis: "edge-limiter", reason: "reads the verification history one page at a time, capped at 100; the isAdmin role does the work and the api-admin mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/admin/api/verifications/:sellerId", basis: "edge-limiter", reason: "reads one seller's verification record; the isAdmin role does the work and the api-admin mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/admin/api/sliders", basis: "edge-limiter", reason: "reads the admin's whole sliders table with an unbounded findMany, so there is no page cap here; the isAdmin role does the work and the api-admin mount's 200 a minute per address bounds the rate, not the rows" },
  { method: "GET", path: "/api/logged-in-user", basis: "edge-limiter", reason: "reads the caller's own user row; scope does the work and the api-authApi bucket's 200 a minute per address, under the api group's 600 a minute backstop bounds the rate" },
  { method: "GET", path: "/api/stripe-connect-status", basis: "edge-limiter", reason: "reads the caller's own Stripe connect status; scope does the work and the api-authApi bucket's 200 a minute per address, under the api group's 600 a minute backstop bounds the rate" },
  { method: "GET", path: "/api/logged-in-seller", basis: "edge-limiter", reason: "reads the caller's own seller row and its follower count; scope does the work and the api-authApi bucket's 200 a minute per address, under the api group's 600 a minute backstop bounds the rate" },
  { method: "GET", path: "/api/shipping-addresses", basis: "edge-limiter", reason: "reads the caller's own address list; scope does the work and the api-authApi bucket's 200 a minute per address, under the api group's 600 a minute backstop bounds the rate" },
  { method: "GET", path: "/api/profile-picture-eligibility", basis: "edge-limiter", reason: "reads the caller's own avatar eligibility; scope does the work and the api-authApi bucket's 200 a minute per address, under the api group's 600 a minute backstop bounds the rate" },
  { method: "GET", path: "/api/user-followed-shops", basis: "edge-limiter", reason: "reads the shops the caller follows, one page at a time capped at 100; scope does the work and the api-authApi bucket's 200 a minute per address, under the api group's 600 a minute backstop bounds the rate" },
  { method: "GET", path: "/chatting/api/get-user-conversations", basis: "edge-limiter", reason: "lists the caller's own conversations, with the session user in participantIds; scope does the work and the api-chatting mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/chatting/api/get-seller-conversations", basis: "edge-limiter", reason: "lists the seller's own conversations; scope does the work and the api-chatting mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/chatting/api/get-messages/:conversationId", basis: "edge-limiter", reason: "reads the messages of one conversation, after the handler checks the caller is in it; scope does the work and the api-chatting mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/chatting/api/get-seller-messages/:conversationId", basis: "edge-limiter", reason: "reads the seller's messages in one conversation, after the handler checks the seller is in it; scope does the work and the api-chatting mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/order/api/get-seller-orders", basis: "edge-limiter", reason: "lists the seller's own orders one page at a time, capped at 100; scope does the work and the api-order mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/order/api/whatsapp-link/:orderId", basis: "edge-limiter", reason: "reads the WhatsApp link for one order, after the handler checks the caller may see it; scope does the work and the api-order mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/order/api/get-recent-orders", basis: "edge-limiter", reason: "reads the ten most recent orders for the dashboard; the isAdmin role does the work and the dashboard-orders mount's 500 a minute per address bounds the rate, under the dashboard group's 1000 a minute backstop" },
  { method: "GET", path: "/order/api/get-admin-orders", basis: "edge-limiter", reason: "reads the admin order list one page at a time, capped at 100; the isAdmin role does the work and the api-order mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/order/api/analytics/seller-abandonment", basis: "edge-limiter", reason: "reads one seller's abandonment totals over fixed windows; scope does the work and the api-order mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/order/api/analytics/admin-abandonment", basis: "edge-limiter", reason: "reads the platform abandonment totals over fixed 30 and 7 day windows; the isAdmin role does the work and the api-order mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/product/api/cart/", basis: "edge-limiter", reason: "reads the caller's own cart, behind the router-level isAuthenticated and hasUserAccount, with the user id from the session; scope does the work and the api-product mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/product/api/get-seller-categories", basis: "edge-limiter", reason: "reads the distinct categories across the caller's own products; scope does the work and the api-product mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/product/api/get-discount-codes", basis: "edge-limiter", reason: "reads the caller's own discount codes, filtered on req.seller.id; scope does the work and the api-product mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/product/api/get-shop-products", basis: "edge-limiter", reason: "reads one shop's product list one page at a time, capped at 100, for the shop's own verified seller; scope does the work and the api-product mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/product/api/get-user-review/:id", basis: "edge-limiter", reason: "reads the caller's own review for one product; scope does the work and the api-product mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/product/api/wishlist/", basis: "edge-limiter", reason: "reads the caller's own wishlist, behind the router-level isAuthenticated and hasUserAccount; scope does the work and the api-product mount's 200 a minute per address bounds the rate" },
  { method: "GET", path: "/product/api/wishlist/check/:productId", basis: "edge-limiter", reason: "reads whether one product is in the caller's own wishlist; scope does the work and the api-product mount's 200 a minute per address bounds the rate" },
];

const LIMITER_BASES = new Set(["edge-limiter"]);

// ---------------------------------------------------------------------------
// State-changing seller routes that leave no audit row
// ---------------------------------------------------------------------------
// Every write on the seller mount carries auditRoute(...) or is named here with a
// basis this checker can prove. The rule is scoped to that mount because the trail
// is: auditRoute writes the seller's own shop actions, and the screen that reads
// them (admin-service's GET /admin/api/audit-logs) filters by actor, target and
// action. Widening it to the other six services is a decision about what their
// writes owe the trail, and this register does not take it.
//
// Why a rule here and not a guard that audits the whole mount: auditRoute records
// the action and the target ("event.update", the event's id), which is exactly what
// the screen queries. A blanket middleware sees only method and path, so `action`
// becomes a URL and the trail stops being filterable by what happened. It would also
// have to guess the actor - five of these routes are buyer writes, and auditRoute
// writes actorType "seller" unconditionally - and it would audit the notification
// housekeeping below, which is the noise that makes the real gaps hard to see. What
// the blanket guard cannot do, this can: refuse the pull request that adds the next
// unaudited write.
//
// Three bases, each read from the route rather than asserted by the reason:
//   buyer-actor        the route carries hasUserAccount and not isSeller, so the actor
//                      is a customer; audit_logs carries "admin", "seller" or
//                      "system" (prisma/schema.prisma), so a row from this middleware
//                      would name the wrong actor.
//   own-notification   the seller's own READ FLAGS, PATCH only. The flag lives on the row and
//                      nothing is destroyed, so the row stays the record of what was sent -
//                      which is the only reason a read marker needs no line. Narrowed to PATCH
//                      on purpose: a prefix waiver with no method is how two deletes hid behind
//                      this basis, and a deleted notification is the only evidence a seller was
//                      told anything (the chargeback-close notice is a row and nothing else, no
//                      email anywhere), so the two deletes carry auditRoute instead.
//   no-write-in-handler-or-one-hop
//                      no write is reachable from the handler by this reader: not in its own
//                      body, and not in a helper it calls that is declared in the same module
//                      or reached through relative imports. The name says how far the read goes,
//                      because a basis called "writes no row" promises what a static reader
//                      cannot deliver. What it does not reach is listed on writesBehindHandler,
//                      beside the reader itself, so the list and the code cannot drift apart.
const AUDITED_MOUNT = "/seller/api";
const carriesAudit = (route) => (route.middleware ?? []).some((name) => name === "auditRoute");

const AUDIT_BASES = {
  "buyer-actor": { guard: "user-account" },
  // methods is not decoration here. Without it the basis waived every write under the prefix,
  // including the two deletes that destroy the only record the seller was told anything.
  "own-notification": { pathPrefix: "/seller/api/notifications", methods: ["PATCH"] },
  "no-write-in-handler-or-one-hop": { proof: true },
};

const UNAUDITED_SELLER_WRITES = [
  // The seller's own read flags. A flag is a fact about the row that carries it, and the row
  // stays; the two deletes that used to sit here are audited now, because after one of them the
  // row that says the seller was told is gone and nothing else says it.
  { method: "PATCH", path: "/seller/api/notifications/mark-all-read", basis: "own-notification", reason: "the seller marks their own notifications read; the rows stay" },
  { method: "PATCH", path: "/seller/api/notifications/:notificationId/read", basis: "own-notification", reason: "the seller marks one of their own notifications read; the row stays" },
  // The buyer writes that live on this mount. Their gap is real and it is not this
  // middleware's to close: see the basis note above.
  { method: "POST", path: "/seller/api/follow-shop", basis: "buyer-actor", reason: "a buyer follows a shop; the actor is the customer" },
  { method: "POST", path: "/seller/api/unfollow-shop", basis: "buyer-actor", reason: "a buyer unfollows a shop; the actor is the customer" },
  { method: "POST", path: "/seller/api/create-review", basis: "buyer-actor", reason: "a buyer posts a review; the actor is the customer" },
  { method: "DELETE", path: "/seller/api/delete-review", basis: "buyer-actor", reason: "a buyer deletes their own review; the actor is the customer" },
  { method: "POST", path: "/seller/api/track-visitor", basis: "buyer-actor", reason: "a buyer's visit ping; the actor is the customer" },
  // The one write on this mount whose effect is a stored file and no row: the shop's
  // images change at PUT /update-image, which is audited.
  { method: "POST", path: "/seller/api/upload-image", basis: "no-write-in-handler-or-one-hop",
    proof: { file: "apps/seller-service/src/controllers/seller/images.ts", handler: "uploadImage" },
    reason: "the handler stores the file on ImageKit and answers with its URL; it writes no row, and the image becomes part of the shop only through the audited update-image" },
];

// Names that are never a helper a route wrote, so the one-hop read below does not try to
// resolve them. Not a whitelist of what may write - it is only a saving on lookups that
// cannot succeed.
const NOT_A_HELPER = new Set([
  "if", "for", "while", "switch", "catch", "function", "return", "typeof", "await",
  "String", "Number", "Boolean", "Object", "Array", "JSON", "Promise", "Date", "Set",
  "Map", "Math", "parseInt", "parseFloat", "require", "RegExp", "Error",
]);

// Is a write reachable from the handler, directly or through one helper it calls?
//
// The first version of this read only the handler body, and a write one call away - a
// helper the handler imports and calls - passed it. That is a real hole in a basis that
// claimed the handler writes no row, so the read follows one hop: every name the body
// calls, resolved the way an import is resolved, and its body tested for a write. The
// basis is named for exactly that reach, and the comment below is what it does not cover.
//
// What this reaches and what it does not, stated so the next person does not have to find out.
// It reaches a write in the handler, and a write in a helper the handler calls that is declared
// in the same module or reached through relative imports - the import chain is followed up to
// six files, so a re-export one or two deep is read. It does not reach:
//
//   - a method call on an imported object, `repo.save()`, where this reader sees only `save`;
//   - a helper behind a bare specifier such as `@packages/...`, because only relative imports
//     resolve;
//   - a chain of two helpers, because the walk stops one call deep;
//   - a call built from a string or an alias, `const f = prisma.orders.create; f(...)`;
//   - a write shape WRITES_ON_A_READ does not list - `$executeRaw`, `updateManyAndReturn`,
//     `createManyAndReturn`, `bulkWrite`, `insertMany`. None of them is used in this repo
//     today, so there is no live gap; the next person to add one adds it to that regex in the
//     same change, or this basis goes quiet on the route that uses it.
//
// Unreadable is unproved on both paths, which is the point. The handler path already refused a
// body it could not parse; the helper path used to treat the same failure as "no write", so the
// two disagreed on the one input they cannot see. A rule that fails open on what it cannot parse
// is worse than no rule, because its green reads as a check.
function writesBehindHandler(root, fromRel, handler) {
  const found = handlerBody(root, fromRel, handler);
  if (found.error) return { error: found.error };
  if (WRITES_ON_A_READ.test(blankStrings(found.body))) return { write: `${handler} itself` };
  const called = new Set();
  const re = /([A-Za-z_$][\w$]*)\s*\(/g;
  let m;
  while ((m = re.exec(blankStrings(found.body)))) called.add(m[1]);
  for (const name of called) {
    if (NOT_A_HELPER.has(name)) continue;
    const inner = handlerBody(root, found.rel, name);
    if (inner.error) {
      // Two different failures, and the difference decides the answer. A name this reader
      // cannot resolve at all - a method on an object, a built-in, a helper behind a bare
      // specifier - is outside what it claims to read and is listed as a limit. A name that IS
      // declared and whose body it cannot parse is not outside the claim: the claim is that no
      // write is reachable, so unreadable is unproved. Before this, the second case fell into
      // the first, and a concise-arrow helper passed a basis that said it wrote no row.
      if (/ is declared in .* but its body cannot be read$/.test(inner.error)) {
        return { write: `${name}, which ${handler} calls, whose body this reader cannot read` };
      }
      continue;
    }
    if (WRITES_ON_A_READ.test(blankStrings(inner.body))) return { write: `${name}, which ${handler} calls` };
  }
  return {};
}

// What an entry may claim, proved the way entryProblems proves a public route's: the
// reason is documentation, and an entry with a problem waives nothing.
function auditExemptionProblems(entry, root = ROOT) {
  const where = `${entry.method} ${entry.path}`;
  const basis = AUDIT_BASES[entry.basis];
  if (!basis) return [`${where} has basis ${JSON.stringify(entry.basis)}; it must be one of ${Object.keys(AUDIT_BASES).join(", ")}`];
  const out = [];
  if (typeof entry.reason !== "string" || !entry.reason.trim()) out.push(`${where} has no reason`);
  if (basis.pathPrefix && !String(entry.path).startsWith(basis.pathPrefix)) {
    out.push(`${where} is ${entry.basis}, which only covers ${basis.pathPrefix}; a write outside it needs a basis that proves something about that write`);
  }
  if (basis.methods && !basis.methods.includes(entry.method)) {
    out.push(`${where} is ${entry.basis}, which only covers ${basis.methods.join("/")}; its reason is wider than that`);
  }
  if (basis.proof) {
    if (!entry.proof || !entry.proof.file || !entry.proof.handler) {
      return [...out, `${where} is ${entry.basis} but names no handler to read`];
    }
    const found = writesBehindHandler(root, entry.proof.file, entry.proof.handler);
    if (found.error) out.push(`${where} ${found.error}`);
    else if (found.write) {
      out.push(`${where} says no write is reachable from its handler, but ${found.write} writes one; a route that changes a row owes the trail a line`);
    }
  }
  return out;
}

// The gateway's mounts and the limiter on each. Read from the file rather than
// copied into a list here: `app.use("/order", apiLimiter, proxy(...))` is the
// fact an exemption rests on, and a mount that loses its limiter has to take the
// exemptions down with it.
function gatewayLimiterMounts(root = ROOT) {
  const file = path.join(root, "apps/api-gateway/src/main.ts");
  if (!fs.existsSync(file)) return [];
  // Comments blanked first, same length and same line numbers: a mount that has
  // been commented out is not a mount, and reading the raw text let a commented
  // copy of a mount cover the live one beside it losing its backstop.
  const src = blankRegexLiterals(stripComments(fs.readFileSync(file, "utf8")));
  const out = [];
  const re = /app\.use\(\s*["'`]([^"'`]+)["'`]/g;
  let m;
  while ((m = re.exec(src))) {
    const open = src.indexOf("(", m.index);
    const close = matchParen(src, open);
    if (close < 0) continue;
    const args = splitTopLevel(src.slice(open + 1, close));
    // Which service this mount proxies to, so an entry cannot be covered by a
    // limiter sitting in front of a different service. `services.order` and
    // `process.env.ORDER_SERVICE_URL` are the two spellings in this file.
    const tail = src.slice(open, close + 1);
    const viaObject = /services\.([A-Za-z_$][\w$]*)/.exec(tail);
    const viaEnv = /process\.env\.([A-Z0-9_]+)_SERVICE_URL/.exec(tail);
    const service = viaObject ? viaObject[1] : viaEnv ? viaEnv[1].toLowerCase().replace(/_/g, "-") : null;
    // Every limiter on the line, in the order they run - not the first one.
    // Reporting only the first hid the per-mount bucket behind the group
    // backstop: deleting `apiRouteLimiters.product` from the /product mount left
    // this reader saying exactly what it said before, so the check built to catch
    // a mount losing its limiter could not see it happen.
    for (const arg of args.slice(1)) {
      const name = arg.trim();
      if (!/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(name)) continue;
      if (!isLimiterOnMount(name)) continue;
      out.push({ prefix: m[1], limiter: name, service });
    }
  }
  return out;
}

// Every bare identifier argument on every mount, in order, whether or not it is
// named like a limiter. The reader above filters to names ending in Limiter,
// which is right for the rules that ask which limiter a mount carries and wrong
// for the accounting rule: a wrapper called `webhookGuard` that applies a
// backstop and a bucket inside itself is invisible to a name filter, and that is
// exactly where a group hides.
function gatewayMountArguments(root = ROOT) {
  const file = path.join(root, "apps/api-gateway/src/main.ts");
  if (!fs.existsSync(file)) return [];
  const src = blankRegexLiterals(stripComments(fs.readFileSync(file, "utf8")));
  const out = [];
  const re = /app\.use\(\s*["'`]([^"'`]+)["'`]/g;
  let m;
  while ((m = re.exec(src))) {
    const open = src.indexOf("(", m.index);
    const close = matchParen(src, open);
    if (close < 0) continue;
    const args = splitTopLevel(src.slice(open + 1, close));
    const names = args
      .slice(1)
      .map((a) => a.trim())
      .filter((a) => /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(a));
    if (names.length) out.push({ prefix: m[1], args: names });
  }
  return out;
}

// The groups of per-mount buckets this gateway runs: a loose per-address backstop
// over the group, and one bucket per mount so a caller who spends its budget on one
// service is not refused on the others. A group is two names and nothing else,
// because every rule below is written against this table rather than against the
// api group: a group added here is held to all of them the day it is added. A
// group in the file that is missing from this table is reported rather than
// skipped, which is what happened to the dashboard group when it was created - it
// was outside every rule here and the run still said ok.
const LIMITER_GROUPS = [
  // The api group's buckets are named for the service they serve and mounted on a
  // top-level path of the same name, so both halves of the naming are checked:
  // `apiRouteLimiters.order` on /product/api/order-history passes the last-segment
  // test - "order-history" names it - and is a product-service route spending the
  // order service's budget.
  { name: "api", backstop: "apiBackstopLimiter", buckets: "apiRouteLimiters", firstSegment: true },
  // The dashboard group's mounts sit under /admin/api/dashboard and /order/api, so
  // the first segment is the service, not the panel; only the last segment names
  // the bucket there.
  { name: "dashboard", backstop: "dashboardBackstopLimiter", buckets: "dashboardRouteLimiters", firstSegment: false },
];

// A bucket applied inside a mounted wrapper instead of on the mount line. The
// api group mounts seven services with `app.use("<path>", apiBackstopLimiter,
// apiRouteLimiters.<name>, ...)`, and /api is different: its mount runs
// authRouteLimiter, which applies the group backstop and then the auth-api bucket
// inside its own body. There is no mount line to carry that bucket, so it is named
// here - and the wrapper's own body is read, because an exemption that is only
// written down is the hole it was meant to cover.
const LIMITER_WRAPPER_BUCKETS = [
  {
    group: "api",
    bucket: "apiRouteLimiters.authApi",
    mount: "/api",
    wrapper: "authRouteLimiter",
    applied: "apiRouteLimiters.authApi(",
    reason:
      "The /api mount runs authRouteLimiter, which applies the group backstop and then this bucket inside the wrapper; the bucket has no mount line of its own.",
  },
];

// The body of a brace-delimited function, read by matching the brace rather than
// by looking for a terminator string: an edit that adds `as const` or reformats the
// object must not change what this reads.
function matchBrace(src, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function wrapperBody(src, name) {
  const at = src.indexOf(`const ${name} = (`);
  if (at < 0) return null;
  const open = src.indexOf("{", at);
  if (open < 0) return null;
  const close = matchBrace(src, open);
  return close < 0 ? null : src.slice(open, close + 1);
}

// The limiters this file mounts that are not part of a group: each is its own
// budget on its own path, with nothing to split and nothing to bound. They are
// named here, with the reason, because the accounting rule below reports every
// limiter on every mount that is not accounted for - and "accounted for" has to
// mean one of: a group backstop, a bucket of a group, a registered wrapper, or one
// of these. A new limiter on a mount therefore fails the run until someone says
// what it is, which is the same shape as the limiter register and the public
// route allow-list. A non-limiter middleware mounted directly (a router, say)
// belongs here too, with a reason saying what it is.
const LIMITER_STANDALONE = [
  {
    name: "generalLimiter",
    reason:
      "The catch-all mount: every path no other mount answered, one budget for the site rather than a per-service one, so there are no siblings to be fair to.",
  },
  {
    name: "monitoringLimiter",
    reason:
      "The two admin monitoring mounts share one budget. Row 708 owns splitting it; until that lands it is one limiter over two paths, not a group, and this entry is what says so.",
  },
  {
    name: "webhookLimiter",
    reason:
      "The Stripe webhook mount: one route with its own budget, no siblings and no per-mount split to make.",
  },
];

// A regex literal, blanked to spaces, with length and line numbers kept like
// stripComments. A brace or paren walk over raw text takes a quote inside
// `/['"]/` for a string opener and mis-slices everything after it, so a healthy
// wrapper that compiles a pattern reported as one that no longer applies its
// bucket. Only a `/` that can start a literal is treated as one: after a value it
// is division, and after `return`, `case` and the like it is not.
const REGEX_MAY_FOLLOW = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^", "\n"]);
const REGEX_MAY_FOLLOW_WORD = /(?:^|[^\w$])(return|typeof|case|in|of|new|delete|void|throw|instanceof|do|else|yield|await)$/;

function blankRegexLiterals(src) {
  const out = src.split("");
  let quote = null;
  let last = "";
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      last = c;
      continue;
    }
    if (c !== "/") {
      if (!/\s/.test(c)) last = c;
      continue;
    }
    const mayStart =
      last === "" ||
      REGEX_MAY_FOLLOW.has(last) ||
      REGEX_MAY_FOLLOW_WORD.test(src.slice(Math.max(0, i - 12), i).replace(/\s+$/, ""));
    if (!mayStart) continue;
    let j = i + 1;
    let inClass = false;
    for (; j < src.length; j++) {
      const d = src[j];
      if (d === "\\") {
        j++;
        continue;
      }
      if (d === "\n") break;
      if (d === "[") inClass = true;
      else if (d === "]") inClass = false;
      else if (d === "/" && !inClass) break;
    }
    if (j >= src.length || src[j] !== "/") continue;
    for (let k = i; k <= j; k++) if (out[k] !== "\n") out[k] = " ";
    i = j;
    last = "/";
  }
  return out.join("");
}

// The keys of a group's bucket object. Read rather than listed, so a bucket added
// to a group is covered by the rules below without anyone remembering to add it
// here. Quoted keys count: a bucket written `"orphan": ...` is still a bucket, and
// a reader that only saw bare keys would call that tree healthy. A file this
// cannot read is a violation, not silence.
function bucketNames(src, objectName) {
  const at = src.indexOf(`const ${objectName} = {`);
  if (at < 0) return null;
  const open = src.indexOf("{", at);
  const close = open < 0 ? -1 : matchBrace(src, open);
  if (close < 0) return null;
  const names = [...src.slice(open, close + 1).matchAll(/^\s*["']?([A-Za-z_$][\w$]*)["']?\s*:/gm)].map((m) => m[1]);
  return names.length ? names : null;
}

// Six ways a group of buckets stops being a group, each of them invisible to a
// reader that only reports what is on the mount line:
//   - a mount that keeps the group backstop and loses its bucket, so one busy
//     service refuses the others again;
//   - a mount that keeps its bucket and loses the backstop, so its traffic stops
//     counting against the group and one address's reach rises by a whole bucket;
//   - a bucket credited to a mount that is not its own, which reads as coverage
//     and is not;
//   - a bucket the file defines that no mount carries.
// Plus the ways the register and the table themselves go wrong: a wrapper that no
// longer applies its bucket, a wrapper this cannot read, a register entry for a
// bucket that no longer exists, and a group in the file that the table here does
// not name - the last of which is how the dashboard group sat outside every rule
// in this file for as long as it existed.
function limiterBucketProblems(root = ROOT) {
  const out = [];
  const relative = "apps/api-gateway/src/main.ts";
  const file = path.join(root, relative);
  if (!fs.existsSync(file)) return out;
  const src = fs.readFileSync(file, "utf8");
  // Comments blanked, then regex literals blanked, both length- and
  // line-preserving. Every read below runs on this: a brace walk over the raw text
  // takes an apostrophe in a comment, or a quote in a regex, for an opening quote
  // and loses the rest of the file; and a call left in a comment is not a call.
  const plain = blankRegexLiterals(stripComments(src));
  const mounts = gatewayLimiterMounts(root);
  const where = (prefix) => ({ file: relative, line: 0, method: "USE", path: prefix });
  const push = (rule, prefix, message) => out.push({ rule, route: where(prefix), message });
  const registered = (full) => LIMITER_WRAPPER_BUCKETS.find((entry) => entry.bucket === full);

  // The one thing that can leave a whole group unchecked while the run says ok.
  // Every rule below is written against LIMITER_GROUPS, so a group in this file
  // that the table does not name - the shape the dashboard group landed in - is
  // reported here instead of passing silently.
  const declaredBuckets = [...plain.matchAll(/const\s+([A-Za-z_$][\w$]*RouteLimiters)\s*=\s*\{/g)].map((m) => m[1]);
  const declaredBackstops = [...plain.matchAll(/const\s+([A-Za-z_$][\w$]*BackstopLimiter)\s*=/g)].map((m) => m[1]);
  for (const name of [...new Set([...declaredBuckets, ...declaredBackstops])]) {
    const known = LIMITER_GROUPS.some((group) => group.buckets === name || group.backstop === name);
    if (known) continue;
    push(
      "limiter-group-unregistered",
      "",
      `${relative} declares ${name}, which no group in this check's table names, so none of the group rules look at it; add the group to LIMITER_GROUPS with its backstop and its bucket object, or say here why it is not a group`,
    );
  }

  // Every limiter on every mount has to be accounted for. A group is a backstop
  // over per-mount buckets, so each mount's limiter list must be one of: a group
  // backstop, a bucket of a group, a wrapper registered here, or one of the
  // standalone limiters above. Anything else is reported - one limiter, two, or a
  // wrapper that applies both inside itself and shows the mount nothing. The rule
  // that enumerated the shapes a group can be built in was one shape short, and
  // the shape it missed is where the next group hides.
  const knownBuckets = new Set();
  for (const group of LIMITER_GROUPS) {
    for (const name of bucketNames(plain, group.buckets) || []) knownBuckets.add(`${group.buckets}.${name}`);
  }
  const accounted = (name) => {
    if (LIMITER_GROUPS.some((group) => group.backstop === name)) return true;
    if (knownBuckets.has(name)) return true;
    if (LIMITER_WRAPPER_BUCKETS.some((entry) => entry.wrapper === name)) return true;
    if (LIMITER_STANDALONE.some((entry) => entry.name === name)) return true;
    return false;
  };
  const mountArgs = gatewayMountArguments(root);
  for (const mount of mountArgs) {
    for (const name of mount.args) {
      if (accounted(name)) continue;
      push(
        "limiter-mount-unaccounted",
        mount.prefix,
        `the ${JSON.stringify(mount.prefix)} mount runs ${name}, which is not a group backstop, a bucket of a group, a wrapper registered here, or a standalone limiter this check names; if it is a group, add it to LIMITER_GROUPS, and if it is its own budget, add it to LIMITER_STANDALONE with what it is`,
      );
    }
  }
  // A standalone entry that no mount carries is a name kept for a limiter that is
  // gone, and it would make the next unknown limiter easy to wave through. This one
  // is about the file this repo ships, so it is not asked of a fixture tree.
  for (const entry of root === ROOT ? LIMITER_STANDALONE : []) {
    if (mountArgs.some((mount) => mount.args.includes(entry.name))) continue;
    push(
      "limiter-standalone-dead",
      "",
      `LIMITER_STANDALONE names ${entry.name}, which no mount in ${relative} carries any more; remove the entry with the limiter`,
    );
  }

  for (const group of LIMITER_GROUPS) {
    // A group the file never mentions is not in play here: these rules are about
    // the groups the gateway runs, and a fixture tree that carries one group is
    // not a tree with a missing group. The shipped file is held to carrying every
    // group in the table by the spec, so this skip cannot hide a group leaving it.
    if (!plain.includes(group.buckets) && !plain.includes(group.backstop)) continue;
    // The declaration, not a mention: deleting it leaves every mount line still
    // naming the backstop, so the rules below see coverage that cannot run.
    if (!new RegExp(`\\bconst\\s+${group.backstop}\\s*=`).test(plain)) {
      push(
        "limiter-backstop-undeclared",
        "",
        `${relative} no longer declares ${group.backstop}, which the group's mounts still name; the group has no backstop to run and this check cannot tell what bounds it`,
      );
    }
    const buckets = bucketNames(plain, group.buckets);
    if (!buckets) {
      push(
        "limiter-bucket-unreadable",
        "",
        `${relative} has no ${group.buckets} object this check can read, so it cannot tell whether the group's buckets are still mounted; the buckets are what stop one busy mount refusing the others`,
      );
      continue;
    }
    const prefix = `${group.buckets}.`;
    const bucketMounts = mounts.filter((mount) => mount.limiter.startsWith(prefix));
    const mounted = new Set(bucketMounts.map((mount) => mount.limiter));
    const carries = (p, limiter) => mounts.some((m) => m.prefix === p && m.limiter === limiter);

    for (const mount of mounts.filter((m) => m.limiter === group.backstop)) {
      if (!bucketMounts.some((other) => other.prefix === mount.prefix)) {
        push(
          "limiter-mount-bucket",
          mount.prefix,
          `the ${JSON.stringify(mount.prefix)} mount carries ${group.backstop} but no ${group.buckets} bucket, so this service shares the group's ceiling with every other mount again; mount its own bucket beside the backstop`,
        );
      }
    }

    for (const mount of bucketMounts) {
      if (!carries(mount.prefix, group.backstop)) {
        push(
          "limiter-mount-backstop",
          mount.prefix,
          `the ${JSON.stringify(mount.prefix)} mount carries ${mount.limiter} but no ${group.backstop}, so its traffic stops counting against the group's backstop and one address's reach across the group rises by a whole bucket; mount the backstop first`,
        );
      }
      // Which mount a bucket belongs to is the mount whose path names it. The last
      // segment has to name the bucket - `product` on /product, `orders` on
      // /order/api/get-recent-orders, `revenue` on /admin/api/dashboard/revenue -
      // and for a group whose buckets are named for the service, the first segment
      // has to be that name too, because /product/api/order-history names `order`
      // in its last segment while belonging to product.
      const name = mount.limiter.slice(prefix.length).toLowerCase();
      const segments = mount.prefix.toLowerCase().split("/").filter(Boolean);
      const first = segments[0] || "";
      const last = segments[segments.length - 1] || "";
      const namedByLast = last.includes(name);
      const namedByFirst = !group.firstSegment || first === name;
      if (!namedByLast || !namedByFirst) {
        const which = !namedByLast
          ? `its last segment ${JSON.stringify(last)} does not name it`
          : `its first segment ${JSON.stringify(first)} is not the service it is named for`;
        push(
          "limiter-bucket-wrong-mount",
          mount.prefix,
          `${mount.limiter} is mounted on ${JSON.stringify(mount.prefix)}, where ${which}; that bucket's budget is being spent by another service, and the service it names has none`,
        );
      }
    }

    for (const name of buckets) {
      const full = `${prefix}${name}`;
      if (mounted.has(full)) continue;
      const entry = registered(full);
      if (!entry) {
        push(
          "limiter-bucket-unmounted",
          "",
          `${full} is defined but no mount carries it and no wrapper is registered for it, so one of the group's buckets is spending nothing; mount it or say where it is applied`,
        );
        continue;
      }
      const body = wrapperBody(plain, entry.wrapper);
      if (body === null) {
        push(
          "limiter-bucket-exemption-unreadable",
          entry.mount,
          `the exemption for ${full} says ${entry.wrapper} applies it, but this check could not read that wrapper's body in ${relative}, so it cannot tell whether the bucket is applied at all; the wrapper is missing or in a shape this reader cannot follow`,
        );
        continue;
      }
      // The call anywhere in the body, not on the return line: applying it through
      // a named callback is idiomatic and still applies it. A call in a comment is
      // not one, and comments are already blanked here.
      if (!body.includes(entry.applied)) {
        push(
          "limiter-bucket-exemption-stale",
          entry.mount,
          `the exemption for ${full} says ${entry.wrapper} applies it, but that wrapper's body no longer calls it in ${relative}; the mount is running the group backstop alone. Text left in a comment does not count`,
        );
      }
    }
  }

  for (const entry of LIMITER_WRAPPER_BUCKETS) {
    const group = LIMITER_GROUPS.find((g) => g.name === entry.group);
    const name = group ? entry.bucket.slice(`${group.buckets}.`.length) : entry.bucket;
    const buckets = group ? bucketNames(plain, group.buckets) : null;
    if (buckets && buckets.includes(name)) continue;
    push(
      "limiter-bucket-exemption-dead",
      entry.mount,
      `the wrapper register names ${entry.bucket}, which ${relative} no longer defines; remove the entry with the bucket`,
    );
  }
  return out;
}

// ---------------------------------------------------------------------------
// The bound a baseline reason names
// ---------------------------------------------------------------------------
// An entry exists because the route carries no limiter of its own, so the reason
// is the only place that says what keeps the route from being called as fast as a
// client can call it. Until this rule the reason only had to be long enough and,
// for a read, to say what it reads: 71 of the 72 entries described the route and
// named no bound at all, so every line of the register left its one question
// unanswered. A reason now names a rate the path actually has, or a tighter bound
// that lives in code and says whose it is.
const RATE_IN_REASON = /\b(\d{1,5})\s*(?:a|an|per|\/)\s*(minute|second|hour|day|window)\b/gi;
// A number the handler's source owns has to sit in a rate shape, not merely appear
// in the file. Any controller holds a dozen numbers that mean something else - 400
// is an HTTP status, 5000 is a map size, 100 is a page cap - and a lane reading
// "capped at 100" can write "100 a minute" in the same entry. A bare presence check
// credited all of those; these four shapes are what a bound looks like in this repo.
const RATE_SHAPED_IN_SOURCE = [
  // MAX_PER_WINDOW = 120, SEEN_RATE_LIMIT = 120, maxPerWindow: 120
  (n) => new RegExp(`\\b[A-Za-z0-9_]*(?:MAX|LIMIT|RATE|BUDGET|QUOTA|CAP)[A-Za-z0-9_]*\\s*[:=]\\s*${n}\\b`, "i"),
  // max: 200, limit: 30, rate: 5, quota: 10
  (n) => new RegExp(`\\b(?:max|limit|rate|budget|quota|cap)\\s*[:=]\\s*${n}\\b`, "i"),
  // windowMs: 60000 - the window beside the number is the pair that makes a rate
  (n) => new RegExp(`\\bwindowMs\\s*[:=]\\s*${n}\\b`),
  // 120 * 1000 beside a window, or a call to a limiter factory carrying the number
  (n) => new RegExp(`\\b${n}\\s*\\*\\s*1000\\b`),
];

// The default max behind each limiter this repo builds, read out of the source
// rather than restated here: RATE_LIMIT_API_MAX with its 200 is a number that
// will move, and a copy of it in this file would go stale the day it did.
function limiterMaxima(root = ROOT) {
  const maxima = new Map();
  const read = (rel) => {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) return null;
    return blankRegexLiterals(stripComments(fs.readFileSync(file, "utf8")));
  };
  const GATEWAY_FILES = ["apps/api-gateway/src/rate-limiters.ts", "apps/api-gateway/src/main.ts"];
  const sources = GATEWAY_FILES.map((rel) => [rel, read(rel)]).filter(([, src]) => src !== null);
  // The max and the window it applies to, because a reason that says "200 an hour"
  // about a bucket that refills every minute understates the bound, and a rule that
  // compares numbers alone cannot see that.
  const windowOf = (call) => {
    const parts = call.split(",").map((part) => part.trim());
    const expr = /^(\d+)(?:\s*\*\s*(\d+))?$/.exec(parts[1] || "");
    if (!expr) return null;
    const ms = Number(expr[1]) * (expr[2] ? Number(expr[2]) : 1);
    return ms % 3600000 === 0 ? "hour" : ms % 60000 === 0 ? "minute" : ms % 1000 === 0 ? "second" : null;
  };
  const defaultOf = (call) => {
    const env = /limitFromEnv\(\s*["'][A-Z0-9_]+["']\s*,\s*(\d+)\s*\)/.exec(call);
    return env ? { max: Number(env[1]), window: windowOf(call) } : null;
  };
  // A variable that holds one limiter: `const webhookLimiter = createRateLimiter(...)`.
  // A factory: `const createApiRouteLimiter = (route) => createRateLimiter(...)`, whose
  // default is the default of every mount that uses it.
  for (const [, src] of sources) {
    const decl = /(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:\([^)]*\)\s*=>\s*)?([A-Za-z_$][\w$]*)\(/g;
    let m;
    while ((m = decl.exec(src))) {
      const open = src.indexOf("(", m.index + m[0].length - 1);
      const close = matchParen(src, open);
      if (close < 0) continue;
      const n = defaultOf(src.slice(open + 1, close));
      if (n !== null && !maxima.has(m[1])) maxima.set(m[1], n);
    }
  }
  // A variable that holds a factory's result: `const apiBackstopLimiter = createApiBackstopLimiter(...)`.
  // Its own call carries no limitFromEnv, so it inherits the factory's default.
  for (const [, src] of sources) {
    const alias = /(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\s*\(/g;
    let m;
    while ((m = alias.exec(src))) {
      if (!maxima.has(m[1]) && maxima.has(m[2])) maxima.set(m[1], maxima.get(m[2]));
    }
  }
  // An object of per-mount limiters: `const apiRouteLimiters = { product: createApiRouteLimiter(...) }`.
  // The mount names the object, so the object has to resolve to the factory's default.
  for (const [, src] of sources) {
    const obj = /const\s+([A-Za-z_$][\w$]*)\s*=\s*\{/g;
    let m;
    while ((m = obj.exec(src))) {
      const open = src.indexOf("{", m.index);
      const close = matchBrace(src, open);
      if (close < 0) continue;
      const literal = src.slice(open + 1, close);
      const factory = /(create[A-Za-z_$][\w$]*)\s*\(/.exec(literal);
      if (factory && maxima.has(factory[1]) && !maxima.has(m[1])) maxima.set(m[1], maxima.get(factory[1]));
    }
  }
  return maxima;
}

// The maxima a mount's limiter expression reaches. A wrapper like authRouteLimiter
// is a function that calls two limiters, so its body is read one hop and both
// numbers come back; that is the case the /api group is built from.
function boundMaximaOf(limiter, maxima, root = ROOT) {
  const head = String(limiter || "").split(".")[0];
  if (maxima.has(head)) return [maxima.get(head)];
  const file = path.join(root, "apps/api-gateway/src/main.ts");
  if (!fs.existsSync(file)) return [];
  const src = blankRegexLiterals(stripComments(fs.readFileSync(file, "utf8")));
  const body = wrapperBody(src, head);
  if (!body) return [];
  // A wrapper with branches (`/refresh-token` gets one limiter, the strict auth
  // paths another) would otherwise credit every branch's number to every route
  // behind it. What a request takes is the last return - the path that is not a
  // special case - so that is the part read.
  const lastReturn = body.lastIndexOf("return ");
  const fallthrough = lastReturn >= 0 ? body.slice(lastReturn) : body;
  const out = new Set();
  for (const token of fallthrough.match(/[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?/g) || []) {
    const inner = token.split(".")[0];
    if (inner !== head && maxima.has(inner)) out.add(maxima.get(inner));
  }
  return [...out];
}

function baselineBoundProblems(entry, mounts = gatewayLimiterMounts(), root = ROOT, handlerSource = "") {
  const out = [];
  const where = `${entry.method} ${entry.path}`;
  const reason = entry.reason || "";
  const maxima = limiterMaxima(root);
  // The mount that answers is the first whose prefix matches, in file order - the
  // same mount the exemption itself is credited to, so the numbers asked for here
  // are the numbers that actually run.
  const mount = mounts.find((m) => entry.path === m.prefix || entry.path.startsWith(`${m.prefix}/`));
  const limiters = mount ? [...new Set(mounts.filter((m) => m.prefix === mount.prefix).map((m) => m.limiter))] : [];
  const allowed = new Map();
  for (const name of limiters) for (const bound of boundMaximaOf(name, maxima, root)) allowed.set(bound.max, bound.window);
  const rates = [...reason.matchAll(RATE_IN_REASON)].map((m) => ({ n: Number(m[1]), unit: m[2].toLowerCase() }));
  // A number is owned by the code when it is a literal in the file the route's
  // handler is declared in - a module constant like MAX_PER_WINDOW is outside the
  // function and still that handler's bound. This replaced a keyword: an escape
  // that fired on the words "the handler" let any number through, including a
  // wrong one, which made the rule satisfiable by wording. A number the source
  // does not contain is a number somebody invented, and it fails whether or not
  // the sentence around it sounds like a bound.
  const inSource = (n) => RATE_SHAPED_IN_SOURCE.some((pattern) => pattern(n).test(handlerSource));
  // Three ways a rate can be wrong, reported apart so a test can tell them from each
  // other: a window the bucket does not count in, a number nobody has, and no rate at
  // all. One sentence for all of them let a case red through the wrong branch and
  // still look like proof.
  const wrongWindow = rates.filter((rate) => allowed.has(rate.n) && allowed.get(rate.n) && rate.unit !== allowed.get(rate.n));
  const unknown = rates.filter((rate) => !allowed.has(rate.n) && !inSource(rate.n));
  if (rates.length && !wrongWindow.length && !unknown.length) return out;
  const rateText = (n, unit) => `${n} ${unit === "hour" ? "an hour" : `a ${unit}`}`;
  const has = allowed.size
    ? [...allowed.entries()].sort((a, b) => a[0] - b[0]).map(([n, w]) => rateText(n, w || "window")).join(" and ")
    : "no max this check could read for the limiter on that mount";
  const problems = [];
  if (wrongWindow.length) {
    const asWritten = wrongWindow.map((rate) => rateText(rate.n, rate.unit)).join(" and ");
    const asCounted = [...new Set(wrongWindow.map((rate) => rateText(rate.n, allowed.get(rate.n))))].join(" and ");
    problems.push(`${asWritten} where the path's bucket counts ${asCounted}`);
  }
  if (unknown.length) {
    problems.push(
      `${unknown.map((rate) => rateText(rate.n, rate.unit)).join(" and ")} which is neither a rate the path has (${has}) nor a number in a rate shape in the source of the handler the route binds (MAX_PER_WINDOW = N, max: N, limit: N, windowMs: N)${handlerSource ? "" : ", and this check could not read that source, so it cannot credit the number and fails closed"}`,
    );
  }
  out.push({
    rule: "limiter-exemption-bound",
    message: !rates.length
      ? `${where} is exempt because the edge limits its mount, but its reason names no rate at all - the limiters on ${JSON.stringify(mount ? mount.prefix : "")} are ${has}. A reason that describes the route is not one a reader can hold the entry to, so say which does the work, the scope or the bucket, and put the number next to it`
      : `${where} is exempt because the edge limits its mount, but its reason names ${problems.join("; and ")}. A number a reason quotes has to be a bound a reader can look up, in the shape the code states it`,
  });
  return out;
}

// The text a code-owned bound can be found in: the file the route's handler is
// declared in, since a module constant (MAX_PER_WINDOW = 120) is that handler's
// bound even though it sits outside the function. Falls back to the handler body
// when the file cannot be read, and returns "" when neither can, which the rule
// treats as no source at all.
function handlerSourceOf(route, root = ROOT) {
  if (!route) return "";
  const hb = handlerBody(root, route.file, route.handler);
  if (!hb || hb.error) return "";
  const file = hb.rel ? readStripped(root, hb.rel) : null;
  return file || hb.body || "";
}


function limiterProblems(entry, mounts = gatewayLimiterMounts(), owningService = null, root = ROOT, route = null) {
  const out = [];
  const where = `${entry.method} ${entry.path}`;
  const add = (rule, message) => out.push({ rule, message });
  if (!LIMITER_BASES.has(entry.basis)) {
    add("limiter-exemption-basis", `${where} has basis ${JSON.stringify(entry.basis)}, which this check cannot prove; the only basis it proves is edge-limiter`);
  }
  const isRead = entry.method === "GET" || entry.method === "HEAD";
  if (!entry.reason || entry.reason.trim().length < 12) {
    add(
      "limiter-exemption-basis",
      `${where} needs a reason naming what the route ${isRead ? "reads" : "writes"}`,
    );
  } else if (isRead && !/\b(?:reads|lists|returns|serves)\b/.test(entry.reason)) {
    // A length check alone accepted "the edge limiter bounds it", which names
    // nothing. A read entry has to say what it reads, so the next person can tell
    // whether the reason still describes the handler.
    add(
      "limiter-exemption-basis",
      `${where} needs a reason saying what the route reads - start it with "reads", or use lists/returns/serves - because a reason that only says what bounds it cannot be checked against the handler later`,
    );
  }
  // The mount Express actually reaches is the FIRST one whose path matches, in
  // file order. Longest-prefix would credit a mount registered below one that
  // already answered, which is coverage that never runs.
  const mount = mounts.find(
    (m) => entry.path === m.prefix || entry.path.startsWith(`${m.prefix}/`),
  );
  if (!mount) {
    add("limiter-exemption-basis", `${where} is exempt because the edge limits its mount, but no limiter is mounted on that path in apps/api-gateway/src/main.ts; give the route its own limiter or restore the mount`);
  } else if (!mount.service) {
    // Fail closed. A target this check cannot read is the one case it cannot
    // prove, and staying quiet on it is how an unproven entry ships: the mount
    // would be credited with no comparison at all. Both spellings are read -
    // `services.x` and `process.env.X_SERVICE_URL` - so naming the target is
    // cheap, and a mount that hides it in a variable is asked to stop.
    add("limiter-mount-target", `${where} is exempt because the edge limits its mount, but the mount ${JSON.stringify(mount.prefix)} does not say which service it proxies to, so this check cannot tell whether that limiter bounds this route; name the target as services.x or process.env.X_SERVICE_URL`);
  } else if (!owningService) {
    add("limiter-mount-target", `${where} is credited to the mount ${JSON.stringify(mount.prefix)}, but its route file is not under apps/<service>/src, so this check cannot tell which service owns it`);
  } else if (mount.service !== owningService) {
    // The limiter runs, but in front of another service: the request is bounded
    // by a mount that then proxies somewhere the route does not exist.
    add("limiter-mount-target", `${where} lives in ${owningService}-service but the mount ${JSON.stringify(mount.prefix)} it is credited to proxies to ${mount.service}; the limiter bounds a request that never reaches this route`);
  }
  out.push(...baselineBoundProblems(entry, mounts, root, handlerSourceOf(route, root)));
  return out;
}

// ---------------------------------------------------------------------------
// Reading the route files
// ---------------------------------------------------------------------------

const METHODS = ["get", "post", "put", "patch", "delete", "all", "use"];

function splitTopLevel(src) {
  const out = [];
  let depth = 0;
  let cur = "";
  let quote = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      cur += c;
      if (c === quote && src[i - 1] !== "\\") quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      cur += c;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      depth++;
      cur += c;
      continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      depth--;
      cur += c;
      continue;
    }
    if (c === "," && depth === 0) {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out.map((s) => s.trim());
}

function matchParen(src, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === quote && src[i - 1] !== "\\") quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

const lineOf = (src, index) => src.slice(0, index).split("\n").length;

function middlewareNames(args) {
  return args.map((a) => a.replace(/\([\s\S]*$/, "").trim()).filter(Boolean);
}

function guardsOf(names) {
  return names.filter((n) => GUARDS[n]).map((n) => GUARDS[n]);
}

// Which local names in this file were imported from another file, and from
// where. Only used to tell a nested router mounted from its own route file
// (whose routes are read there) from a router defined in this same file (whose
// routes are read nowhere).
function routerImportsOf(src, file, root) {
  const imports = new Map();
  const re = /import\s+([\s\S]*?)\s+from\s+["']([^"']+)["']/g;
  let m;
  while ((m = re.exec(src))) {
    const spec = m[2];
    if (!spec.startsWith(".")) continue;
    const base = path.resolve(path.dirname(file), spec);
    const found = [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")].find(
      (candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile(),
    );
    if (!found) continue;
    const target = relPath(root, found);
    const clause = m[1].trim();
    const named = /\{([\s\S]*)\}/.exec(clause);
    const defaultName = clause.replace(/\{[\s\S]*\}/, "").replace(/^type\s+/, "").split(",")[0].trim();
    if (/^[A-Za-z_$][\w$]*$/.test(defaultName)) imports.set(defaultName, target);
    if (named) {
      for (const part of named[1].split(",")) {
        const local = part.trim().split(/\s+as\s+/).pop();
        if (local && /^[A-Za-z_$][\w$]*$/.test(local)) imports.set(local, target);
      }
    }
  }
  return imports;
}

// Reads one file. Returns the routes it registers, the `router.use(...)` base
// guards with the line they appear on, and the constructs the reader cannot
// follow - which the caller turns into violations rather than dropping.
function readFile(file, prefix, root = ROOT) {
  const src = fs.readFileSync(file, "utf8");
  const rel = path.relative(root, file).split(path.sep).join("/");
  // Comments are blanked before any of this is read. A comment is not code, and
  // this reader walks text: an apostrophe in a prose comment opened a string that
  // never closed, so every paren after it was skipped and a correct registration
  // was reported as unclosed - the same shape that would let a commented-out
  // registration be read as real. The stripped source keeps the file's length and
  // line numbers, so every index below still names the line it named, and string
  // literals are left alone. It goes through stripForFile rather than
  // stripComments so a .tsx file keeps the treatment the rest of this check gives
  // it.
  const code = stripForFile(rel, src);
  const rows = [];
  const unsupported = [];
  const routerImports = routerImportsOf(src, file, root);
  // Routers built in this file. A mount of one of these is the quietest hole
  // there is: the routes are registered on a name this reader does not follow,
  // and the mount looks like an ordinary nested router.
  const localRouters = new Set();
  const built = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:express\s*\.\s*)?Router\s*\(/g;
  let builtMatch;
  while ((builtMatch = built.exec(code))) localRouters.add(builtMatch[1]);

  // `router.route("/x").get(h).post(h2)` registers routes the scan below never
  // sees, and a chain is exactly where a guard goes missing, so the file is
  // refused instead of half-read.
  const chain = /\.route\s*\(/g;
  let chained;
  while ((chained = chain.exec(code))) {
    unsupported.push({
      file: rel,
      line: lineOf(src, chained.index),
      message: "registers a route with router.route(...), which this check cannot read; register it with router.get/post/... so its guard is checked",
    });
  }

  // `router["get"](...)` registers a route the scan below never sees, for the
  // same reason a chain is refused: bracket access is how a registration goes
  // missing while the file still looks read.
  const bracket = /\b(router|app)\s*\[\s*["'`]([A-Za-z]+)["'`]\s*\]\s*\(/g;
  let bracketed;
  while ((bracketed = bracket.exec(code))) {
    unsupported.push({
      file: rel,
      line: lineOf(src, bracketed.index),
      message: `registers a route with ${bracketed[1]}["${bracketed[2]}"](...), which this check cannot read; register it with ${bracketed[1]}.${bracketed[2]}(...) so its guard is checked`,
    });
  }

  const re = new RegExp(`\\b(router|app)\\.(${METHODS.join("|")})\\s*\\(`, "g");
  let m;
  while ((m = re.exec(code))) {
    const open = m.index + m[0].length - 1;
    const close = matchParen(code, open);
    if (close < 0) {
      unsupported.push({ file: rel, line: lineOf(src, m.index), message: `${m[2]}() is not closed on a line this reader can follow` });
      continue;
    }
    const args = splitTopLevel(code.slice(open + 1, close - 1));
    if (args.length === 0) continue;
    const pathLit = /^["'`]([^"'`]*)["'`]$/.exec(args[0]);
    if (!pathLit) {
      if (m[2] === "use") {
        const only = args.length === 1 ? args[0].trim() : "";
        if (/^[A-Za-z_$][\w$]*$/.test(only)) {
          const importedFrom = routerImports.get(only);
          // `router.use(XRouter)` mounts a router at "/". When XRouter comes
          // from a route file MOUNT names, that file carries its routes; when it
          // is built in this one, nothing reads them.
          if (localRouters.has(only)) {
            unsupported.push({
              file: rel,
              line: lineOf(src, m.index),
              message: `${only} is a router built in this file and mounted with no path; this check only follows router. and app., so the routes on it are read by nothing - register them on router itself`,
            });
            continue;
          }
          if (importedFrom !== undefined && MOUNT[importedFrom] !== undefined) continue;
        }
        // `router.use(middleware)` with no path: the file's base guard, which
        // applies to the routes registered after it and to nothing above it.
        rows.push({
          base: true,
          guards: guardsOf(middlewareNames(args)),
          middleware: middlewareNames(args),
          file: rel,
          line: lineOf(src, m.index),
        });
        continue;
      }
      // A route whose path is a variable is a route nobody can read here.
      unsupported.push({
        file: rel,
        line: lineOf(src, m.index),
        message: `${m[2]}(...) is registered with a path that is not a string literal, so its mount and guard cannot be checked`,
      });
      continue;
    }
    // A nested router mount is only readable when its routes live in a file
    // MOUNT names. Keying that on the variable's name was not enough: a router
    // called probeInner escaped the /Router$/ test and its routes were read by
    // nothing, twice over - once at this mount and once at the scan above,
    // which only follows `router.` and `app.`.
    // Scoped to route files: a service main mounts path-scoped middleware
    // (a raw body parser for the Stripe webhook, rate limiters) and that is not
    // a router registration. What this rule exists for is a router mount inside
    // a route file, where the routes it carries are the ones nobody reads.
    if (m[2] === "use" && args.length === 2) {
      const mounted = args[1].trim();
      if (/^[A-Za-z_$][\w$]*$/.test(mounted)) {
        const importedFrom = routerImports.get(mounted);
        // A router built in this same file, mounted here. Refused whatever the
        // file is: order-service's main is in APP_LEVEL and the gateway forwards
        // /order unauthenticated, so a router built there and mounted on the app
        // hides its routes exactly as one built in a route file would.
        if (localRouters.has(mounted)) {
          unsupported.push({
            file: rel,
            line: lineOf(src, m.index),
            message: `${mounted} is a router built in this file and mounted at ${pathLit[1]}; this check only follows router. and app., so the routes on it are read by nothing - register them on router itself`,
          });
          continue;
        }
        if (importedFrom !== undefined && MOUNT[importedFrom] !== undefined) continue;
        // In a route file, a mount that is neither local nor a MOUNT import is
        // the same hole; in a service main it is a middleware mount and not a
        // router registration.
        if (MOUNT[rel] !== undefined) {
          unsupported.push({
            file: rel,
            line: lineOf(src, m.index),
            message: `${mounted} is mounted at ${pathLit[1]} but is not imported from a route file in MOUNT, so nothing reads the routes it carries; import it from its own route file or register its routes here`,
          });
          continue;
        }
      } else if (MOUNT[rel] !== undefined) {
        // `use("/x", require("./y").default)` is a mount this reader cannot
        // follow either; the silent continue was the same hole in another shape.
        unsupported.push({
          file: rel,
          line: lineOf(src, m.index),
          message: `use(${pathLit[1]}, ...) mounts something that is not a bare identifier, which this check cannot follow; mount an imported router or register the routes here`,
        });
        continue;
      }
    }
    if (m[2] === "use") continue;
    const rest = args.slice(1);
    const mw = middlewareNames(rest.slice(0, -1));
    rows.push({
      method: m[2].toUpperCase(),
      path: prefix + pathLit[1],
      guards: guardsOf(mw),
      middleware: mw,
      otherMiddleware: mw.filter(
        (n) => !GUARDS[n] && !NON_GUARD.test(n) && !NON_GUARD_NAMES.has(n),
      ),
      handler: (rest.length ? rest[rest.length - 1] : "(none)").replace(/\s+/g, " ").slice(0, 60),
      middleware: mw,
      file: rel,
      line: lineOf(src, m.index),
    });
  }

  const baseUses = rows.filter((r) => r.base);
  const routes = rows
    .filter((r) => !r.base)
    .map((r) => {
      // Only the base guards registered above this route: Express runs the
      // middleware in registration order, so a `use` placed below a route never
      // runs for it.
      const base = baseUses.filter((b) => b.line < r.line).flatMap((b) => b.guards);
      const guards = [...new Set([...base, ...r.guards])];
      return { ...r, guards, viaRouterUse: base.length > 0 && guards.length === base.length };
    });

  return { routes, unsupported, bases: baseUses };
}

const relPath = (root, file) => path.relative(root, file).split(path.sep).join("/");

// Every route file on disk, so a file nobody mounted is a violation instead of a
// file that never gets read.
function routeFilesOnDisk(root = ROOT) {
  const appsDir = path.join(root, "apps");
  if (!fs.existsSync(appsDir)) return [];
  const files = [];
  // A subdirectory of src/routes is an ordinary refactor (routes/v2,
  // routes/admin, routes/internal). A route file is a route file wherever it
  // sits, so the walk goes all the way down: reading one level made a whole
  // directory invisible, and the check reported nothing about it.
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) files.push(relPath(root, full));
    }
  };
  for (const app of fs.readdirSync(appsDir)) {
    const dir = path.join(appsDir, app, "src", "routes");
    if (!fs.existsSync(dir)) continue;
    walk(dir);
  }
  return files.sort();
}

function serviceMainsOnDisk(root = ROOT) {
  const appsDir = path.join(root, "apps");
  if (!fs.existsSync(appsDir)) return [];
  return fs
    .readdirSync(appsDir)
    .map((app) => relPath(root, path.join(appsDir, app, "src", "main.ts")))
    .filter((rel) => fs.existsSync(path.join(root, rel)))
    .sort();
}

function collectRoutes(root = ROOT) {
  const routes = [];
  const violations = [];
  const bases = [];

  for (const rel of routeFilesOnDisk(root)) {
    const prefix = MOUNT[rel];
    if (prefix === undefined) {
      violations.push({
        route: { file: rel, line: 0, method: "", path: "" },
        rule: "unmounted-route-file",
        message: `${rel} registers routes but has no entry in MOUNT, so none of them is checked; add it with the path the gateway serves it on`,
      });
      continue;
    }
    const read = readFile(path.join(root, rel), prefix, root);
    routes.push(...read.routes);
    // A route file's own `router.use(...)` bases, so the router-level token rule
    // can see them; the routes they apply to live in the same file.
    bases.push(...(read.bases ?? []));
    violations.push(...read.unsupported.map((u) => ({ route: { file: u.file, line: u.line, method: "", path: "" }, rule: "unsupported-construct", message: u.message })));
    // A file in MOUNT that yields nothing is the quiet version of a hole: the
    // handler count drops and the check still says ok. Renaming the router
    // variable in cart.routes.ts took the count from 267 to 262 and nothing
    // noticed, so a mounted file with no route in it is a violation.
    if (read.routes.length === 0 && read.unsupported.length === 0) {
      violations.push({
        route: { file: rel, line: 0, method: "", path: "" },
        rule: "mounted-file-no-routes",
        message: `${rel} is in MOUNT but this reader found no route in it; a renamed router variable hides every route in the file`,
      });
    }
  }

  const declared = new Map(APP_LEVEL.map((entry) => [entry.file, entry]));
  for (const rel of serviceMainsOnDisk(root)) {
    const entry = declared.get(rel);
    const prefix = entry ? entry.prefix : "";
    const read = readFile(path.join(root, rel), prefix, root);
    bases.push(...(read.bases ?? []));
    violations.push(...read.unsupported.map((u) => ({ route: { file: u.file, line: u.line, method: "", path: "" }, rule: "unsupported-construct", message: u.message })));
    for (const route of read.routes) {
      const own = route.path.slice(prefix.length) || "/";
      if (NON_API_APP_PATHS.some((rule) => rule.test.test(own))) continue;
      if (entry) {
        routes.push({ ...route, appLevel: true });
        continue;
      }
      violations.push({
        route: { ...route, appLevel: true },
        rule: "unregistered-app-route",
        message: `${route.method} ${route.path} is registered on the app in ${rel} and has no APP_LEVEL entry, so nothing checks its guard`,
      });
    }
  }
  return { routes, violations, bases };
}

// ---------------------------------------------------------------------------
// The rules
// ---------------------------------------------------------------------------

// The guard a mount implies, for every method under it.
const MOUNT_RULES = [
  { prefix: "/admin/api", guards: ["admin"], why: "the admin surface: an operator's data" },
  { prefix: "/seller/api", guards: ["seller", "seller+verified"], why: "the seller surface: another shop's rows must not be reachable" },
  { prefix: "/order/api", guards: ["auth", "auth+fresh"], why: "an order belongs to someone" },
  { prefix: "/chatting/api", guards: ["auth", "auth+fresh"], why: "a conversation belongs to its participants" },
  { prefix: "/recommendation/api", guards: ["auth", "auth+fresh"], why: "the recommendation is built for a signed-in buyer" },
];

// Paths whose guard is implied by what they act on, whatever the mount.
const PATH_RULES = [
  { test: /^\/blogs\/admin/, guards: ["admin"], why: "blog moderation" },
  { test: /^\/blogs\/(my-blogs|upload-image)/, guards: ["seller", "seller+verified"], why: "a seller's own posts" },
  { test: /^\/blogs\/[^/]+$/, methods: ["PUT", "DELETE"], guards: ["seller", "seller+verified"], why: "editing or deleting a post" },
  { test: /^\/product\/api\/admin-/, guards: ["admin"], why: "product moderation" },
  {
    test: /^\/product\/api\/(create-product|update-product|delete-product|restore-product|upload-product-image|delete-product-image|create-discount-code|delete-discount-code|get-shop-products|get-seller-categories|get-discount-codes)/,
    guards: ["seller", "seller+verified"],
    why: "a seller's own catalogue",
  },
  { test: /^\/order\/api\/admin-/, guards: ["admin"], why: "operator order actions" },
  { test: /^\/order\/api\/analytics\/admin-/, guards: ["admin"], why: "operator analytics" },
  { test: /^\/order\/api\/cases\/[^/]+\/(decision|settle-refund|reopen|clear-unattributed|admin-request)$/, guards: ["admin"], why: "a case is decided by an operator" },
  { test: /^\/order\/api\/cases$/, methods: ["GET"], guards: ["admin"], why: "the operator's case queue" },
  // Buyer routes on the order mount: the actor must be a customer, and
  // hasUserAccount is what refuses a seller session.
  {
    test: /^\/order\/api\/(get-user-orders|help-request|create-payment|verify-payment-session|confirm-cod-order|cancel-order|confirm-delivery|dispute-delivery|verify-coupon)$/,
    guards: ["user-account"],
    why: "the buyer's own order",
  },
  { test: /^\/order\/api\/cases$/, methods: ["POST"], guards: ["user-account"], why: "a buyer opens a case" },
  { test: /^\/order\/api\/help-request\/[^/]+$/, guards: ["user-account"], why: "the buyer's own help request" },
];

// ---------------------------------------------------------------------------
// Proving a signed-webhook or signed-link entry
// ---------------------------------------------------------------------------
// These two bases say "the credential is checked in the handler". That is not a
// guard the chain carries, so the checker reads the code for it: the handler the
// route binds must call the check (not mention it), the call must survive with
// comments stripped, and the wiring the claim depends on must be in place.
// What is proven: the call exists in the bound handler's own body, and (for the
// webhook) the raw parser comes before any JSON parser. What is not: that the
// call's result is acted on, or that the secret is set. A declaration the
// checker cannot read is a problem, not a pass.

// The same text with the inside of every string replaced by spaces, so a call
// named in a log line or a message is not read as a call.
function blankStrings(src) {
  let out = "";
  let quote = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === "\\") {
        out += "  ";
        i++;
      } else if (c === quote) {
        quote = null;
        out += c;
      } else out += c === "\n" ? "\n" : " ";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    out += c;
  }
  return out;
}

// The index of the semicolon that ends the statement starting at `from`, or -1 when this
// reader cannot find one. Strings are blanked first, so a ";" inside one does not end it.
function statementEnd(src, from) {
  const scan = blankStrings(src);
  let depth = 0;
  for (let i = from; i < scan.length; i++) {
    const c = scan[i];
    if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") {
      if (depth === 0) return -1;
      depth--;
    } else if (c === ";" && depth === 0) return i;
  }
  return -1;
}

// The text between the bracket at `open` and its match.
function balanced(src, open) {
  const pair = { "(": ")", "{": "}" }[src[open]];
  let depth = 0;
  let quote = null;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === src[open]) depth++;
    else if (c === pair && --depth === 0) return src.slice(open + 1, i);
  }
  return null;
}

// How many brackets are open at `at`, over a source whose strings have been blanked by
// blankStrings (so a brace inside a string does not count). Zero is the top level of the
// file; a declaration inside a function or a block is deeper than that.
function depthIn(scan, at) {
  let depth = 0;
  for (let i = 0; i < at && i < scan.length; i++) {
    const c = scan[i];
    if (c === "{" || c === "(" || c === "[") depth++;
    else if (c === "}" || c === ")" || c === "]") depth--;
  }
  return depth;
}

// A component file is read as it is, because the comment walker cannot read JSX.
// It knows strings, so a `//` inside one is safe, but JSX text is neither a
// string nor a comment: a `//` in it would blank the rest of that line, and an
// apostrophe in it would open a quote that never closes and leave the rest of
// the file unstripped. Either way the walker is being handed a file it cannot
// read. Reading .tsx unstripped costs the other direction - a commented-out
// registration in a component file can be read as real, which turns a run red -
// and that is the direction to fail in: a red run is someone reading a line, a
// dropped registration is a route nobody checks. Nothing registers a route or
// names a proof file in a .tsx today, so this changes no verdict now; it removes
// the reader's dependence on that staying true.
function stripForFile(rel, src) {
  return /\.tsx$/.test(rel) ? src : stripComments(src);
}

function readStripped(root, rel) {
  const file = path.join(root, rel);
  return fs.existsSync(file) ? stripForFile(rel, fs.readFileSync(file, "utf8")) : null;
}

function resolveImport(root, fromRel, spec) {
  if (!spec.startsWith(".")) return null;
  const base = path.posix.join(path.posix.dirname(fromRel), spec);
  for (const candidate of [`${base}.ts`, `${base}/index.ts`]) {
    if (fs.existsSync(path.join(root, candidate))) return candidate;
  }
  return null;
}

// The body of the function `name` declares, found from the file that registers
// the route: its own declaration, its import, a re-export, up to five hops.
function escapeForRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// The body of `name` when it is a property of an object literal in this file.
//
// Two spellings, and both are only read inside a block (bracket depth above zero): `name: async
// (x) => {...}`, `name: (x) => expr`, `name: function (x) {...}`, and method shorthand
// `name(x) {...}`. At depth zero the first is a variable declaration the declaration search above
// has already looked for and the second would be a call, so the depth test - not a naming
// convention - is what keeps the two apart. The method form also requires the closing paren to be
// followed by `{`, which a call's line does not have.
//
// The depth test is defensive and it is NOT pinned by a case, which is worth knowing rather than
// assuming: every depth-zero shape that could match is already excluded by the terminator test
// below (a labelled block `name: { ... }` has no `=>` before its closing brace) or by the `{`
// test on the method form (a call line ends in `;`). Measured: removing `depthIn(...) !== 0` from
// the property branch leaves the checker's 130 cases green, and the only constructible depth-zero
// `name: value` line - a labelled block at the top level - still does not change any answer. It
// stays because the invariant it states ("only inside a block") is the one the rest of this
// function reasons from, and a case for it would have to be a contrived shape that proves nothing
// about real code.
//
// Why it is here: a helper written this way was an unresolvable name, and an unresolvable name is
// treated as outside this reader's claim - so a basis saying "no write is reachable from the
// handler" printed ok on a handler whose helper writes a row. Found by a reviewer on #1727 and
// pinned by the fixture case that calls helpers.saveShopName().
function objectLiteralBody(src, name) {
  const safe = escapeForRegExp(name);
  const scan = blankStrings(src);
  const tries = [];
  for (const m of src.matchAll(new RegExp(`^[ \\t]*${safe}[ \\t]*:[ \\t]*`, "gm"))) {
    if (depthIn(scan, m.index) !== 0) tries.push({ at: m.index + m[0].length, form: "property" });
  }
  for (const m of src.matchAll(new RegExp(`^[ \\t]*(?:async[ \\t]+)?${safe}[ \\t]*(\\()`, "gm"))) {
    if (depthIn(scan, m.index) !== 0) tries.push({ at: m.index + m[0].length - 1, form: "method" });
  }
  for (const attempt of tries) {
    if (attempt.form === "method") {
      const inner = balanced(src, attempt.at);
      if (inner === null) continue;
      const after = attempt.at + inner.length + 2;
      const braceAt = src.indexOf("{", after);
      if (braceAt < 0 || src.slice(after, braceAt).trim() !== "") continue;
      const body = balanced(src, braceAt);
      if (body !== null) return body;
      continue;
    }
    const rest = src.slice(attempt.at);
    if (/^function\b/.test(rest)) {
      const open = src.indexOf("(", attempt.at);
      if (open < 0) continue;
      const inner = balanced(src, open);
      if (inner === null) continue;
      const after = open + inner.length + 2;
      const braceAt = src.indexOf("{", after);
      if (braceAt < 0) continue;
      const body = balanced(src, braceAt);
      if (body !== null) return body;
      continue;
    }
    // An arrow, and only an arrow: `name: someFunction` is an alias this reader does not follow,
    // and a `=>` after the value's own terminator belongs to something else.
    const arrow = src.indexOf("=>", attempt.at);
    const terminator = [",", ";", "}"]
      .map((c) => src.indexOf(c, attempt.at))
      .filter((i) => i >= 0)
      .sort((a, b) => a - b)[0];
    if (arrow < 0 || (terminator !== undefined && arrow > terminator)) continue;
    if (/^[ \t\r\n]*\{/.test(src.slice(arrow + 2))) {
      const body = balanced(src, src.indexOf("{", arrow));
      if (body !== null) return body;
    } else {
      // A concise arrow that is an object property ends at a `,` or the closing `}`, not at a
      // `;` - `statementEnd` looks for a semicolon and returned -1 here, so the body came back
      // unread and the write in it was invisible. Measured on the fixture: the property form read
      // as no body until this looked for the value's own terminator.
      const end = objectValueEnd(src, arrow + 2);
      if (end > 0) return src.slice(arrow + 2, end);
    }
  }
  return null;
}

// Where an object-literal value ends: the first `,` or `}` at the value's own depth, or a `;` if
// one comes first. -1 when the file ends inside it.
function objectValueEnd(src, from) {
  const scan = blankStrings(src);
  let depth = 0;
  let quote = null;
  for (let i = from; i < scan.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) return c === "}" ? i : -1;
      depth--;
    } else if ((c === "," || c === ";") && depth === 0) return i;
  }
  return -1;
}

function handlerBody(root, fromRel, name, aliasHops = 0) {
  // A handler written inline on the registration is not a name at all. Building a
  // pattern out of it threw "Invalid regular expression" and lost the route name
  // in a stack trace, which is worse than reporting that it cannot be read.
  if (!/^[A-Za-z_$][\w$]*$/.test(String(name || ""))) {
    return { error: `${String(name || "").slice(0, 40)} is not a plain identifier, so this reader cannot look it up` };
  }
  const safe = escapeForRegExp(name);
  let rel = fromRel;
  for (let hop = 0; hop < 6; hop++) {
    const src = readStripped(root, rel);
    if (src === null) return { error: `${rel} cannot be read` };
    // The declaration of that name at the top level of the file, at any indentation.
    //
    // Anchored to the start of a line, because unanchored this matched the first
    // declaration of that name anywhere in the file - including one nested inside a
    // function - so a shadowed name above the real handler was credited instead of it,
    // and an unguarded read passed quietly. Indentation cannot tell those two apart, so
    // the anchor keeps every candidate and the first one whose bracket depth is zero is
    // the declaration read; a declaration inside a block is skipped and the search goes
    // on. A declaration this cannot find fails closed, and the message says what was
    // looked for: a line that starts a declaration of that name, at any indentation,
    // outside any block.
    const declPattern = new RegExp(
      `^[ \\t]*(?:export\\s+)?(?:const|let|function|async\\s+function)\\s+${safe}\\b`,
      "gm",
    );
    const scan = blankStrings(src);
    let decl = null;
    for (const candidate of src.matchAll(declPattern)) {
      if (depthIn(scan, candidate.index) === 0) {
        decl = candidate;
        break;
      }
    }
    if (decl) {
      let open = -1;
      if (/function/.test(decl[0])) {
        const params = src.indexOf("(", decl.index);
        const inner = balanced(src, params);
        open = inner === null ? -1 : src.indexOf("{", params + inner.length + 2);
      } else {
        const arrow = src.indexOf("=>", decl.index);
        if (arrow >= 0) {
          if (/^\s*\{/.test(src.slice(arrow + 2))) open = src.indexOf("{", arrow);
          else {
            // A concise arrow has no braces: its body is the expression between the arrow and
            // the semicolon that ends the statement. Reading it matters - without it the body
            // came back "cannot be read", and the write check treated that as "no write".
            const end = statementEnd(src, arrow + 2);
            if (end < 0) return { error: `${name} is declared in ${rel} but its body cannot be read` };
            return { body: src.slice(arrow + 2, end), rel };
          }
        }
      }
      const body = open < 0 ? null : balanced(src, open);
      if (body !== null) return { body, rel };
      // `const X = Y` where Y is the real handler. One hop, because that is the
      // style the repository uses to re-export a controller under a second name;
      // more than one is a chain nobody can follow by reading either.
      const alias = new RegExp(
        `(?:export\\s+)?(?:const|let)\\s+${safe}\\s*(?::[^=]+)?=\\s*([A-Za-z_$][\\w$]*)\\s*;`,
      ).exec(src);
      if (alias && aliasHops < 1) return handlerBody(root, rel, alias[1], aliasHops + 1);
      return { error: `${name} is declared in ${rel} but its body cannot be read` };
    }
    // A helper that is a property of an object literal in this module. Before this, the name was
    // unresolvable here and the reader treated it as outside its claim, which is how a basis that
    // says "no write is reachable" stayed green over a helper that writes one.
    const propertyBody = objectLiteralBody(src, name);
    if (propertyBody !== null) return { body: propertyBody, rel };
    const named = new RegExp(`(?:import|export)\\s*\\{[^}]*\\b${safe}\\b[^}]*\\}\\s*from\\s*['"]([^'"]+)['"]`).exec(src);
    const barrel = named
      ? null
      : new RegExp(`export\\s*\\*\\s*from\\s*['"]([^'"]+)['"]`).exec(src);
    const next = named
      ? resolveImport(root, rel, named[1])
      : barrel
        ? resolveImport(root, rel, barrel[1])
        : null;
    if (!next) {
      return {
        error: `${name} is not declared at the top level of ${rel} (no line starts a declaration of it, at any indentation, outside a block) and no relative import or re-export of it leads to a declaration`,
      };
    }
    rel = next;
  }
  return { error: `${name} is re-exported through too many files` };
}

function proofProblems(entry, root) {
  const where = `${entry.method} ${entry.path}`;
  const proof = entry.proof;
  if (!proof) return [`${where} is ${entry.basis} but carries no proof; a signed claim has to be read from the code`];
  const out = [];
  const src = readStripped(root, proof.file);
  if (src === null) return [`${where} proof names ${proof.file}, which cannot be read`];
  const app = APP_LEVEL.find((a) => a.file === proof.file);
  const prefix = app ? app.prefix : MOUNT[proof.file] || "";
  if (prefix + proof.route !== entry.path) {
    out.push(`${where} proof registers ${proof.route} in ${proof.file}, which is not this entry's path`);
  }
  const reg = new RegExp(`\\b(?:app|router)\\.${proof.method}\\s*\\(\\s*(["'\`])${proof.route.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\1`).exec(src);
  if (!reg) return [...out, `${where} proof finds no ${proof.method} ${proof.route} registration in ${proof.file}`];
  const args = splitTopLevel(balanced(src, src.indexOf("(", reg.index)) || "").map((a) => a.trim());
  if (args[args.length - 1] !== proof.handler) {
    out.push(`${where} binds ${args[args.length - 1]} in ${proof.file}, not ${proof.handler}`);
  }
  if (proof.rawBody) {
    const rawAt = args.findIndex((a) => /\b(?:bodyParser|express)\.raw\s*\(/.test(a));
    if (rawAt < 0 || rawAt > args.length - 2) out.push(`${where} has no raw body parser before ${proof.handler}; the signature is checked over the raw bytes`);
    if (/\b(?:express|bodyParser)\.json\s*\(/.test(src.slice(0, reg.index))) {
      out.push(`${where} is registered after a JSON body parser, which consumes the raw body before the signature check`);
    }
  }
  const found = handlerBody(root, proof.file, proof.handler);
  if (found.error) return [...out, `${where} ${found.error}`];
  const code = blankStrings(found.body);
  const call = new RegExp(proof.mustCall).exec(code);
  if (!call) {
    out.push(`${where} says its credential is checked in ${proof.handler}, but ${found.rel} has no call matching ${proof.mustCall} in that handler (comments do not count)`);
  } else if (proof.before) {
    const later = code.indexOf(proof.before);
    if (later >= 0 && later < call.index) out.push(`${where} reaches ${proof.before} before it runs the check`);
    if (later < 0) out.push(`${where} never reaches ${proof.before}, so the order claim has nothing to order`);
  }
  // A read that must not write is a claim like any other, and one a reader of
  // the handler body can check: the write helper may not appear in it at all.
  if (proof.mustNotCall && new RegExp(proof.mustNotCall).test(code)) {
    out.push(`${where} says ${proof.handler} only reads, but that handler calls ${proof.mustNotCall}`);
  }
  if (proof.helper) {
    const h = readStripped(root, proof.helper.file);
    if (h === null || !new RegExp(proof.helper.mustCall).test(h)) {
      out.push(`${where} relies on ${proof.helper.file}, which has no call matching ${proof.helper.mustCall}`);
    }
  }
  return out;
}

function matches(entry, route) {
  if (entry.method && entry.method !== route.method) return false;
  return entry.path === route.path;
}

function checkRouteGuards(
  root = ROOT,
  allowed = ALLOWED,
  limiterBaseline = LIMITER_BASELINE,
  edgeMounts = gatewayLimiterMounts(root),
  auditRegister = UNAUDITED_SELLER_WRITES,
  beforeGuard = LIMITER_BEFORE_GUARD,
) {
  const { routes, violations, bases } = collectRoutes(root);
  const usedAllow = new Set();

  allowed.forEach((entry) => {
    for (const message of entryProblems(entry, root)) {
      violations.push({
        rule: "allowance-basis",
        route: { method: entry.method, path: entry.path, file: "ALLOWED", line: 0 },
        message,
      });
    }
  });

  // A route whose only guard is the internal token is public in practice. The
  // gateway stamps x-internal-service-token on every request it proxies
  // (apps/api-gateway/src/main.ts:174 and :286), so anyone who can reach the
  // gateway arrives at such a route already holding a valid token, and the token
  // says where the request came from, never who sent it. The app-wide
  // `app.use(checkInternalToken)` in each service is the edge gate and is exactly
  // right - this rule reads per-route middleware only, so it cannot fire on that.
  for (const route of routes) {
    if (route.base) continue;
    const middleware = route.middleware ?? [];
    if (!middleware.includes("checkInternalToken")) continue;
    if (route.guards.length > 0) continue;
    violations.push({
      rule: "internal-token-only",
      route,
      message: `${route.method} ${route.path} is guarded by checkInternalToken alone, which every request through the gateway already satisfies; put a session guard in front of the handler - isAuthenticated, isAdmin, isSeller, isUser or hasUserAccount - because the internal token says where the request came from, not who sent it`,
    });
  }

  // A write route's CSRF check must come before the limiter that counts the account,
  // not after it.
  //
  // The limiter's key is an account, and a cross-site forged request never carries a
  // valid CSRF token - it does not have to. While the limiter ran first, every forged
  // attempt spent a slot of that account's own allowance before the refusal, so a page
  // the account holder merely visited could lock them out with requests that were
  // always going to be refused. Six seller routes were reordered by hand on 2026-12-12
  // and a seventh, landed that same day, was missed: a hand-kept list of routes is a
  // snapshot and this is the census.
  //
  // The rule read the seller mount only until 2026-12-14, which is why the same shape
  // survived on the admin console and the buyer flow for two more days: twenty-nine
  // routes in order.routes.ts, closed by a later cut. It read seller and order only
  // until 2026-12-15, so the admin mount was outside it the whole time: thirty-six
  // chains in admin.routes.ts ran adminWriteLimiter before adminCsrf or userCsrf.
  // Every mount is read now, so a route added anywhere is in the census rather than
  // outside a snapshot.
  //
  // What the admin bucket is keyed on, checked rather than assumed: the admin account
  // (apps/admin-service/src/middleware/write-limiter.ts, adminWriteKey over
  // req.user?.id ?? req.admin?.id, with the client address only as the fallback for a
  // request that reaches the limiter with no account on it). It was the address until
  // the rekey landed, which is why this rule used to name the two mounts separately:
  // every mount with an account now keys on it, and the address is what a limiter
  // placed in front of the identity guards would key on - the shape this rule leaves
  // alone on purpose. The admin-chat-read limiter in the same mount has always keyed
  // on the account, so the mount no longer carries two kinds.
  //
  // What counts as the limiter here: a limiter-shaped name AFTER the route's
  // identity guard. A limiter in front of the guard is left alone - the close-cash
  // door counts the address before anyone is authenticated, by design, and a rule
  // that forbade that would either forbid the design or be exempted into silence.
  const isCsrfGuard = (name) => /Csrf$/.test(name);
  const isIdentityGuard = (name) => Boolean(GUARDS[name]);
  for (const route of routes) {
    if (route.base) continue;
    if (!/(?:^|\/)(?:seller|order|admin|blog|product|auth|chatting|recommendation)\//.test(String(route.path ?? ""))) continue;
    if (!CSRF_WRITE_METHODS.includes(route.method)) continue;
    const middleware = route.middleware ?? [];
    const csrfAt = middleware.findIndex(isCsrfGuard);
    if (csrfAt < 0) continue;
    const guardAt = middleware.reduce((last, name, index) => (isIdentityGuard(name) ? index : last), -1);
    if (guardAt < 0) continue;
    const limiterBeforeCsrf = middleware
      .map((name, index) => ({ name, index }))
      .filter(({ name, index }) => index > guardAt && index < csrfAt && LIMITER_NAME.test(name));
    if (limiterBeforeCsrf.length === 0) continue;
    violations.push({
      rule: "csrf-after-limiter",
      route,
      message: `${route.method} ${route.path} runs ${limiterBeforeCsrf
        .map(({ name }) => name)
        .join(", ")} before its CSRF check; a forged request that fails the CSRF check still spends a slot of the allowance the caller's key shares - the account, on every mount that has one, and the client address only where no account is set - so put the CSRF guard first`,
    });
  }

  // The same defect one level up: a route file that mounts the token at router
  // level, `router.use(checkInternalToken)`, with routes under it that carry no
  // guard of their own. The per-route rule above reads each route's own
  // middleware, and a base mount only contributes guards - so that shape is
  // invisible to it. It is also the one shape an ALLOWED entry can silence, which
  // is why this rule never consults the register: the entry waives the route's
  // own guard requirement, and the router-level token then stands alone.
  //
  // The app-wide `app.use(checkInternalToken)` in each service's main.ts is the
  // edge gate and is excluded: those files register no routes of their own, and
  // the gate is what makes every route behind it require the token at all.
  for (const base of bases) {
    if (/(^|\/)main\.ts$/.test(base.file)) continue;
    const middleware = base.middleware ?? [];
    if (!middleware.includes("checkInternalToken")) continue;
    if (base.guards.length > 0) continue;
    const unguarded = routes.filter(
      (route) => route.file === base.file && route.line > base.line && route.guards.length === 0,
    );
    for (const route of unguarded) {
      violations.push({
        rule: "internal-token-only-router-mount",
        route,
        message: `${route.method} ${route.path} sits under router.use(checkInternalToken) in ${base.file} and carries no guard of its own; the token only says the request came through the gateway, so put a session guard on the route - isAuthenticated, isAdmin, isSeller, isUser or hasUserAccount - and do not rely on an ALLOWED entry to cover it`,
      });
    }
  }

  // A GET that writes. `originBackstop` passes GET whatever the Origin
  // (STATE_CHANGING_METHODS excludes it by design), so a read that changes state
  // has to answer for itself: it carries `requireBrowserOrigin`, or it sits in the
  // allowance register with a basis. Prose is not enough for the reason row 288
  // exists - an entry with a reason and no basis waives unconditionally - so the
  // allowance arm requires a basis, the same way the signed-link entries do.
  for (const route of routes) {
    if (route.method !== "GET") continue;
    const found = handlerBody(root, route.file, route.handler);
    const body = found && found.body ? stripForFile(found.rel, found.body) : "";
    if (!WRITES_ON_A_READ.test(body)) continue;
    const carries = (route.middleware ?? []).includes("requireBrowserOrigin");
    const covered = allowed.some(
      (a) => a.method === route.method && a.path === route.path && a.basis,
    );
    if (carries || covered) continue;
    violations.push({
      rule: "state-changing-get",
      route,
      message: `${route.method} ${route.path} writes through prisma or redis on a GET, which the origin backstop does not cover; carry requireBrowserOrigin or add an ALLOWED entry with a basis`,
    });
  }

  for (const route of routes) {
    const allowIndex = allowed.findIndex((a) => matches(a, route));
    if (allowIndex >= 0) usedAllow.add(allowIndex);
    const allowance = allowIndex >= 0 ? allowed[allowIndex] : null;

    // An entry that names a guard only waives anything while that guard is on
    // the route. Without this, "guarded by hasUserAccount" would keep covering
    // the route after the guard was deleted, and a public write would pass.
    if (allowance && allowance.guard && !route.guards.includes(allowance.guard)) {
      violations.push({
        rule: "missing-allowance-guard",
        route,
        message: `${route.method} ${route.path} is in ALLOWED as ${allowance.reason}, but it does not carry ${allowance.guard}; put the guard back or the route is public`,
      });
    }
    // An entry that does not hold up (entryProblems) waives nothing, so the
    // route is judged as if it were not listed. A valid one no longer skips the
    // rules below: each violation is filtered at the end by BASIS_WAIVERS, so a
    // rule added later is not silently waived by an entry that predates it.
    const waived = allowance && entryProblems(allowance, root).length === 0;

    // 4 first: no entry waives middleware that is neither a guard nor a helper.
    if (route.otherMiddleware.length > 0) {
      violations.push({
        rule: "unknown-middleware",
        route,
        message: `${route.method} ${route.path} carries ${route.otherMiddleware.join(", ")}, which is neither a known guard nor a known helper`,
      });
    }

    // 1. Nothing on a role mount escapes its role.
    for (const rule of MOUNT_RULES) {
      if (!route.path.startsWith(rule.prefix + "/")) continue;
      if (route.guards.some((g) => rule.guards.includes(g))) continue;
      violations.push({
        rule: "mount-guard",
        route,
        message: `${route.method} ${route.path} declares no ${rule.guards.join("/")} (${rule.why}); it has ${route.guards.length ? route.guards.join(", ") : "no identity guard"}`,
      });
    }

    // 2b. Cookie-reading writes carry a CSRF check (row 297).
    //
    // Exact names, not a pattern: issueCsrfCookie only sets a token and checks
    // nothing, so a route that carried it alone would read as covered while every
    // request through it went unchecked.
    // The register names files in this repo. A fixture tree copies those paths
    // on purpose to test other rules, and its routes are not the ones the
    // register is about, so the rule reads the real tree only.
    if (
      root === ROOT &&
      CSRF_SCOPED_FILES.includes(route.file) &&
      ["POST", "PUT", "PATCH", "DELETE"].includes(route.method) &&
      !CSRF_EXEMPT.has(`${route.method} ${route.path}`) &&
      !CSRF_NO_COOKIE_WRITES.has(`${route.method} ${route.path}`)
    ) {
      const carried = (route.middleware || []).filter((n) => CSRF_CHECKS.includes(n));
      const labelled = `${route.method} ${route.path}`;
      if ((route.middleware || []).includes("issueCsrfCookie") || CSRF_ISSUER.test(route.handler || "")) {
        violations.push({
          rule: "csrf-issuer-on-write",
          route,
          message: `${labelled} carries issueCsrfCookie, which sets a token and checks nothing; a write needs userCsrf, sellerCsrf or anyCsrf`,
        });
      } else if (CSRF_CHECKS.some((n) => route.handler === n)) {
        // router.post("/x", handler, userCsrf): the check is the last argument,
        // so Express runs the controller first and the check never runs.
        violations.push({
          rule: "csrf-position",
          route,
          message: `${labelled} has the CSRF check after the controller, where it never runs; put it in the middleware list`,
        });
      } else if (carried.length === 0) {
        violations.push({
          rule: "missing-csrf",
          route,
          message: `${labelled} reads the auth cookies and changes something but carries no CSRF check (userCsrf, sellerCsrf or anyCsrf from packages/middleware/csrf.ts)`,
        });
      } else {
        // Presence is not enough: router.post("/x", handler, userCsrf) carries the
        // check and never runs it, because Express runs the arguments in order. The
        // reader keeps the middleware in source order, so the line itself says
        // whether the check sits before the controller.
        const line = (fs.readFileSync(path.join(ROOT, route.file), "utf8").split("\n")[route.line - 1] || "");
        const handlerAt = line.indexOf(route.handler);
        for (const name of carried) {
          const csrfAt = line.indexOf(name);
          if (handlerAt >= 0 && csrfAt > handlerAt) {
            violations.push({
              rule: "csrf-position",
              route,
              message: `${route.method} ${route.path} puts ${name} after the controller, so it never runs; put it before the handler`,
            });
          }
        }
        // A check scoped to one role on a route that wants another refuses every
        // legitimate caller: a seller route carrying userCsrf is a permanent 401.
        for (const name of carried) {
          const wants = CSRF_ROLE_GUARDS[name];
          if (wants && !route.guards.some((g) => wants.includes(g))) {
            violations.push({
              rule: "csrf-role-mismatch",
              route,
              message: `${labelled} carries ${name}, which only accepts a ${name === "sellerCsrf" ? "seller" : "user"} session, but the route has ${route.guards.length ? route.guards.join(", ") : "no identity guard"}`,
            });
          }
          if (name === "anyCsrf" && !CSRF_ANY_ROUTES.has(labelled)) {
            violations.push({
              rule: "csrf-any-too-wide",
              route,
              message: `${labelled} carries anyCsrf, which accepts any of the browser's sessions; that is only for the session-plumbing routes (${[...CSRF_ANY_ROUTES].join(", ")})`,
            });
          }
        }
      }
    }

    // 2. What the path acts on implies the role.
    for (const rule of PATH_RULES) {
      if (!rule.test.test(route.path)) continue;
      if (rule.methods && !rule.methods.includes(route.method)) continue;
      if (route.guards.some((g) => rule.guards.includes(g))) continue;
      violations.push({
        rule: "path-guard",
        route,
        message: `${route.method} ${route.path} declares no ${rule.guards.join("/")} (${rule.why}); it has ${route.guards.length ? route.guards.join(", ") : "no identity guard"}`,
      });
    }

    // 3. No route at all is reachable without a session, unless it says why.
    //    A read leaks as surely as a write: the storefront reads are public
    //    because someone decided they are, not because they are GETs.
    if (route.guards.length === 0) {
      violations.push({
        rule: "unguarded-route",
        route,
        message: `${route.method} ${route.path} has no identity guard and no ALLOWED entry saying why that is safe`,
      });
    }
  }

  // 6. Every route that changes state carries a limiter, or sits in
  //    LIMITER_BASELINE saying what bounds it instead. GETs are out of scope on
  //    purpose: the harm this is aimed at is a write, and the reads already sit
  //    behind the same edge.
  const usedLimiterExemption = new Set();
  for (const route of routes) {
    if (route.method === "GET" || route.method === "HEAD") continue;
    const at = limiterBaseline.findIndex(
      (entry) => entry.method === route.method && entry.path === route.path,
    );
    if (at >= 0) usedLimiterExemption.add(at);
    if (carriesLimiter(route, limiterBindings(root, route.file))) {
      if (at >= 0) {
        violations.push({
          rule: "stale-limiter-exemption",
          route,
          message: `${route.method} ${route.path} carries a limiter now, so its LIMITER_BASELINE entry would hide that limiter being removed again; delete the entry`,
        });
      }
      continue;
    }
    if (at >= 0) continue;
    violations.push({
      rule: "missing-limiter",
      route,
      message: `${route.method} ${route.path} changes state and carries no rate limiter; put one on the registration, or add it to LIMITER_BASELINE with the reason the edge's limiter is enough`,
    });
  }

  // 7. An authenticated read that reaches the database carries a limiter, or sits
  //    in LIMITER_BASELINE saying what bounds it instead. Rule 6 covers writes and
  //    stops there on purpose; this is the read side, and it exists because the
  //    CodeQL rule that used to carry it (js/missing-rate-limiting, excluded in
  //    .github/codeql/codeql-config.yml) credited a limiter only when it came before
  //    every other middleware - which a limiter keyed on the authenticated account
  //    cannot do. This rule reads the whole chain, so position does not matter.
  const usedReadExemption = new Set();
  for (const route of routes) {
    if (route.method !== "GET" && route.method !== "HEAD") continue;
    if (route.guards.length === 0) continue; // public reads are rule 3's business
    const at = limiterBaseline.findIndex(
      (entry) => entry.method === route.method && entry.path === route.path,
    );
    if (carriesLimiter(route, limiterBindings(root, route.file))) {
      if (at >= 0) {
        violations.push({
          rule: "stale-read-limiter-exemption",
          route,
          message: `${route.method} ${route.path} carries a limiter now, so its LIMITER_BASELINE entry would hide that limiter being removed again; delete the entry`,
        });
      }
      continue;
    }
    const found = handlerBody(root, route.file, route.handler);
    const unreadable = !found || !found.body;
    const body = unreadable ? "" : stripForFile(found.rel, found.body);
    // Fail closed. A handler this cannot read is the one case where "no database
    // call found" and "a database call this reader cannot see" look identical, and
    // staying quiet on it is how a new unguarded read ships: the two shapes that
    // pass silently are an inline arrow and a handler re-exported through a barrel.
    if (!unreadable && !READS_THE_DATABASE.test(body)) continue;
    if (at >= 0) {
      usedReadExemption.add(at);
      continue;
    }
    const inline = /=>/.test(route.handler || "");
    violations.push({
      rule: unreadable ? "unreadable-read-handler" : "missing-read-limiter",
      route,
      message: unreadable
        ? `${route.method} ${route.path} is an authenticated read whose handler this check cannot read (${inline ? "the handler is written inline on the registration, which this reader does not follow" : found && found.error ? found.error : "no body"}), so it cannot tell whether the route reaches the database; put a limiter on the registration, or add it to LIMITER_BASELINE with the reason what bounds it and why the handler is out of reach`
        : `${route.method} ${route.path} is an authenticated read that reaches the database and carries no rate limiter; put one on the registration, or add it to LIMITER_BASELINE with the reason what bounds it instead`,
    });
  }
  for (const i of usedReadExemption) usedLimiterExemption.add(i);

  // A route's owning service comes from the file it is registered in, so an entry
  // can be checked against the service its mount actually proxies to.
  const serviceOf = (file) => {
    const m = /^apps\/([^/]+)\/src\//.exec(file || "");
    return m ? m[1].replace(/-service$/, "") : null;
  };
  const routeService = new Map(
    routes.map((r) => [`${r.method} ${r.path}`, serviceOf(r.file)]),
  );
  const routeByKey = new Map(routes.map((r) => [`${r.method} ${r.path}`, r]));
  limiterBaseline.forEach((entry, i) => {
    const owning = routeService.get(`${entry.method} ${entry.path}`) ?? null;
    const bound = routeByKey.get(`${entry.method} ${entry.path}`) ?? null;
    for (const problem of limiterProblems(entry, edgeMounts, owning, root, bound)) {
      violations.push({
        rule: problem.rule,
        route: { method: entry.method, path: entry.path, file: "LIMITER_BASELINE", line: 0 },
        message: problem.message,
      });
    }
    if (!usedLimiterExemption.has(i)) {
      violations.push({
        rule: "dead-limiter-exemption",
        route: { method: entry.method, path: entry.path, file: "LIMITER_BASELINE", line: 0 },
        message: `${entry.method} ${entry.path} is in LIMITER_BASELINE but no rule needs this exemption any more; either the route is gone, or it no longer reaches the database on a read, or it carries a limiter of its own now - check which, then delete the entry`,
      });
    }
  });

  // 6a. A limiter-shaped name is a claim, and a claim is not the thing it claims.
  //     `noLimiter` passed the shape test and limits nothing, so the route beside it was
  //     unlimited and read as limited. A name counts as a limiter only when it is bound to
  //     something that builds one - a local call of the factory, or an import from a module
  //     that builds them - which is the standard the CSRF names are already held to above
  //     (CSRF_BINDING: the name alone is not a check). A name bound to nothing is reported
  //     here, and it also stops counting in carriesLimiter, so rules 6 and 7 judge the route
  //     as the unlimited route it is.
  //
  //     What this proves is binding, never behaviour: a bound createNoopLimiter() passes, and so
  //     does a direct import of a passthroughLimiter, because both are bound to something that
  //     builds a limiter. The rule's claim is about binding and position, not that anything
  //     actually limits.
  for (const route of routes) {
    const bound = limiterBindings(root, route.file);
    for (const name of route.middleware ?? []) {
      const base = name.split("(")[0].trim();
      if (!LIMITER_NAME.test(base)) continue;
      if (LIMITER_FACTORIES.has(base) || LIMITER_FACTORY_CALL.test(base) || bound.has(base)) continue;
      violations.push({
        rule: "limiter-is-a-name",
        route,
        message: `${route.method} ${route.path} carries ${base}, whose name is a limiter's and whose body may be anything: it is bound to no limiter factory in ${route.file} and imported from no limiter module. Bind it to the factory that builds one (const ${base} = rateLimit({...}), or createRateLimiter({...})) or import it from the module that does, because a name is not a limiter`,
      });
    }
  }

  // 6b. A limiter that runs in front of the route's identity guard cannot see the account
  //     the guard sets, so it keys on the client address by construction. Sometimes that is
  //     the design - the blog limiter is the first handler on purpose - and it is never
  //     something to arrive at by accident. Every limiter in front of a guard is named in
  //     LIMITER_BEFORE_GUARD with the reason, so a new one has to be argued for rather than
  //     inherited, and an entry whose limiter has moved behind the guard is a stale record.
  const usedBeforeGuard = new Set();
  for (const route of routes) {
    const bound = limiterBindings(root, route.file);
    const middleware = route.middleware ?? [];
    const guardAt = middleware.findIndex((name) => Boolean(GUARDS[name]));
    if (guardAt < 0) continue;
    for (const name of middleware.slice(0, guardAt)) {
      const base = name.split("(")[0].trim();
      if (!(LIMITER_NAME.test(base) || LIMITER_FACTORIES.has(base))) continue;
      if (!LIMITER_FACTORIES.has(base) && !LIMITER_FACTORY_CALL.test(base) && !bound.has(base)) continue; // 6a's
      const at = beforeGuard.findIndex((entry) =>
        (entry.position ?? "before-guard") !== "before-guard"
          ? false
          : entry.name
            ? entry.name === base
            : entry.method === route.method && entry.path === route.path,
      );
      if (at >= 0) {
        usedBeforeGuard.add(at);
        continue;
      }
      violations.push({
        rule: "limiter-before-account",
        route,
        message: `${route.method} ${route.path} runs ${base} before its ${middleware[guardAt]} guard, so the limiter cannot key on the account that guard sets and counts the client address instead; move it behind the guard, or add ${base} to LIMITER_BEFORE_GUARD with the reason the address is the right key on these routes`,
      });
    }
  }
  // 6c. The position one step in: a limiter that runs after the session guard but before the
  //     role guard. The session guard is what sets the account (isAuthenticated sets req.user
  //     or req.seller from the token), and the role guard only checks the role that session
  //     already carries - so a limiter there can key on the account, and whether it does is a
  //     decision. A limiter that reads req.seller and runs in front of isSeller keys on the
  //     address instead, which is one bucket for every seller behind a proxy.
  const ROLE_GUARDS = new Set(["isAdmin", "isSeller", "isVerifiedSeller", "isUser", "hasUserAccount"]);
  const SESSION_GUARDS = new Set(["isAuthenticated", "isAuthenticatedFresh"]);
  for (const route of routes) {
    const bound = limiterBindings(root, route.file);
    const middleware = route.middleware ?? [];
    const sessionAt = middleware.findIndex((name) => SESSION_GUARDS.has(name));
    const roleAt = middleware.findIndex((name) => ROLE_GUARDS.has(name));
    if (sessionAt < 0 || roleAt < 0 || roleAt < sessionAt) continue;
    for (let index = sessionAt + 1; index < roleAt; index += 1) {
      const base = middleware[index].split("(")[0].trim();
      if (!(LIMITER_NAME.test(base) || LIMITER_FACTORIES.has(base))) continue;
      if (!LIMITER_FACTORIES.has(base) && !LIMITER_FACTORY_CALL.test(base) && !bound.has(base)) continue;
      const at = beforeGuard.findIndex(
        (entry) => entry.position === "before-role" && Boolean(entry.name) && entry.name === base,
      );
      if (at >= 0) {
        usedBeforeGuard.add(at);
        continue;
      }
      violations.push({
        rule: "limiter-before-role",
        route,
        message: `${route.method} ${route.path} runs ${base} after its ${middleware[sessionAt]} session guard and before its ${middleware[roleAt]} role guard, so a limiter keyed on the role's account reads the address instead; move it behind ${middleware[roleAt]}, or add ${base} to LIMITER_BEFORE_GUARD with position "before-role" and the reason the account is already there`,
      });
    }
  }

  // Only where the register is the one this check ships with, or where a caller passed its own:
  // a fixture tree holds one or two routes, so every real entry would read as stale there. That
  // is the same reason LIMITER_STANDALONE's own dead-entry rule runs against the real tree only.
  const deadBeforeGuard = root === ROOT || beforeGuard !== LIMITER_BEFORE_GUARD;
  beforeGuard.forEach((entry, index) => {
    if (!deadBeforeGuard) return;
    if (usedBeforeGuard.has(index)) return;
    violations.push({
      rule: "dead-before-guard-entry",
      route: { method: "", path: "", file: "LIMITER_BEFORE_GUARD", line: 0 },
      message: `${entry.name || `${entry.method} ${entry.path}`} is in LIMITER_BEFORE_GUARD but no route runs ${entry.name ? "it" : "an inline limiter on it"} in front of an identity guard any more; either it moved behind the guard, which is what the entry records, or the limiter is gone - check which, then delete the entry`,
    });
  });

  // 7. Every state-changing route on the seller mount leaves an audit row, or sits
  //    in UNAUDITED_SELLER_WRITES saying why it does not need one. GETs are out of
  //    scope: the trail is about what a seller changed, and a read that writes is
  //    already the rule above's business.
  const usedAuditExemption = new Set();
  for (const route of routes) {
    if (!(route.path === AUDITED_MOUNT || route.path.startsWith(`${AUDITED_MOUNT}/`))) continue;
    if (route.method === "GET" || route.method === "HEAD") continue;
    const at = auditRegister.findIndex(
      (entry) => entry.method === route.method && entry.path === route.path,
    );
    if (at >= 0) usedAuditExemption.add(at);
    if (carriesAudit(route)) {
      if (at >= 0) {
        violations.push({
          rule: "stale-audit-exemption",
          route,
          message: `${route.method} ${route.path} carries auditRoute now, so its UNAUDITED_SELLER_WRITES entry would cover the line being deleted again; delete the entry`,
        });
      }
      continue;
    }
    if (at >= 0) {
      const entry = auditRegister[at];
      for (const problem of auditExemptionProblems(entry, root)) {
        violations.push({ rule: "audit-exemption-basis", route, message: problem });
      }
      // The one basis whose proof lives on the route itself rather than in a file:
      // "the actor is a customer" is the guard on the chain.
      const basis = AUDIT_BASES[entry.basis];
      if (basis && basis.guard && !route.guards.includes(basis.guard)) {
        violations.push({
          rule: "audit-exemption-basis",
          route,
          message: `${route.method} ${route.path} is ${entry.basis}, which it proves by carrying ${basis.guard}; it carries ${route.guards.length ? route.guards.join(", ") : "no identity guard"}`,
        });
      }
      continue;
    }
    violations.push({
      rule: "missing-audit",
      route,
      message: `${route.method} ${route.path} changes state on the seller mount and leaves no audit row; put auditRoute(action, targetType, ...) on the registration, or add it to UNAUDITED_SELLER_WRITES with the reason it does not need a line`,
    });
  }
  // Only against the real tree: a fixture tree carries none of the register's routes, so
  // every entry would read as dead there and the fixture cases would fail for a reason
  // that is not about them. Same reason `unscopedWrites` is gated on the root below.
  if (root === ROOT) auditRegister.forEach((entry, i) => {
    if (usedAuditExemption.has(i)) return;
    violations.push({
      rule: "dead-audit-exemption",
      route: { method: entry.method, path: entry.path, file: "UNAUDITED_SELLER_WRITES", line: 0 },
      message: `${entry.method} ${entry.path} is in UNAUDITED_SELLER_WRITES but no route matches it; delete the entry`,
    });
  });

  // 2c. Every write is read by the CSRF rules above, or says why it needs none.
  //     The per-route rule only reads the files in the register, so on its own a
  //     new route file ships its writes unread. The fixture trees are excluded for
  //     the same reason the per-route rule excludes them: their paths are copies of
  //     this repo's, not files the register is about.
  if (root === ROOT) violations.push(...unscopedWrites(routes), ...deadCsrfExemptions(routes), ...limiterBucketProblems(root), ...csrfBindingProblems(root));

  // 5. Every ALLOWED entry must still describe a route that exists.
  allowed.forEach((entry, i) => {
    if (!usedAllow.has(i)) {
      violations.push({
        rule: "dead-allowance",
        route: { method: entry.method, path: entry.path, file: "ALLOWED", line: 0 },
        message: `${entry.method} ${entry.path} is in ALLOWED but no route matches it; delete the entry`,
      });
    }
  });

  // The waiver is rule-specific, applied once over everything the rules above
  // produced. Anything outside BASIS_WAIVERS is reported even when the route
  // carries a valid entry, which is the whole point of the change.
  const waivedByEntry = (violation) => {
    if (!violation.route || !violation.rule) return false;
    const entry = allowed.find((a) => matches(a, violation.route));
    if (!entry || entryProblems(entry, root).length > 0) return false;
    return (BASIS_WAIVERS[entry.basis] || []).includes(violation.rule);
  };

  return { routes, violations: violations.filter((v) => !waivedByEntry(v)) };
}

// ---------------------------------------------------------------------------
// The 404 contract: every service answers an unknown path with JSON, and the
// handler that does it runs after every router and before the error middleware.
// ---------------------------------------------------------------------------

const SERVICES = [
  "auth-service",
  "product-service",
  "seller-service",
  "order-service",
  "admin-service",
  "chatting-service",
  "recommendation-service",
  "blog-service",
];

// The index of the last `app.use(<something>Router)` in a main, which is where
// the routers finish: anything mounted before that point can never answer a
// request the routers handle.
function lastRouterMount(src) {
  const re = /app\.use\s*\(([^;]*)\)\s*;/g;
  let last = -1;
  let m;
  while ((m = re.exec(src))) {
    if (/[Rr]outer\b/.test(m[1])) last = m.index;
  }
  return last;
}

function checkNotFoundHandlers(root = ROOT) {
  const violations = [];
  for (const service of SERVICES) {
    const rel = `apps/${service}/src/main.ts`;
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) {
      violations.push({ file: rel, message: `${rel} is missing` });
      continue;
    }
    const src = fs.readFileSync(file, "utf8");
    const mount = src.indexOf("app.use(notFoundHandler)");
    const errorMiddleware = src.indexOf("app.use(errorMiddleware)");
    const routers = lastRouterMount(src);
    if (mount < 0) {
      violations.push({
        file: rel,
        message: `${service} has no JSON 404: an unknown path answers Express's HTML page`,
      });
      continue;
    }
    if (routers >= 0 && mount < routers) {
      violations.push({
        file: rel,
        message: `${service} mounts notFoundHandler before its routers, so it answers 404 to every request`,
      });
    }
    if (errorMiddleware >= 0 && mount > errorMiddleware) {
      violations.push({
        file: rel,
        message: `${service} mounts notFoundHandler after errorMiddleware, so it never runs`,
      });
    }
  }
  return violations;
}

module.exports = {
  csrfBindingProblems,
  stripForFile,
  readStripped,
  entryProblems,
  unscopedWrites,
  deadCsrfExemptions,
  CSRF_SCOPED_FILES,
  CSRF_NO_COOKIE_WRITES,
  BASIS_WAIVERS,
  carriesLimiter,
  limiterBindings,
  LIMITER_BEFORE_GUARD,
  gatewayLimiterMounts,
  limiterBucketProblems,
  wrapperBody,
  bucketNames,
  LIMITER_WRAPPER_BUCKETS,
  LIMITER_GROUPS,
  LIMITER_STANDALONE,
  gatewayMountArguments,
  limiterProblems,
  limiterMaxima,
  boundMaximaOf,
  baselineBoundProblems,
  handlerSourceOf,
  LIMITER_BASELINE,
  ROOT,
  AUDIT_BASES,
  UNAUDITED_SELLER_WRITES,
  carriesAudit,
  auditExemptionProblems,
  writesBehindHandler,
  collectRoutes,
  checkRouteGuards,
  checkNotFoundHandlers,
  ALLOWED,
  MOUNT,
  APP_LEVEL,
  MOUNT_RULES,
  PATH_RULES,
};

// The census CodeQL #469 was settled against: of the handlers this run read, how
// many change something, how many of those read the auth cookies, and how many of
// those carry a CSRF check. It is computed from `routes` - the same read the rules
// above judged - rather than from a second walk of the tree, so the number cannot
// disagree with the rules that ran. Printed on success as well as on failure: a
// count that only appears when something is wrong cannot be cited as evidence that
// nothing is.
const csrfCensus = (routes) => {
  // The same predicate the rules use, not a second reading of the same idea: a
  // name that matches /Csrf$/ but is not one of the four is a name the rules do not
  // count, and a census built on the looser test reported a route as checked on the
  // very run that reds it.
  const isCsrfGuard = (name) => CSRF_CHECKS.includes(name);
  const isIdentityGuard = (name) => Boolean(GUARDS[name]);
  const writes = routes.filter((route) => CSRF_WRITE_METHODS.includes(route.method));
  const cookieAuth = writes.filter((route) => (route.middleware ?? []).some(isIdentityGuard));
  const withCsrf = cookieAuth.filter((route) => (route.middleware ?? []).some(isCsrfGuard));
  const publicWrites = writes.filter(
    (route) => !(route.middleware ?? []).some(isIdentityGuard) && !(route.middleware ?? []).some(isCsrfGuard),
  );
  // A write with neither guard is only accounted for when the public allowlist names
  // it. The line says which of the two it is rather than asserting the allowlist
  // covers them: on the run that reds, the route it is red about is the one the
  // allowlist does not have.
  const listed = new Set(ALLOWED.map((entry) => `${entry.method} ${entry.path}`));
  const unlisted = publicWrites.filter((route) => !listed.has(`${route.method} ${route.path}`));
  return {
    writes: writes.length,
    cookieAuth: cookieAuth.length,
    withCsrf: withCsrf.length,
    publicWrites: publicWrites.length,
    unlisted: unlisted.length,
  };
};

if (require.main === module) {
  const { routes, violations } = checkRouteGuards();
  const notFound = checkNotFoundHandlers();
  const all = [...violations.map((v) => `${v.route.file}:${v.route.line} ${v.message}`), ...notFound.map((v) => `${v.file} ${v.message}`)];
  const census = csrfCensus(routes);
  console.log(`route guards: ${routes.length} handlers read, ${ALLOWED.length} public entries`);
  console.log(
    `csrf census: ${census.writes} mutating, ${census.cookieAuth} with an identity guard on the registration, ${census.withCsrf} of those also carrying a CSRF check, ${census.publicWrites} with neither (${
      census.unlisted === 0 ? "each named in the public allowlist" : `${census.unlisted} NOT in the public allowlist`
    })`,
  );
  console.log(`limiter register: ${LIMITER_BASELINE.length} routes with no limiter of their own, ${gatewayLimiterMounts().length} limited mounts at the edge`);
  console.log(`audit register: ${UNAUDITED_SELLER_WRITES.length} seller writes with no audit line of their own`);
  console.log(`not-found contract: ${SERVICES.length} services checked`);
  if (all.length) {
    console.error(`\n${all.length} violation(s):`);
    for (const line of all) console.error(`  ${line}`);
    process.exit(1);
  }
  console.log("ok");
}
