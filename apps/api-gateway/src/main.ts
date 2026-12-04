import express, { Request, Response, NextFunction } from "express";
import { parseCorsOrigins } from "@packages/utils/cors-origins";
import cors from "cors";
import proxy from "express-http-proxy";
import morgan from "morgan";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { normalizeRoutePath } from "./normalize-path";
import { RedisRateLimitStore } from "@packages/libs/redis/rate-limit-store";
import cookieParser from "cookie-parser";
import initializeConfig from "./libs/initializeSiteConfig";
import { v4 as uuidv4 } from 'uuid';

const app = express();

// In production the CORS allowlist and the Origin check below must not fall
// back to localhost: that silently breaks login for every real user. Fail at
// boot so the value gets set at deploy time instead.
if (process.env.NODE_ENV === "production" && !process.env.CORS_ORIGINS) {
  console.error("[api-gateway] CORS_ORIGINS is not set. Refusing to start in production.");
  process.exit(1);
}
const corsOrigins = parseCorsOrigins(process.env.CORS_ORIGINS, process.env.NODE_ENV, { requiredInProduction: true });
const INTERNAL_SERVICE_TOKEN = process.env.INTERNAL_SERVICE_TOKEN;

// Services reject any request without this token, so without it nothing works.
if (!INTERNAL_SERVICE_TOKEN) {
  console.error("[api-gateway] INTERNAL_SERVICE_TOKEN is not set. Refusing to start.");
  process.exit(1);
}

// Basic security headers on every response. The API only returns JSON, so nothing here affects the UIs.
app.disable("x-powered-by");
app.use((req: Request, res: Response, next: NextFunction) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Strict-Transport-Security", "max-age=15552000");
  next();
});

app.use(
  cors({
    origin: corsOrigins,
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: true,
  })
);

// CSRF backstop next to the SameSite=Lax cookies: a state-changing request
// that carries an Origin header must come from one of our own sites. API
// clients (curl, scripts, server-to-server) send no Origin and are unaffected;
// browsers always send one on cross-site POSTs, where a forgery dies here.
const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const allowedOrigins = new Set(corsOrigins.map((o) => o.trim()));
app.use((req: Request, res: Response, next: NextFunction) => {
  const origin = req.headers.origin;
  if (STATE_CHANGING.has(req.method) && origin && !allowedOrigins.has(origin)) {
    return res
      .status(403)
      .json({ status: "error", message: "Unsupported request origin." });
  }
  next();
  return;
});

app.use(morgan("dev"));

