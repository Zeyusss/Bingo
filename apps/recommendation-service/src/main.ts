require('dotenv').config({ path: require('path').resolve(__dirname, '../../../.env') });

import { requireEnv } from "@packages/libs/validation/requireEnv";
import { assertPrismaClientMatchesSchema } from "@packages/libs/prisma/client-schema-stamp";
requireEnv("DATABASE_URL", "ACCESS_TOKEN_SECRET", "INTERNAL_SERVICE_TOKEN");

import { installGracefulShutdown } from "@packages/libs/lifecycle";
import express from 'express';
import { errorMiddleware } from '@packages/error-handler/error-middleware';
import checkInternalToken from '@packages/middleware/check-internal-token';
import { notFoundHandler } from '@packages/middleware/not-found';
import { mountHealthRoutes } from "@packages/middleware/health";
import prisma from "@packages/libs/prisma";
import { createErrorLoggingMiddleware } from '@packages/middleware/logging.middleware';
import router from './routes/recommendation.routes';
import { applyExpress4Compat } from "@packages/middleware/express4-compat";
import { parseTrustProxy } from "@packages/utils/trust-proxy";



// The boot refuses on a client older than prisma/schema.prisma rather than serving until the first
// write that names a new field and reporting it as an unknown argument (see client-schema-stamp.ts).
assertPrismaClientMatchesSchema();

const app = express();
// Row 210: the catalogue limiter keys on the account, and falls back to the
// client address when a request arrives without one, so the address has to be
// the caller's and not the gateway's. The gateway forwards x-forwarded-for; the
// shared parser believes it only from a proxy network it trusts, and refuses
// TRUST_PROXY=true outright. Set before anything mounts, so no request is
// counted under the gateway's address.
app.set("trust proxy", parseTrustProxy(process.env.TRUST_PROXY));
app.use(express.json({limit:"1mb"}))
app.use(express.urlencoded({limit:"1mb",extended:true}))
applyExpress4Compat(app);

mountHealthRoutes(app, "recommendation-service", { database: prisma });
app.use(checkInternalToken);

app.get('/', (req, res) => {
  res.send({ message: 'Welcome to recommendation-service!' });
});

// routes
app.use("/api",router);

app.use(notFoundHandler);
app.use(createErrorLoggingMiddleware('recommendation-service'));
app.use(errorMiddleware)

const port = process.env.PORT || 6007;
const server = app.listen(port, () => {
  console.log(`Recommendation-service Listening at http://localhost:${port}/api`);
});
server.on('error', console.error);

installGracefulShutdown({ service: "recommendation-service", server });
