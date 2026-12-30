import express, { Request, Response, NextFunction } from "express";
import { assertPrismaClientMatchesSchema } from "@packages/libs/prisma/client-schema-stamp";
import { CORS_EXPOSED_HEADERS, parseCorsOrigins } from "@packages/utils/cors-origins";
import { parseTrustProxy } from "@packages/utils/trust-proxy";
import { originBackstop } from "@packages/middleware/origin-backstop";
import cors from "cors";
import proxy from "express-http-proxy";
import morgan from "morgan";
import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import { normalizeRoutePath } from "./normalize-path";
import { cookieSameSiteProblem } from "@packages/libs/auth/cookie-options";
import { makeProxyErrorHandler, stampProxyStart } from "./proxy-errors";
import {
  CHAT_SOCKET_PATH,
  LOG_SOCKET_PATH,
  installWebSocketUpgrades,
} from "./websocket-upgrade";
import { RedisRateLimitStore } from "@packages/libs/redis/rate-limit-store";
import { createRateLimiter, createApiBackstopLimiter, createApiRouteLimiter, createDashboardBackstopLimiter, createDashboardRouteLimiter, limitFromEnv } from "./rate-limiters";
import cookieParser from "cookie-parser";
import initializeConfig from "./libs/initializeSiteConfig";
import { SITE_CONFIG_TIMEOUT_LINE, SITE_CONFIG_WAIT_MS, waitForConfig } from "./libs/site-config-wait";
import { installGracefulShutdown } from "@packages/libs/lifecycle";
import { v4 as uuidv4 } from 'uuid';
import { EDGE_REFUSALS } from "./utils/edge-refusal-copy";


// The boot refuses on a client older than prisma/schema.prisma rather than serving until the first
// write that names a new field and reporting it as an unknown argument (see client-schema-stamp.ts).
assertPrismaClientMatchesSchema();

const app = express();

// In production the CORS allowlist and the Origin check below must not fall
// back to localhost: that silently breaks login for every real user. Fail at
// boot so the value gets set at deploy time instead.
if (process.env.NODE_ENV === "production" && !process.env.CORS_ORIGINS) {
  console.error("[api-gateway] CORS_ORIGINS is not set. Refusing to start in production.");
  process.exit(1);
}
const corsOrigins = parseCorsOrigins(process.env.CORS_ORIGINS, process.env.NODE_ENV, { requiredInProduction: true });

// COOKIE_SAME_SITE is the other setting whose wrong value is silent, so it is
// asserted here rather than left to a runbook step: a typo goes into the cookie
// as-is and every browser drops it, and `none` hands CSRF protection to the
// Origin backstop below, which only means anything while CORS_ORIGINS is a real
// list. Refuse to start instead of serving a login that never sticks.
const sameSiteProblem = cookieSameSiteProblem();
if (sameSiteProblem) {
  console.error(`[api-gateway] ${sameSiteProblem}`);
  process.exit(1);
}
const INTERNAL_SERVICE_TOKEN = process.env.INTERNAL_SERVICE_TOKEN;

// Services reject any request without this token, so without it nothing works.
if (!INTERNAL_SERVICE_TOKEN) {
  console.error("[api-gateway] INTERNAL_SERVICE_TOKEN is not set. Refusing to start.");
  process.exit(1);
}