// Stripe signs the exact bytes it sent, so the webhook must be proxied before
// the JSON parser touches the body (order-service verifies the signature with
// bodyParser.raw on its side). Mount it here even though the rest of /order
// is proxied below: if the webhook endpoint ever points at the gateway, the
// signature still verifies. No rate limiter - Stripe retries must get through.
app.use(
  "/order/api/create-order",
  proxy(process.env.ORDER_SERVICE_URL || "http://localhost:6004", {
    parseReqBody: false,
    proxyReqPathResolver: () => "/api/create-order",
    proxyReqOptDecorator: (proxyReqOpts: any, srcReq: Request) => {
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
// Client address behind a load balancer or reverse proxy.
// TRUST_PROXY accepts what Express accepts: a hop count (1), "false", or a list
// of addresses/ranges. The default trusts only private and loopback peers, so a
// proxy on the same network is understood, while a client connecting directly
// from the internet cannot fake its address with an x-forwarded-for header.
const trustProxyEnv = (process.env.TRUST_PROXY || "").trim();
app.set(
  "trust proxy",
  trustProxyEnv === ""
    ? "loopback, linklocal, uniquelocal"
    : /^\d+$/.test(trustProxyEnv)
      ? Number(trustProxyEnv)
      : trustProxyEnv === "false"
        ? false
        : trustProxyEnv === "true"
          ? true
          : trustProxyEnv
);

app.use((req: Request, res: Response, next: NextFunction) => {
  req.headers['x-request-id'] = (req.headers['x-request-id'] as string) || uuidv4();
  res.setHeader('x-request-id', req.headers['x-request-id'] as string);
  next();
});

// sliding window rate limiting
const createRateLimiter = (name: string, windowMs: number, max: number, message: string) => {
  return rateLimit({
    windowMs,
    max,
    // One counter for all replicas; the default in-memory store would give
    // every replica its own full limit.
    store: new RedisRateLimitStore(name),
    message: { 
      error: message,
      retryAfter: Math.ceil(windowMs / 1000),
      type: 'rate_limit_exceeded'
    },
    standardHeaders: true, 
    legacyHeaders: false, 
    keyGenerator: (req: Request) => {
      // ipKeyGenerator folds an IPv6 address to its /56 so a client cannot
      // dodge the limit by rotating addresses inside its own block
      return ipKeyGenerator(req.ip || req.socket.remoteAddress || 'anonymous');
    },
    handler: (req, res) => {
      const retryAfter = Math.ceil(windowMs / 1000);
      res.set({
        'Retry-After': retryAfter.toString(),
        'X-RateLimit-Limit': max.toString(),
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Reset': new Date(Date.now() + windowMs).toISOString()
      });
      res.status(429).json({
        status: 'error',
        message: message,
        details: { retryAfter, type: 'rate_limit_exceeded', timestamp: new Date().toISOString() }
      });
    },
    skip: (req) => {
      return req.path === '/gateway-health' || req.path === '/health';
    }
  });
};


// Defaults are the production limits; environments (CI, staging) override
// them with RATE_LIMIT_*_MAX instead of the code masking their 429s.
const limitFromEnv = (name: string, dflt: number) => {
  const v = parseInt(process.env[name] || "", 10);
  return Number.isFinite(v) && v > 0 ? v : dflt;
};

const generalLimiter = createRateLimiter(
  "general",
  60 * 1000,
  limitFromEnv("RATE_LIMIT_GENERAL_MAX", 100),
  'Too many requests. Please wait a moment before trying again.'
);



const apiLimiter = createRateLimiter(
  "api",
  60 * 1000,
  limitFromEnv("RATE_LIMIT_API_MAX", 200),
  'API rate limit exceeded. Please reduce request frequency.'
);


const dashboardLimiter = createRateLimiter(
  "dashboard",
  60 * 1000,
  limitFromEnv("RATE_LIMIT_DASHBOARD_MAX", 500),
  'Dashboard rate limit exceeded. Reducing polling frequency temporarily.'
);


const monitoringLimiter = createRateLimiter(
  "monitoring",
  60 * 1000,
  limitFromEnv("RATE_LIMIT_MONITORING_MAX", 1000),
  'Monitoring rate limit exceeded. Please contact system administrator.'
);

// Refresh sits between login and ordinary API use: it must work every 15
// minutes per open tab, but it mints sessions, so it gets its own tighter
// limit instead of the shared API one.
const refreshLimiter = createRateLimiter(
  "refresh",
  60 * 1000,
  limitFromEnv("RATE_LIMIT_REFRESH_MAX", 30),
  'Too many session refreshes. Please wait a moment before trying again.'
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
    res.status(429).json({
      status: 'error',
      message: 'Too many auth attempts. Please wait before trying again.',
      retryAfter: 60,
    });
  },
});

app.get("/gateway-health", (req, res) => {
  res.send({ message: "Welcome to api-gateway!" });
});

app.get("/health", (req, res) => {
  res.status(200).json({ status: "ok", service: "api-gateway", uptimeSeconds: Math.round(process.uptime()) });
});

const makeProxyOptions = (pathResolver?: (req: Request) => string) => ({
  proxyReqOptDecorator: (proxyReqOpts: any, srcReq: Request) => {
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
};

// routes
app.use('/admin/api/dashboard/resource-monitor', monitoringLimiter, proxy(services.admin, makeProxyOptions(() => '/api/dashboard/resource-monitor'))); // ultra-high for monitoring
app.use('/admin/api/dashboard/system-stats', monitoringLimiter, proxy(services.admin, makeProxyOptions(() => '/api/dashboard/system-stats'))); // ultra-high for stats
app.use('/admin/api/dashboard/revenue', dashboardLimiter, proxy(services.admin, makeProxyOptions(() => '/api/dashboard/revenue'))); // specific route for revenue
app.use('/admin/api/dashboard', dashboardLimiter, proxy(services.admin, makeProxyOptions((req) => `/api/dashboard${req.url}`))); // high capacity for dashboards
app.use('/order/api/get-recent-orders', dashboardLimiter, proxy(services.order, makeProxyOptions(() => '/api/get-recent-orders'))); // high capacity for order dashboard
app.use("/blogs", apiLimiter, proxy(services.blog, makeProxyOptions()));
app.use("/recommendation", apiLimiter, proxy(services.recommendation, makeProxyOptions()));
app.use("/chatting", apiLimiter, proxy(services.chatting, makeProxyOptions())); // standard limits 
app.use("/admin", apiLimiter, proxy(services.admin, makeProxyOptions())); // standard limits
app.use("/order", apiLimiter, proxy(services.order, makeProxyOptions())); // standard limits 
app.use("/seller", apiLimiter, proxy(services.seller, makeProxyOptions())); // standard limits 
app.use("/product", apiLimiter, proxy(services.product, makeProxyOptions())); // standard limits
// Only the sensitive auth paths get the strict limit; /refresh-token gets its
// own dedicated one. Everything else under /api (logged-in-user, addresses,
// follows...) uses the normal API limit.
const strictAuthPaths = new Set([
  "/login-user",
  "/login-seller",
  "/login-admin",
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
  return strictAuthPaths.has(path)
    ? authLimiter(req, res, next)
    : apiLimiter(req, res, next);
};

app.use('/api', authRouteLimiter, proxy(services.auth, makeProxyOptions((req) => `/api${req.url}`))); // auth routes
app.use("/", generalLimiter, proxy(services.auth, makeProxyOptions())); // general limits


app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ status: 'error', message: 'Invalid request body.' });
  }
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ status: 'error', message: 'Request body is too large.' });
  }
  console.error('[api-gateway] Unhandled error:', err);
  return res.status(500).json({ status: 'error', message: 'Internal gateway error' });
});

const port = process.env.PORT || 8080;
initializeConfig()
  .then(() => {
    const server = app.listen(port, () => {
      console.log(`api-gateway running on port ${port}`);
    });
    server.on("error", console.error);
  })
  .catch((err) => {
    console.error('Failed to initialize config:', err);
    process.exit(1);
  });
