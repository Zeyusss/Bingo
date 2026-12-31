require('dotenv').config({ path: require('path').resolve(__dirname, '../../../.env') });

import { requireEnv } from "@packages/libs/validation/requireEnv";
import { assertPrismaClientMatchesSchema } from "@packages/libs/prisma/client-schema-stamp";
import { parseCorsOrigins } from "@packages/utils/cors-origins";
import { parseTrustProxy } from "@packages/utils/trust-proxy";
// REFRESH_TOKEN_SECRET is what the CSRF check verifies with - the token is an
// HMAC of the refresh session keyed from it - so a service without it would
// refuse every write it guards (row 484). Missing is a boot failure, not a
// runtime 403 nobody can explain.
requireEnv(
  "DATABASE_URL",
  "ACCESS_TOKEN_SECRET",
  "REFRESH_TOKEN_SECRET",
  "INTERNAL_SERVICE_TOKEN",
  "EMAIL_UNSUBSCRIBE_SECRET",
  // Row 4348: the controllers in this service mount ImageKit, which builds its client at import and
  // throws in the constructor when the key, the secret or the endpoint is missing. A boot check that
  // passed without them was a check that died three variables later, at module load, with a stack
  // trace instead of a named list.
  "IMAGEKIT_PUBLIC_KEY",
  "IMAGEKIT_SECRET_KEY",
  "IMAGEKIT_URL_ENDPOINT",
);

import { assertPublicApiUrlConfigured } from "@packages/utils/unsubscribe-token";

import { installGracefulShutdown, registeredJobSpecs } from "@packages/libs/lifecycle";
import { publishJobRegistry, publicJobRecordHealth } from "@packages/libs/job-runs";
import express from 'express';
import "./jobs/product-cron.job"
import "./jobs/cart-abandonment.job"
import cors from 'cors';
import { errorMiddleware } from '@packages/error-handler/error-middleware';
import { createLoggingMiddleware, createErrorLoggingMiddleware } from '@packages/middleware/logging.middleware';
import checkInternalToken from '@packages/middleware/check-internal-token';
import { notFoundHandler } from '@packages/middleware/not-found';
import { mountHealthRoutes } from "@packages/middleware/health";
import prisma from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import cookieParser from 'cookie-parser';
import { globalRateLimiter } from './middleware/rateLimiter';
import router from './routes/product.routes';
import cartRouter from './routes/cart.routes';
import wishlistRouter from './routes/wishlist.routes';
import abandonedCartRouter from './routes/abandoned-cart.routes';
import swaggerUi from 'swagger-ui-express';
import { applyExpress4Compat } from "@packages/middleware/express4-compat";
const swaggerDocument = require('./swagger-output.json');

// Row 1691: every reminder email carries an unsubscribe link, and the link is
// built from the public API URL. A deploy that set neither PUBLIC_API_URL nor
// NEXT_PUBLIC_SERVER_URL used to ship http://localhost:8080 in every email, which
// a buyer discovers by clicking. Boot refuses instead, in production only.
assertPublicApiUrlConfigured();


// The boot refuses on a client older than prisma/schema.prisma rather than serving until the first
// write that names a new field and reporting it as an unknown argument (see client-schema-stamp.ts).
assertPrismaClientMatchesSchema();

const app = express();

// Row 392: publish the jobs this process actually registered, so the admin cron
// dashboard lists them from the registry the code uses instead of a list someone
// keeps by hand. The job modules above have already registered themselves by the
// time this line runs; a job removed from the code stops being published here.
void publishJobRegistry("product-service", registeredJobSpecs());

const corsOrigins = parseCorsOrigins(process.env.CORS_ORIGINS);

app.use(cors({
  origin: corsOrigins,
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true ,
}),
);
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ limit: '5mb', extended: true }));
applyExpress4Compat(app);
app.use(cookieParser());
// the gateway passes the real client address in x-forwarded-for, and the catalogue
// limiters key on it, so the header is only believed from a proxy we trust: a hop
// count would let a direct caller pick its own bucket. Same ladder as every other
// service.
app.set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY));
app.use(globalRateLimiter);

mountHealthRoutes(app, "product-service", { database: prisma, redis, details: () => ({ jobRecordHealth: publicJobRecordHealth() }) });
app.use(createLoggingMiddleware('product-service'));

app.use(checkInternalToken);

app.get('/', (req, res) => {
    res.send({ 'message': 'Product Service is running'});
});

if (process.env.NODE_ENV !== "production") {
  app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(swaggerDocument));
  app.get("/docs-json", (req, res) => {
    res.json(swaggerDocument);
  });
}
 
// Routes
app.use('/api', router);
app.use('/api/cart', cartRouter);
app.use('/api/wishlist', wishlistRouter);
app.use('/api/abandoned-cart', abandonedCartRouter); 


app.use(notFoundHandler);
app.use(createErrorLoggingMiddleware('product-service'));
app.use(errorMiddleware)

const port = process.env.PORT || 6002;
const server = app.listen(port, () => {
    console.log(`Product Service is running at http://localhost:${port}/api`);
    console.log(`Swagger UI is available at http://localhost:${port}/api-docs`);
    console.log(`Swagger JSON is available at http://localhost:${port}/docs-json`);
});

server.on('error', (err) => {
    console.error('Server error:', err);
});

installGracefulShutdown({ service: "product-service", server });