// A service that accepts the connection and never answers used to hold the
// buyer's request open forever: the proxies carried no timeout, so the browser
// waited until it gave up on its own. express-http-proxy has exactly one
// setting for this: `timeout`, which it hands to the request as a socket
// timeout, so it covers a slow connect and a silent upstream alike. There is no
// separate connect timeout and no `proxyTimeout` in this library, and none is
// needed: a closed or refused port fails at once and lands in the handler below
// as a 502.
const PROXY_TIMEOUT_MS = Number(process.env.PROXY_TIMEOUT_MS || 30_000);
// The order cancel route refunds synchronously and takes about 42s today, so a
// 30s leash would answer 504 for a refund that is genuinely in progress. This
// mount goes away when the refund moves off the response path.
const CANCEL_TIMEOUT_MS = Number(process.env.PROXY_CANCEL_TIMEOUT_MS || 60_000);
// A health check that waits 30s is not a health check.
const HEALTH_TIMEOUT_MS = Number(process.env.PROXY_HEALTH_TIMEOUT_MS || 5_000);
// This leash has to sit above the handler, not below it. The webhook handler can
// spend about 18s on one event (two Stripe calls at a 4s timeout with one network
// retry), and a leash under that would answer 504 for a refund that is still
// going to succeed, then Stripe would retry an event the gateway had already
// given up on. 25s clears the handler's ceiling and Stripe's ~20s window.
//
// Answering late is safe because a retried event cannot refund twice. The event
// is claimed in Redis with SET NX before any work and the claim is replaced with
// processed/needs-reconciliation. The two refund branches use different Stripe
// idempotency keys (order-refund-<orderId> and order-refund-seller-unavailable-
// <sessionId>), but each key is stable across retries of the same event, so a
// retry that re-runs the same branch replays that refund instead of issuing a
// second one. A retry that landed in the other branch still cannot over-refund,
// because both branches call processRefund with total 0, a full refund of the
// intent, which Stripe refuses above what remains on the charge. The only
// duplicate a retry can produce is the buyer's notification email.
//
// This number is a ceiling, not a design. The durable fix is for the webhook to
// answer 200 immediately, mark the order refund-pending, and let the reconcile
// job issue the refund with that same key, which takes the gateway out of the
// refund path entirely.
const WEBHOOK_TIMEOUT_MS = Number(process.env.PROXY_WEBHOOK_TIMEOUT_MS || 25_000);

// Basic security headers on every response. The API only returns JSON, so nothing here affects the UIs.
app.disable("x-powered-by");
app.use((req: Request, res: Response, next: NextFunction) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  // no-referrer is the default for the JSON API. A handler that serves a document
  // may choose its own policy, so the default is only set where the response has
  // not already chosen one.
  //
  // This is defensive, not the fix that made the unsubscribe confirm button work.
  // express-http-proxy copies the upstream response's headers onto this response
  // after this middleware has run, so a handler's own Referrer-Policy already
  // replaces the default set here. The conditional exists so the default is not
  // re-imposed if that copy behaviour ever changes.
  if (!res.hasHeader("Referrer-Policy")) {
    res.setHeader("Referrer-Policy", "no-referrer");
  }
  res.setHeader("Strict-Transport-Security", "max-age=15552000");
  next();
});

app.use(
  cors({
    origin: corsOrigins,
    // X-CSRF-Token: the double-submit header the UIs send on cookie-authenticated
    // writes (row 297). Without it here the browser refuses the preflight.
    allowedHeaders: ["Content-Type", "Authorization", "X-CSRF-Token"],
    // Retry-After and the rate-limit headers, so a refused request reaches the page with the
    // wait it names still readable. Without this the browser strips them and a page can only
    // guess how long the refusal lasts. See packages/utils/cors-origins.ts.
    exposedHeaders: CORS_EXPOSED_HEADERS,
    credentials: true,
  })
);

// CSRF backstop next to the SameSite=Lax cookies; what it covers and what it
// does not is written in packages/middleware/origin-backstop.ts. It stays
// above every proxy mount, the Stripe webhook included, and
// tests/unit/origin-backstop.spec.ts fails if it moves below one or is dropped.
app.use(originBackstop(corsOrigins));

app.use(morgan("dev"));

// Stripe signs the exact bytes it sent, so the webhook must be proxied before
// the JSON parser touches the body (order-service verifies the signature with
// bodyParser.raw on its side). Mount it here even though the rest of /order
// is proxied below: if the webhook endpoint ever points at the gateway, the
// signature still verifies.
//
// The limiter below is the one that used to be missing here: this mount proxies
// straight to /api/create-order, so the /order mount further down - and its
// apiLimiter - never sees this path. Nothing else calls it (order-service's
// handler rejects anything without a stripe-signature header, orders.ts:133), so
// what is bounded is an unauthenticated flood that would otherwise cost an HMAC
// and a proxied body per request, forever.
//
// This is the backstop, not the control. It counts every request on the mount,
// per IP, and never reads a header to decide: skipping on stripe-signature here
// would only move the hole one layer out, because any client can set that header.
// The ceiling is far above any rate one merchant's Stripe account produces, so a
// legitimate delivery is refused only by a flood, and a flood is still bounded.
// The control on the unsigned path is the route's own limiter in order-service.
//
// The ceiling is higher than the API one because a bulk event or a backlog
// replay delivers a burst of events at once, and a 429 here is a retry Stripe
// schedules rather than a lost event. No path is exempt: the skip list is passed
// per limiter and this one gets none, because a mount-stripped path cannot be
// matched reliably and an unmetered route into the proxy is the thing this
// closes.
//
// Per IP - which depends on `trust proxy` resolving the real client. The default
// trusts private and loopback peers, so a load balancer on the private network
// is fine; behind a public-address proxy without TRUST_PROXY set, every caller
// shares one bucket, which turns the ceiling into a single global one - still far
// above a real account's rate, but no longer per client. DEPLOY.md says so at the
// TRUST_PROXY entry.
// The health paths, exempt from the general limiters but not from the webhook
// one: a health check never arrives on the webhook mount.
const HEALTH_PATHS = ["/gateway-health", "/health"];

