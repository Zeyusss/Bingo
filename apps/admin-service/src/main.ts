// Load environment variables
require('dotenv').config({ path: require('path').resolve(__dirname, '../../../.env') });

import { requireEnv } from "@packages/libs/validation/requireEnv";
import { assertPrismaClientMatchesSchema } from "@packages/libs/prisma/client-schema-stamp";
import { parseCorsOrigins } from '@packages/utils/cors-origins';
import { parseTrustProxy } from "@packages/utils/trust-proxy";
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

import { errorMiddleware } from '@packages/error-handler/error-middleware';
import { createLoggingMiddleware, createErrorLoggingMiddleware } from '@packages/middleware/logging.middleware';
import checkInternalToken from '@packages/middleware/check-internal-token';
import { notFoundHandler } from '@packages/middleware/not-found';
import { mountHealthRoutes } from "@packages/middleware/health";
import prisma from "@packages/libs/prisma";
import cookieParser  from 'cookie-parser';
import cors from 'cors';

import { installGracefulShutdown } from "@packages/libs/lifecycle";
import express from 'express';
import router from './routes/admin.routes';
import sliderRouter from './routes/slider.routes';
import { applyExpress4Compat } from "@packages/middleware/express4-compat";

const corsOrigins = parseCorsOrigins(process.env.CORS_ORIGINS);



// The boot refuses on a client older than prisma/schema.prisma rather than serving until the first
// write that names a new field and reporting it as an unknown argument (see client-schema-stamp.ts).
assertPrismaClientMatchesSchema();

const app = express();
// Nothing was set here before, so Express trusted no proxy and req.ip was always
// the socket address. Behind the gateway that is the gateway's address: every
// admin would share one bucket. The shared parser defaults to private and loopback
// ranges, and TRUST_PROXY can name a different proxy network.
app.set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY));

// Row 299: the CSRF header the UIs send on every write. Without it in the
// allowlist the preflight drops the request before the service sees it.
app.use(cors({ origin: corsOrigins, allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token'], credentials: true }));

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));
applyExpress4Compat(app);
app.use(cookieParser());

// Add logging middleware
mountHealthRoutes(app, "admin-service", { database: prisma });
app.use(createLoggingMiddleware('admin-service'));

app.use(checkInternalToken);

app.get('/', (req, res) => {
  res.send({ message: 'Welcome to admin-service!' });
});

// routes
app.use("/api", router)
app.use("/api/sliders", sliderRouter)

// Add error logging middleware before error handler
app.use(notFoundHandler);
app.use(createErrorLoggingMiddleware('admin-service'));
app.use(errorMiddleware);

const port = process.env.PORT || 6005;
const server = app.listen(port, () => {
  console.log(`Listening at http://localhost:${port}/api`);
});
server.on('error', console.error);

installGracefulShutdown({ service: "admin-service", server });
