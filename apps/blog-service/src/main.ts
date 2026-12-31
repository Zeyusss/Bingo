require("dotenv").config({
  path: require("path").resolve(__dirname, "../../../.env"),
});

import { requireEnv } from "@packages/libs/validation/requireEnv";
import { assertPrismaClientMatchesSchema } from "@packages/libs/prisma/client-schema-stamp";
import { parseCorsOrigins } from "@packages/utils/cors-origins";
// Row 299: REFRESH_TOKEN_SECRET is what the CSRF check verifies with - the token
// is an HMAC of the refresh session keyed from it - so a service without it
// would refuse every write it guards. Missing is a boot failure, not a runtime
// 403 nobody can explain.
requireEnv(
  "DATABASE_URL",
  "ACCESS_TOKEN_SECRET",
  "REFRESH_TOKEN_SECRET",
  "INTERNAL_SERVICE_TOKEN",
  // Row 4348: the controllers in this service mount ImageKit, which builds its client at import and
  // throws in the constructor when the key, the secret or the endpoint is missing. A boot check that
  // passed without them was a check that died three variables later, at module load, with a stack
  // trace instead of a named list.
  "IMAGEKIT_PUBLIC_KEY",
  "IMAGEKIT_SECRET_KEY",
  "IMAGEKIT_URL_ENDPOINT",
);

import { installGracefulShutdown } from "@packages/libs/lifecycle";
import express from "express";
import cookieParser from "cookie-parser";
import cors from "cors";
import blogRoutes from "./routes/blog.routes";
import { errorMiddleware } from "@packages/error-handler/error-middleware";
import {
  createLoggingMiddleware,
  createErrorLoggingMiddleware,
} from "@packages/middleware/logging.middleware";
import checkInternalToken from "@packages/middleware/check-internal-token";
import { notFoundHandler } from "@packages/middleware/not-found";
import { mountHealthRoutes } from "@packages/middleware/health";
import prisma from "@packages/libs/prisma";
import { applyExpress4Compat } from "@packages/middleware/express4-compat";
import { parseTrustProxy } from "@packages/utils/trust-proxy";


// The boot refuses on a client older than prisma/schema.prisma rather than serving until the first
// write that names a new field and reporting it as an unknown argument (see client-schema-stamp.ts).
assertPrismaClientMatchesSchema();

const app = express();

// The blog routes are rate-limited per client address (middleware/rateLimiter),
// and the gateway is the only peer that reaches this service. Without this every
// request would carry the gateway's address and share one bucket.
app.set("trust proxy", parseTrustProxy(process.env.TRUST_PROXY));

const corsOrigins = parseCorsOrigins(process.env.CORS_ORIGINS);

app.use(
  cors({
    origin: corsOrigins,
    credentials: true,
    // Row 299: the CSRF header the UIs send on every write. Without it in the
    // allowlist the preflight drops the request before the service sees it.
    allowedHeaders: ["Content-Type", "Authorization", "X-CSRF-Token"],
  })
);


app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ limit: "10mb", extended: true }));
applyExpress4Compat(app);

app.use(cookieParser());
mountHealthRoutes(app, "blog-service", { database: prisma });
app.use(createLoggingMiddleware("blog-service"));

app.use(checkInternalToken);

app.use("/", blogRoutes);


// Default route
app.get("/", (_, res) => {
  res.send({ message: "Blog Service is running" });
});


// Express 5 refuses a bare "*" path; no path means every request that got this far.
app.use(notFoundHandler);

app.use(createErrorLoggingMiddleware("blog-service"));
app.use(errorMiddleware);

const port = process.env.PORT || 6009;
const server = app.listen(port, () => {
  console.log(`Blog service running at http://localhost:${port}/`);
});
server.on("error", console.error);

installGracefulShutdown({ service: "blog-service", server });