const webhookLimiter = createRateLimiter(
  "webhook",
  60 * 1000,
  limitFromEnv("RATE_LIMIT_WEBHOOK_MAX", 1000),
  'Too many webhook deliveries. Stripe will retry.'
);

app.use(
  "/order/api/create-order",
  webhookLimiter,
  proxy(process.env.ORDER_SERVICE_URL || "http://localhost:6004", {
    parseReqBody: false,
    timeout: WEBHOOK_TIMEOUT_MS,
    proxyErrorHandler: makeProxyErrorHandler('POST /order/api/create-order (stripe webhook)', WEBHOOK_TIMEOUT_MS),
    proxyReqPathResolver: () => "/api/create-order",
    proxyReqOptDecorator: (proxyReqOpts: any, srcReq: Request) => {
      // The error handler reads elapsed time from this stamp. Without it a reset
      // on this mount could not be told from a timeout, and every reset was
      // reported as one.
      stampProxyStart(srcReq);
      proxyReqOpts.headers = proxyReqOpts.headers || {};
      proxyReqOpts.headers["x-forwarded-for"] =
        srcReq.ip || srcReq.socket.remoteAddress || "";
      proxyReqOpts.headers["x-internal-service-token"] = INTERNAL_SERVICE_TOKEN;
      return proxyReqOpts;
    },
  })
);

