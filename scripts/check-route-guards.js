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
// Run it directly (`node scripts/check-route-guards.js`) or through
// tests/unit/route-guards.spec.ts, which CI runs with `npm run test:unit`.
//
// Adding a route that is genuinely public: add it to ALLOWED with a reason.
// Removing a route: delete its entry, or the "every entry matches a route" check
// fails - an allowlist entry for a path nobody serves is a hole waiting for a
// future route to land on it.

const fs = require("node:fs");
const path = require("node:path");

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
const APP_LEVEL = [
  { file: "apps/order-service/src/main.ts", prefix: "/order", keep: (p) => p !== "/" },
];

// The identity guards. A route "carries" a guard when the name appears in its
// middleware chain, including a `router.use(...)` at the top of its file.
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
  /(RateLimiter|Limiter|limit|rateLimit|cache|Cache|auditRoute|plainBodyFields|bodyParser|swaggerUi|accountAttemptGate)/;

// Routes a client may reach with no session at all, each with the reason it is
// safe. A route here still has to answer for itself: this list is the register of
// decisions, not an exemption from review.
const ALLOWED = [
  // Sign-up and sign-in: the caller has no session yet, by definition.
  { method: "POST", path: "/api/user-registration", reason: "sign-up" },
  { method: "POST", path: "/api/verify-user", reason: "sign-up OTP; no session exists until it passes" },
  { method: "POST", path: "/api/login-user", reason: "sign-in" },
  { method: "POST", path: "/api/seller-registration", reason: "sign-up" },
  { method: "POST", path: "/api/verify-seller", reason: "sign-up OTP; no session exists until it passes" },
  { method: "POST", path: "/api/login-seller", reason: "sign-in" },
  { method: "POST", path: "/api/login-admin", reason: "sign-in" },
  // Password recovery: proved by the OTP in the request, not by a session.
  { method: "POST", path: "/api/forget-password-user", reason: "reset request; no session by definition" },
  { method: "POST", path: "/api/verify-password-user", reason: "reset OTP check" },
  { method: "POST", path: "/api/reset-password-user", reason: "reset; proved by the OTP, not a session" },
  { method: "POST", path: "/api/forget-password-seller", reason: "reset request; no session by definition" },
  { method: "POST", path: "/api/verify-password-seller", reason: "reset OTP check" },
  { method: "POST", path: "/api/reset-password-seller", reason: "reset; proved by the OTP, not a session" },
  // Session plumbing.
  { method: "POST", path: "/api/refresh-token", reason: "mints a session from the refresh cookie and its Redis record; no access token yet" },
  { method: "POST", path: "/api/logout-user", reason: "clears the cookies; needs no session to clear them" },
  { method: "POST", path: "/api/logout-seller", reason: "clears the cookies; needs no session to clear them" },
  // Storefront reads.
  { method: "GET", path: "/blogs/", reason: "published posts" },
  { method: "GET", path: "/blogs/:blogId", reason: "a published post; the handler filters status=Accepted" },
  { method: "GET", path: "/product/api/abandoned-cart/unsubscribe-by-link", reason: "one-click unsubscribe from an email; the link carries a signed token" },
  { method: "GET", path: "/seller/api/get-seller/:id", reason: "public shop page, by id or slug" },
  { method: "GET", path: "/seller/api/get-seller-products/:id", reason: "public shop catalogue" },
  { method: "GET", path: "/seller/api/get-seller-events/:id", reason: "public shop deals" },
  { method: "GET", path: "/seller/api/get-reviews/:id", reason: "public shop reviews" },
  { method: "GET", path: "/admin/api/sliders/active", reason: "the homepage sliders" },
  // Buyer routes that live on the seller mount: the actor is a customer, and
  // each is guarded by hasUserAccount, which refuses a seller session.
  { method: "POST", path: "/seller/api/follow-shop", reason: "a buyer follows a shop; guarded by hasUserAccount" },
  { method: "POST", path: "/seller/api/unfollow-shop", reason: "a buyer unfollows a shop; guarded by hasUserAccount" },
  { method: "GET", path: "/seller/api/is-following/:id", reason: "a buyer's own follow state; guarded by hasUserAccount" },
  { method: "POST", path: "/seller/api/create-review", reason: "a buyer's shop review; guarded by hasUserAccount" },
  { method: "DELETE", path: "/seller/api/delete-review", reason: "a buyer deleting their own review; guarded by hasUserAccount" },
  { method: "GET", path: "/seller/api/get-user-review/:id", reason: "the caller's own review of a shop; guarded by hasUserAccount" },
  { method: "POST", path: "/seller/api/track-visitor", reason: "a buyer's visit ping; writes only the caller's own visitor row, takes no seller action" },
  // The buyer's own notifications, served from admin-service.
  { method: "GET", path: "/admin/api/get-user-notifications", reason: "the caller's own notifications; guarded by hasUserAccount" },
  { method: "PATCH", path: "/admin/api/user-notifications/mark-all-read", reason: "the caller's own notifications; guarded by hasUserAccount" },
  { method: "DELETE", path: "/admin/api/user-notifications/delete-all-read", reason: "the caller's own notifications; guarded by hasUserAccount" },
  { method: "PATCH", path: "/admin/api/user-notifications/:id/read", reason: "the caller's own notification; guarded by hasUserAccount" },
  { method: "DELETE", path: "/admin/api/user-notifications/:id", reason: "the caller's own notification; guarded by hasUserAccount" },
  // Registered on the app, not a router.
  { method: "POST", path: "/order/api/create-order", reason: "the Stripe webhook: the signature is verified in the handler and Stripe carries no session" },
];

