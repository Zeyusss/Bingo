// Load environment variables
require('dotenv').config({ path: require('path').resolve(__dirname, '../../../.env') });

import { requireEnv } from "@packages/libs/validation/requireEnv";
import { assertPrismaClientMatchesSchema } from "@packages/libs/prisma/client-schema-stamp";
import { parseCorsOrigins } from "@packages/utils/cors-origins";
import { cookieSameSiteProblem } from "@packages/libs/auth/cookie-options";
import { assertAdminTotpKeyUsable } from "@packages/libs/auth/secret-box";
import { adminMfaKeyRefusal, checkSealingKeyAtBoot } from "./utils/admin-mfa-key";
import { assertEmailNormalisedIndex } from "./utils/email-normalised-index";
import { parseTrustProxy } from "@packages/utils/trust-proxy";
requireEnv(
  "DATABASE_URL",
  "ACCESS_TOKEN_SECRET",
  "REFRESH_TOKEN_SECRET",
  "INTERNAL_SERVICE_TOKEN",
  "STRIPE_SECRET_KEY",
  // Row 4348: the controllers in this service mount ImageKit, which builds its client at import and
  // throws in the constructor when the key, the secret or the endpoint is missing. A boot check that
  // passed without them was a check that died three variables later, at module load, with a stack
  // trace instead of a named list.
  "IMAGEKIT_PUBLIC_KEY",
  "IMAGEKIT_SECRET_KEY",
  "IMAGEKIT_URL_ENDPOINT",
);

import { installGracefulShutdown } from "@packages/libs/lifecycle";
import { plainBodyFields } from "@packages/middleware/plain-body-fields";
import { errorMiddleware } from '@packages/error-handler/error-middleware';
import { createLoggingMiddleware, createErrorLoggingMiddleware } from '@packages/middleware/logging.middleware';
import checkInternalToken from '@packages/middleware/check-internal-token';
import { notFoundHandler } from '@packages/middleware/not-found';
import { mountHealthRoutes } from "@packages/middleware/health";
import prisma from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import router from './routes/auth.routes';
import swaggerUi from 'swagger-ui-express';
import { applyExpress4Compat } from "@packages/middleware/express4-compat";
const swaggerDocument = require('./swagger-output.json');



// The boot refuses on a client older than prisma/schema.prisma rather than serving until the first
// write that names a new field and reporting it as an unknown argument (see client-schema-stamp.ts).
assertPrismaClientMatchesSchema();

const app = express();

const corsOrigins = parseCorsOrigins(process.env.CORS_ORIGINS);

// Row 297: this service sets the CSRF cookie, so a cookie configuration that
// cannot work is refused here rather than discovered on the first write. With
// COOKIE_SAME_SITE=none and no COOKIE_DOMAIN the cookie is host-only, a UI on
// another host cannot read it, and every write fails with a CSRF 403 while reads
// keep working - silently. Refusing at boot turns that into a failed deploy.
const cookieProblem = cookieSameSiteProblem();
if (cookieProblem) {
  console.error(`[auth-service] ${cookieProblem}`);
  process.exit(1);
}

// The admin second factor's seed is sealed with a key that comes from ADMIN_TOTP_KEY or,
// when that is not set, from ACCESS_TOKEN_SECRET through HKDF. A key that cannot be
// resolved is a service that cannot enrol or verify an admin, so it is refused here, at
// boot, naming the variable - not discovered on the first sign-in after a deploy.
try {
  const source = assertAdminTotpKeyUsable();
  console.log(`[auth-service] admin second factor sealed with a key from ${source}`);
} catch (error) {
  console.error(`[auth-service] ${(error as Error).message}`);
  process.exit(1);
}

app.use(cors({
  origin: corsOrigins,
  allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token'],
  credentials: true ,
}),
);
// The gateway puts the real client address in x-forwarded-for, and the login and
// OTP limiters key on that address, so the header is only believed from a proxy we
// trust. A hop count made the key client-chosen: a request arriving straight at
// this service could send one x-forwarded-for value per attempt and get a fresh
// bucket every time. parseTrustProxy is the same ladder every service uses.
app.set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY));
app.use(express.json({ limit: '10mb' }));
applyExpress4Compat(app);
app.use(cookieParser());


// The readiness hook is where a sealing-key mismatch becomes a rolled-back deploy rather
// than a silent one: /ready answers 503, the release's own smoke test fails, and the process
// keeps serving buyers and sellers while the admins are refused with the runbook's sentence.
mountHealthRoutes(app, "auth-service", { database: prisma, redis, readiness: adminMfaKeyRefusal });
app.use(createLoggingMiddleware('auth-service'));

app.use(checkInternalToken);
app.use(plainBodyFields);

app.get('/', (req, res) => {
    res.send({ 'message': 'Hello API'});
});

if (process.env.NODE_ENV !== "production") {
  app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(swaggerDocument));
  app.get("/docs-json", (req, res) => {
    res.json(swaggerDocument);
  });
}
 
// Routes
app.use('/api', router); 


app.use(notFoundHandler);
app.use(createErrorLoggingMiddleware('auth-service'));
app.use(errorMiddleware)

const port = process.env.PORT || 6001;

// Before the port opens: does the key this process resolved match the one the deployment
// enrolled its admin second factor with? A failure does not exit (this service serves buyers
// and sellers too); it holds a refusal that fails /ready and every admin sign-in.
const boot = async () => {
  try {
    await checkSealingKeyAtBoot();
  } catch (error) {
    console.error(`[auth-service] admin second factor: the boot check could not run: ${(error as Error)?.message ?? error}`);
  }
};

void boot();

// One account per address, before the port opens. Registration is a read-then-create in both
// halves and neither create has a P2002 arm, so the sparse unique index on emailNormalised is the
// only thing that refuses a second account for one address - and a database holding two answers
// "many" to every lookup, which locks that person out of both until someone fixes the rows.
//
// This is the one boot check in this service that reads the database rather than its own
// configuration, and it is here rather than in the order service's gather of index prerequisites
// because `prisma db push` REMOVES this index: a deploy that pushes and restarts only this service
// would otherwise boot a login service with no uniqueness guard and say nothing. utils/
// email-normalised-index.ts carries the argument and the message.
const start = async () => {
  const emailIndex = await assertEmailNormalisedIndex(prisma);
  console.log(`[auth-service] one account per address: ${emailIndex.join("; ")}`);
  const server = app.listen(port, () => {
      console.log(`Auth Service is running at http://localhost:${port}/api`);
      console.log(`Swagger UI is available at http://localhost:${port}/api-docs`);
      console.log(`Swagger JSON is available at http://localhost:${port}/docs-json`);
  });

  server.on('error', (err) => {
      console.error('Server error:', err);
  });

  installGracefulShutdown({ service: "auth-service", server });
};

start().catch((error) => {
  // The message names the index, the script and the reason it can be missing; printing it as it
  // is is the whole point of a refusal that a person meets at 2am.
  console.error(`[auth-service] ${(error as Error)?.message ?? error}`);
  process.exit(1);
});