app.use(express.json({ limit: "5mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));
app.use(cookieParser());
// Client address behind a load balancer or reverse proxy. parseTrustProxy holds
// the ladder, so every service reads TRUST_PROXY the same way: the default trusts
// only private and loopback peers, a hop count or a range list is taken as given,
// "false" trusts nothing, and "true" is refused because trusting every hop lets
// any client pick its own rate-limit bucket with an x-forwarded-for header.
app.set("trust proxy", parseTrustProxy(process.env.TRUST_PROXY));

app.use((req: Request, res: Response, next: NextFunction) => {
  req.headers['x-request-id'] = (req.headers['x-request-id'] as string) || uuidv4();
  res.setHeader('x-request-id', req.headers['x-request-id'] as string);
  next();
});

const generalLimiter = createRateLimiter(
  "general",
  60 * 1000,
  limitFromEnv("RATE_LIMIT_GENERAL_MAX", 100),
  'Too many requests. Please wait a moment before trying again.',
  HEALTH_PATHS
);



// The api group: one bucket per mount so a caller spending its budget on one
// service cannot be refused on the others, plus a looser per-address backstop
// over the whole group. Both numbers and the reasoning are in rate-limiters.ts.
const apiBackstopLimiter = createApiBackstopLimiter(HEALTH_PATHS);
const apiRouteLimiters = {
  blogs: createApiRouteLimiter("blogs", HEALTH_PATHS),
  recommendation: createApiRouteLimiter("recommendation", HEALTH_PATHS),
  chatting: createApiRouteLimiter("chatting", HEALTH_PATHS),
  admin: createApiRouteLimiter("admin", HEALTH_PATHS),
  order: createApiRouteLimiter("order", HEALTH_PATHS),
  seller: createApiRouteLimiter("seller", HEALTH_PATHS),
  product: createApiRouteLimiter("product", HEALTH_PATHS),
  // The non-sensitive /api paths (logged-in-user, addresses, follows) used to
  // share the one api bucket with the seven service mounts. They get their own
  // now, which is the same fairness the mounts get.
  authApi: createApiRouteLimiter("auth-api", HEALTH_PATHS),
};


// The dashboard group: one bucket per mount so a panel that spends its budget
// cannot lock the admin out of the rest of the dashboard, plus a per-address
// backstop over the group. Both numbers and the reasoning are in rate-limiters.ts.
const dashboardBackstopLimiter = createDashboardBackstopLimiter(HEALTH_PATHS);
const dashboardRouteLimiters = {
  revenue: createDashboardRouteLimiter("revenue", HEALTH_PATHS),
  dashboard: createDashboardRouteLimiter("dashboard", HEALTH_PATHS),
  orders: createDashboardRouteLimiter("orders", HEALTH_PATHS),
};


const monitoringLimiter = createRateLimiter(
  "monitoring",
  60 * 1000,
  limitFromEnv("RATE_LIMIT_MONITORING_MAX", 1000),
  'Monitoring rate limit exceeded. Please contact system administrator.',
  HEALTH_PATHS
);

// Refresh sits between login and ordinary API use: it must work every 15
// minutes per open tab, but it mints sessions, so it gets its own tighter
// limit instead of the shared API one.
const refreshLimiter = createRateLimiter(
  "refresh",
  60 * 1000,
  limitFromEnv("RATE_LIMIT_REFRESH_MAX", 30),
  'Too many session refreshes. Please wait a moment before trying again.',
  HEALTH_PATHS
);

const authLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: limitFromEnv("RATE_LIMIT_AUTH_MAX", 5),
  store: new RedisRateLimitStore("auth"),
  // One shared bucket for login, registration, OTP verify and password reset
  // meant a busy shared IP (an office, a campus NAT) locked ITSELF out of all
  // of them. Each sensitive path gets its own bucket now.
  keyGenerator: (req: Request) =>
    `${ipKeyGenerator(req.ip || req.socket.remoteAddress || 'anonymous')}:${normalizeRoutePath(req.path)}`,
  handler: (req: Request, res: Response) => {
    // The body used to carry retryAfter and no header; the header is what every
    // client in the tree reads, so the number goes there and the body keeps the
    // envelope only.
    res.set('Retry-After', '60');
    res.status(429).json({
      status: 'error',
      message: 'Too many auth attempts. Please wait before trying again.',
      code: 'rate_limited',
    });
  },
});

app.get("/gateway-health", (req, res) => {
  res.send({ message: "Welcome to api-gateway!" });
});

app.get("/health", (req, res) => {
  res.status(200).json({ status: "ok", service: "api-gateway", uptimeSeconds: Math.round(process.uptime()) });
});

const makeProxyOptions = (
  mount: string,
  pathResolver?: (req: Request) => string,
  timeoutMs: number = PROXY_TIMEOUT_MS,
) => ({
  timeout: timeoutMs,
  proxyErrorHandler: makeProxyErrorHandler(mount, timeoutMs),
  proxyReqOptDecorator: (proxyReqOpts: any, srcReq: Request) => {
    // Stamped so the error handler can tell a timeout from a reset upstream.
    stampProxyStart(srcReq);
    proxyReqOpts.headers = proxyReqOpts.headers || {};
    // Services see only the gateway as the caller, so pass the real client address on.
    proxyReqOpts.headers['x-forwarded-for'] = srcReq.ip || srcReq.socket.remoteAddress || '';
    proxyReqOpts.headers['x-internal-service-token'] = INTERNAL_SERVICE_TOKEN;
    proxyReqOpts.headers['x-request-id'] = proxyReqOpts.headers['x-request-id'] || '';
    return proxyReqOpts;
  },
  ...(pathResolver ? { proxyReqPathResolver: pathResolver } : {}),
});

// Where each service lives. Defaults match the local ports; override with env in deployment.
const services = {
  auth: process.env.AUTH_SERVICE_URL || "http://localhost:6001",
  product: process.env.PRODUCT_SERVICE_URL || "http://localhost:6002",
  seller: process.env.SELLER_SERVICE_URL || "http://localhost:6003",
  order: process.env.ORDER_SERVICE_URL || "http://localhost:6004",
  admin: process.env.ADMIN_SERVICE_URL || "http://localhost:6005",
  chatting: process.env.CHATTING_SERVICE_URL || "http://localhost:6006",
  recommendation: process.env.RECOMMENDATION_SERVICE_URL || "http://localhost:6007",
  blog: process.env.BLOG_SERVICE_URL || "http://localhost:6009",
  logger: process.env.LOGGER_SERVICE_URL || "http://localhost:6008",
};

// routes

// Health checks first, on a short leash: they exist to answer fast, and one that
// waits the normal 30s tells an operator nothing that a timeout would not.
const healthMounts: Array<[string, string]> = [
  ["/admin/health", services.admin],
  ["/order/health", services.order],
  ["/seller/health", services.seller],
  ["/product/health", services.product],
  ["/chatting/health", services.chatting],
  ["/recommendation/health", services.recommendation],
  ["/blogs/health", services.blog],
];
for (const [path, target] of healthMounts) {
  app.use(path, proxy(target, makeProxyOptions(`health ${path}`, () => "/health", HEALTH_TIMEOUT_MS)));
}

// The one route that legitimately takes longer than the default: cancelling an
// order refunds inside the request today, about 42s end to end. Deleted when
// the refund moves off the response path.
app.use(
  "/order/api/cancel-order",
  apiBackstopLimiter,
  apiRouteLimiters.order,
  // The resolver is not optional here: mounted this deep, the proxy would
  // otherwise forward only the part of the path below the mount, and the order
  // service would answer "Cannot PUT /<id>".
  proxy(
    services.order,
    makeProxyOptions("/order/api/cancel-order", (req) => `/api/cancel-order${req.url}`, CANCEL_TIMEOUT_MS),
  ),
);

app.use('/admin/api/dashboard/resource-monitor', monitoringLimiter, proxy(services.admin, makeProxyOptions('/admin/api/dashboard/resource-monitor', () => '/api/dashboard/resource-monitor'))); // ultra-high for monitoring
app.use('/admin/api/dashboard/system-stats', monitoringLimiter, proxy(services.admin, makeProxyOptions('/admin/api/dashboard/system-stats', () => '/api/dashboard/system-stats'))); // ultra-high for stats
app.use('/admin/api/dashboard/revenue', dashboardBackstopLimiter, dashboardRouteLimiters.revenue, proxy(services.admin, makeProxyOptions('/admin/api/dashboard/revenue', () => '/api/dashboard/revenue'))); // specific route for revenue
app.use('/admin/api/dashboard', dashboardBackstopLimiter, dashboardRouteLimiters.dashboard, proxy(services.admin, makeProxyOptions('/admin/api/dashboard', (req) => `/api/dashboard${req.url}`))); // high capacity for dashboards
app.use('/order/api/get-recent-orders', dashboardBackstopLimiter, dashboardRouteLimiters.orders, proxy(services.order, makeProxyOptions('/order/api/get-recent-orders', () => '/api/get-recent-orders'))); // high capacity for order dashboard
app.use("/blogs", apiBackstopLimiter, apiRouteLimiters.blogs, proxy(services.blog, makeProxyOptions("/blogs")));
app.use("/recommendation", apiBackstopLimiter, apiRouteLimiters.recommendation, proxy(services.recommendation, makeProxyOptions("/recommendation")));
app.use("/chatting", apiBackstopLimiter, apiRouteLimiters.chatting, proxy(services.chatting, makeProxyOptions("/chatting"))); // standard limits
app.use("/admin", apiBackstopLimiter, apiRouteLimiters.admin, proxy(services.admin, makeProxyOptions("/admin"))); // standard limits
app.use("/order", apiBackstopLimiter, apiRouteLimiters.order, proxy(services.order, makeProxyOptions("/order"))); // standard limits
app.use("/seller", apiBackstopLimiter, apiRouteLimiters.seller, proxy(services.seller, makeProxyOptions("/seller"))); // standard limits
app.use("/product", apiBackstopLimiter, apiRouteLimiters.product, proxy(services.product, makeProxyOptions("/product"))); // standard limits
// Only the sensitive auth paths get the strict limit; /refresh-token gets its
// own dedicated one. Everything else under /api (logged-in-user, addresses,
// follows...) uses the normal API limit.
const strictAuthPaths = new Set([
  "/login-user",
  "/login-seller",
  "/login-admin",
  // The admin second factor's pre-session routes: each one is a guess at a six-digit code
  // or a ten-character recovery code, so they belong on the strict bucket with the
  // sign-ins rather than the ordinary API allowance.
  "/admin-mfa/verify",
  "/admin-mfa/recovery",
  "/admin-mfa/enrol/start",
  "/admin-mfa/enrol/confirm",
  "/user-registration",
  "/seller-registration",
  "/verify-user",
  "/verify-seller",
  "/forget-password-user",
  "/forget-password-seller",
  "/verify-password-user",
  "/verify-password-seller",
  "/reset-password-user",
  "/reset-password-seller",
]);
const authRouteLimiter = (req: Request, res: Response, next: NextFunction) => {
  // /LOGIN-USER and /login-user/ reach the same handler, so normalise before the
  // lookup or they would fall through to the looser API limiter.
  const path = normalizeRoutePath(req.path);
  if (path === "/refresh-token") return refreshLimiter(req, res, next);
  if (strictAuthPaths.has(path)) return authLimiter(req, res, next);
  // The group backstop first, then this group's own bucket. If the backstop
  // refuses it answers and never calls this, which is the point.
  return apiBackstopLimiter(req, res, () => apiRouteLimiters.authApi(req, res, next));
};

app.use('/api', authRouteLimiter, proxy(services.auth, makeProxyOptions('/api', (req) => `/api${req.url}`))); // auth routes
app.use("/", generalLimiter, proxy(services.auth, makeProxyOptions("/"))); // general limits


app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ status: 'error', message: EDGE_REFUSALS.bodyUnreadable });
  }
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ status: 'error', message: EDGE_REFUSALS.bodyTooLarge });
  }
  console.error('[api-gateway] Unhandled error:', err);
  return res.status(500).json({ status: 'error', message: EDGE_REFUSALS.unhandled });
});