// Routes that are reachable without their guard today and are being fixed. The
// entry is an excuse with an expiry built in: once the route carries the guard,
// this check fails until the entry is deleted, so it cannot quietly become
// permanent.
const EXCUSED = [
  {
    method: "GET",
    path: "/admin/api/get-all",
    guard: "admin",
    reason: "second audit B1: site_config with no guard at all; the fix adds isAdmin",
  },
];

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

function readFileRoutes(file, prefix) {
  const src = fs.readFileSync(file, "utf8");
  const rows = [];
  const re = new RegExp(`\\b(router|app)\\.(${METHODS.join("|")})\\s*\\(`, "g");
  let m;
  while ((m = re.exec(src))) {
    const open = m.index + m[0].length - 1;
    const close = matchParen(src, open);
    if (close < 0) continue;
    const args = splitTopLevel(src.slice(open + 1, close - 1));
    if (args.length === 0) continue;
    const pathLit = /^["'`]([^"'`]*)["'`]$/.exec(args[0]);
    if (!pathLit) {
      // router.use(middleware) with no path: remembered as the file's base guard.
      if (m[2] === "use") {
        rows.push({ base: true, guards: guardsOf(middlewareNames(args)) });
      }
      continue;
    }
    // A nested router mount: its own file carries its routes.
    if (m[2] === "use" && args.length === 2 && /Router$/.test(args[1].trim())) continue;
    if (m[2] === "use") continue;
    const rest = args.slice(1);
    const mw = middlewareNames(rest.slice(0, -1));
    rows.push({
      method: m[2].toUpperCase(),
      path: prefix + pathLit[1],
      guards: guardsOf(mw),
      otherMiddleware: mw.filter((n) => !GUARDS[n] && !NON_GUARD.test(n)),
      handler: (rest.length ? rest[rest.length - 1] : "(none)").replace(/\s+/g, " ").slice(0, 60),
      file: path.relative(ROOT, file),
      line: lineOf(src, m.index),
    });
  }
  const base = rows.filter((r) => r.base).flatMap((r) => r.guards);
  return rows
    .filter((r) => !r.base)
    .map((r) => ({ ...r, guards: [...new Set([...base, ...r.guards])], viaRouterUse: base.length > 0 && r.guards.length === base.length }));
}

function collectRoutes(root = ROOT) {
  const routes = [];
  for (const [rel, prefix] of Object.entries(MOUNT)) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) continue;
    routes.push(...readFileRoutes(file, prefix));
  }
  for (const { file: rel, prefix, keep } of APP_LEVEL) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) continue;
    routes.push(
      ...readFileRoutes(file, prefix)
        .filter((r) => keep(r.path.slice(prefix.length) || "/"))
        .map((r) => ({ ...r, appLevel: true })),
    );
  }
  return routes;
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

const isMutating = (m) => m === "POST" || m === "PUT" || m === "PATCH" || m === "DELETE";

function matches(entry, route) {
  if (entry.method && entry.method !== route.method) return false;
  if (entry.path.endsWith("*")) return route.path.startsWith(entry.path.slice(0, -1));
  return entry.path === route.path;
}

function checkRouteGuards(root = ROOT) {
  const routes = collectRoutes(root);
  const violations = [];
  const usedAllow = new Set();

  for (const route of routes) {
    const allowIndex = ALLOWED.findIndex((a) => matches(a, route));
    if (allowIndex >= 0) usedAllow.add(allowIndex);

    const excused = EXCUSED.find((e) => matches(e, route));
    if (excused) {
      // The excuse expires the moment the route carries the guard.
      if (route.guards.includes(excused.guard)) {
        violations.push({
          rule: "stale-excuse",
          route,
          message: `${route.method} ${route.path} now carries ${excused.guard}; delete its EXCUSED entry (${excused.reason})`,
        });
      }
      continue;
    }

    // 1. Nothing on a role mount escapes its role.
    for (const rule of MOUNT_RULES) {
      if (!route.path.startsWith(rule.prefix + "/")) continue;
      if (allowIndex >= 0) continue;
      if (route.guards.some((g) => rule.guards.includes(g))) continue;
      violations.push({
        rule: "mount-guard",
        route,
        message: `${route.method} ${route.path} declares no ${rule.guards.join("/")} (${rule.why}); it has ${route.guards.length ? route.guards.join(", ") : "no identity guard"}`,
      });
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

    // 3. No write anywhere is reachable without a session, unless it says why.
    if (isMutating(route.method) && route.guards.length === 0 && allowIndex < 0) {
      violations.push({
        rule: "unguarded-write",
        route,
        message: `${route.method} ${route.path} writes with no identity guard and no ALLOWED entry`,
      });
    }

    // 4. A route must not carry middleware that is neither a guard nor a known
    //    helper: that is where a guard gets renamed or a custom check sneaks in.
    if (route.otherMiddleware.length > 0) {
      violations.push({
        rule: "unknown-middleware",
        route,
        message: `${route.method} ${route.path} carries ${route.otherMiddleware.join(", ")}, which is neither a known guard nor a known helper`,
      });
    }
  }

  // 5. Every ALLOWED entry must still describe a route that exists.
  ALLOWED.forEach((entry, i) => {
    if (!usedAllow.has(i)) {
      violations.push({
        rule: "dead-allowance",
        route: { method: entry.method, path: entry.path, file: "ALLOWED", line: 0 },
        message: `${entry.method} ${entry.path} is in ALLOWED but no route matches it; delete the entry`,
      });
    }
  });

  return { routes, violations };
}

// ---------------------------------------------------------------------------
// The 404 contract: every service answers an unknown path with JSON.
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
    if (mount < 0) {
      violations.push({
        file: rel,
        message: `${service} has no JSON 404: an unknown path answers Express's HTML page`,
      });
      continue;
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

module.exports = { collectRoutes, checkRouteGuards, checkNotFoundHandlers, ALLOWED, EXCUSED, MOUNT_RULES, PATH_RULES };

if (require.main === module) {
  const { routes, violations } = checkRouteGuards();
  const notFound = checkNotFoundHandlers();
  const all = [...violations.map((v) => `${v.route.file}:${v.route.line} ${v.message}`), ...notFound.map((v) => `${v.file} ${v.message}`)];
  console.log(`route guards: ${routes.length} handlers read, ${ALLOWED.length} public entries, ${EXCUSED.length} excused`);
  console.log(`not-found contract: ${SERVICES.length} services checked`);
  if (all.length) {
    console.error(`\n${all.length} violation(s):`);
    for (const line of all) console.error(`  ${line}`);
    process.exit(1);
  }
  console.log("ok");
}
