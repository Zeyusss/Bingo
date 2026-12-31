require('dotenv').config({ path: require('path').resolve(__dirname, '../../../.env') });

import { requireEnv } from "@packages/libs/validation/requireEnv";
import { assertPrismaClientMatchesSchema } from "@packages/libs/prisma/client-schema-stamp";
import { parseCorsOrigins } from "@packages/utils/cors-origins";
// Row 299: REFRESH_TOKEN_SECRET is what the CSRF check verifies with, so a
// service without it would refuse every write it guards. Missing is a boot
// failure that names the variable, not a runtime 403 nobody can explain.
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

import { errorMiddleware } from "@packages/error-handler/error-middleware";
import { createLoggingMiddleware, createErrorLoggingMiddleware } from '@packages/middleware/logging.middleware';
import checkInternalToken from '@packages/middleware/check-internal-token';
import { notFoundHandler } from '@packages/middleware/not-found';
import { mountHealthRoutes } from "@packages/middleware/health";
import prisma from "@packages/libs/prisma";
import { installGracefulShutdown, registeredJobSpecs } from "@packages/libs/lifecycle";
import { publishJobRegistry, publicJobRecordHealth } from "@packages/libs/job-runs";
import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import { parseTrustProxy } from "@packages/utils/trust-proxy";
import router from "./routes/seller.routes";
import "./jobs/shop-deletion.job";
import { applyExpress4Compat } from "@packages/middleware/express4-compat";


// The boot refuses on a client older than prisma/schema.prisma rather than serving until the first
// write that names a new field and reporting it as an unknown argument (see client-schema-stamp.ts).
assertPrismaClientMatchesSchema();

const app = express();

// The public shop reads are counted per client address
// (middleware/publicReadLimiter.ts): the three a shopper's browser issues, and the
// backstop on the fourth. An address only survives the hop if this is set: the
// gateway forwards the real client as a single x-forwarded-for entry
// (apps/api-gateway/src/main.ts:298) and this ladder trusts loopback and private
// peers by default, so a request through the gateway is counted as the shopper and
// one sent straight at the service is counted as its own peer. Without it every
// request through the gateway carries the gateway's address and one 120-a-minute
// bucket becomes a ceiling for the whole site - the failure DEPLOY.md warns about
// for every address-keyed limiter. That is the backstop's ceiling too: it is ten
// times higher, but it is still one bucket for the site, and it is the only thing
// bounding the fourth read until that read stops crossing the public edge. Once it
// does (SELLER_SERVICE_INTERNAL_URL on the storefront), the backstop is keyed on the
// storefront's own address and is a site-wide 6000 a minute rather than 200. Set
// before anything mounts, so no request is handled under the default.
app.set("trust proxy", parseTrustProxy(process.env.TRUST_PROXY));

// Row 392: publish the jobs this process actually registered, so the admin cron
// dashboard lists them from the registry the code uses instead of a list someone
// keeps by hand. The job modules above have already registered themselves by the
// time this line runs; a job removed from the code stops being published here.
void publishJobRegistry("seller-service", registeredJobSpecs());

const corsOrigins = parseCorsOrigins(process.env.CORS_ORIGINS);

app.use(
  cors({
    origin: corsOrigins,
    // Row 299: the CSRF header the UIs send on every write. Without it in the
    // allowlist the preflight drops the request before the service sees it.
    allowedHeaders: ["Content-Type", "Authorization", "X-CSRF-Token"],
    credentials: true,
  })
);

app.use(express.json({ limit: '10mb' }));
applyExpress4Compat(app);
app.use(cookieParser());


mountHealthRoutes(app, "seller-service", { database: prisma, details: () => ({ jobRecordHealth: publicJobRecordHealth() }) });
app.use(createLoggingMiddleware('seller-service'));

app.use(checkInternalToken);

app.get("/", (req, res) => {
  res.send({ message: "Seller Service API" });
});

// routes
app.use("/api", router);


app.use(notFoundHandler);
app.use(createErrorLoggingMiddleware('seller-service'));

app.use(errorMiddleware);

const port = process.env.PORT || 6003;
const server = app.listen(port, () => {
  console.log(`Seller service listening at http://localhost:${port}/api`);
});

server.on("error", (err) => {
  console.error("Server error:", err);
});

installGracefulShutdown({ service: "seller-service", server });