const port = process.env.PORT || 8080;

// The listener used to be gated on the site-config read. A database that cannot
// answer takes the driver's whole server-selection timeout to say so - 30.4s
// measured against an unreachable host, P2010 - so a deploy with a bad
// DATABASE_URL opened no port for half a minute: long enough for a platform
// health check to kill the container, and long enough for a person to restart it
// into the same hole.
//
// So the read gets a deadline and the gateway listens either way. On a healthy
// database nothing changes: the read answers in milliseconds and the categories
// exist before the first request. When it does not answer in time the gateway
// starts anyway and says so in one line; the read keeps running in the
// background, and the categories appear when it lands.
//
// What this does not improve: a read that fails. initializeConfig catches its own
// errors, logs "Error initializing site config:" and returns normally, so the old
// `.catch` that exited never ran, and the one below is unreachable for the same
// reason - it is kept only so a future change that lets initializeConfig throw
// does not become an unhandled rejection. A failed read counts as settled, so it
// prints no timeout line and the gateway listens with the config missing, exactly
// as it does today. The improvement here is the hang path, not the failure path.
const configReady = initializeConfig()
  .then(() => true)
  .catch((error) => {
    console.error("[api-gateway] site config was not initialised:", (error as Error)?.message ?? error);
    return false;
  });

const boot = async () => {
  const settled = await waitForConfig(configReady, SITE_CONFIG_WAIT_MS);
  if (!settled) console.error(SITE_CONFIG_TIMEOUT_LINE);

  const server = app.listen(port, () => {
    console.log(`api-gateway running on port ${port}`);
  });
  // The two sockets an HTTP proxy cannot carry: a WebSocket asks the server to
  // stop parsing HTTP at the upgrade, which is past the point express-http-proxy
  // works at. They arrive on this same server, on their own paths, and are
  // tunnelled to the service behind each from here. Every other route, including
  // every HTTP request on these paths, is untouched: this listens for upgrades
  // only, and an upgrade on a path not named in the table is closed without an
  // answer, as it was before either socket existed.
  const closeWebSocketTunnels = installWebSocketUpgrades(server, [
    { name: "chat", path: CHAT_SOCKET_PATH, target: services.chatting },
    { name: "admin log", path: LOG_SOCKET_PATH, target: services.logger },
  ]);
  server.on("error", console.error);
  installGracefulShutdown({ service: "api-gateway", server, closeSockets: closeWebSocketTunnels });
};

void boot();
