
require('dotenv').config({ path: require('path').resolve(__dirname, '../../../.env') });

import { requireEnv } from "@packages/libs/validation/requireEnv";
import { assertPrismaClientMatchesSchema } from "@packages/libs/prisma/client-schema-stamp";
import { parseCorsOrigins } from "@packages/utils/cors-origins";
// REFRESH_TOKEN_SECRET is what the CSRF check verifies with - the token is an
// HMAC of the refresh session keyed from it - so a service without it would
// refuse every write it guards (row 484). Missing is a boot failure, not a
// runtime 403 nobody can explain.
// The ImageKit three are here because the client is constructed at import, in
// `packages/libs/imagekit`, and the dependency throws in its constructor when any of the three is
// missing. A configuration that satisfied the seven below therefore got past this line and died at
// module load with a stack trace instead of a named list (row 4339). The names are the ones the
// module reads - `IMAGEKIT_SECRET_KEY` is what `privateKey` is fed from - and the list is what the
// import graph needs at import time, not the whole set a running service uses.
requireEnv("DATABASE_URL", "ACCESS_TOKEN_SECRET", "REFRESH_TOKEN_SECRET", "INTERNAL_SERVICE_TOKEN", "EMAIL_UNSUBSCRIBE_SECRET", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "IMAGEKIT_PUBLIC_KEY", "IMAGEKIT_SECRET_KEY", "IMAGEKIT_URL_ENDPOINT");

import { assertPublicApiUrlConfigured } from "@packages/utils/unsubscribe-token";

import { errorMiddleware } from '@packages/error-handler/error-middleware';
import { createLoggingMiddleware, createErrorLoggingMiddleware } from '@packages/middleware/logging.middleware';
import checkInternalToken from '@packages/middleware/check-internal-token';
import { notFoundHandler } from '@packages/middleware/not-found';
import { mountHealthRoutes } from "@packages/middleware/health";
import prisma from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import  cookieParser  from 'cookie-parser';
import { installGracefulShutdown, registeredJobSpecs } from "@packages/libs/lifecycle";
import { publishJobRegistry, publicJobRecordHealth } from "@packages/libs/job-runs";
import express from 'express';
import cors from "cors"
import bodyParser from "body-parser";
import router from './routes/order.routes';
import { createOrder } from './controllers/order';
import './jobs/order-lifecycle.job';
import './jobs/order-notifications.job';
import './jobs/case-sweep.job';
import './jobs/case-release-sweep.schedule';
import './jobs/case-photo-sweep.schedule';
import './jobs/seller-ledger-repair.schedule';
import './jobs/order-events-replay.schedule';
import { applyExpress4Compat } from "@packages/middleware/express4-compat";
import { assertCouponUsageIndex } from './utils/coupon-usage-index';
import { ensureCouponRedemptionIndex } from './utils/coupon-redemption-index';
import { assertLedgerEntryIndex, assertLedgerRefusalIndex, assertWithdrawalIndexes } from "./utils/withdrawal-index";
import { assertChargebackDisputeIndex } from "./utils/chargeback-dispute-index";
import { assertShopRefundIndex } from "./utils/shop-refund-index";
import { assertWithdrawalReferenceIndex } from "./utils/withdrawal-reference-index";
import { readOrderNumberIndex, seedOrderNumberCounter } from "./utils/order-number-index";
import { requireIndexesAtBoot } from "./utils/boot-index-report";
import { assertSchemaUniqueIndexes } from "./utils/boot-schema-indexes";
import { assertOpenCaseIndex } from "./utils/open-case-index";
import { createOrderLimiter } from './utils/create-order-limiter';
import { parseTrustProxy } from '@packages/utils/trust-proxy';

// Row 1691: the lifecycle job sends reminder mail carrying the same unsubscribe
// link, so this service has the same boot requirement as product-service: no
// public API URL in production means no link that can work, and that stops boot
// rather than reaching a buyer as http://localhost:8080.
assertPublicApiUrlConfigured();


// The boot refuses on a client older than prisma/schema.prisma rather than serving until the first
// write that names a new field and reporting it as an unknown argument (see client-schema-stamp.ts).
assertPrismaClientMatchesSchema();

const app = express();

// Row 392: publish the jobs this process actually registered, so the admin cron
// dashboard lists them from the registry the code uses instead of a list someone
// keeps by hand. The job modules above have already registered themselves by the
// time this line runs; a job removed from the code stops being published here.
void publishJobRegistry("order-service", registeredJobSpecs());

const corsOrigins = parseCorsOrigins(process.env.CORS_ORIGINS);

app.use(
  cors({
    origin : corsOrigins,
    allowedHeaders:["Authorization","Content-Type"],
    credentials:true,
  })
)
// The gateway passes the real client address in x-forwarded-for, and this route
// limits per address, so the header is only believed from a proxy we trust. A hop
// count would make the key client-chosen: a request arriving straight at this
// service could send one x-forwarded-for value per attempt and get a fresh
// bucket every time, which is the case the limiter exists to bound. A range list
// trusts the gateway's network and ignores the header from anyone else, so a
// direct peer is keyed by its socket address.
app.set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY));
// The webhook is the only path that creates a paid order, so the limiter counts
// the unsigned path only and never refuses a signed delivery; the comment in
// utils/create-order-limiter.ts says why at length.
// Deliberately before checkInternalToken: this is the Stripe webhook, authenticated
// by createOrder with stripe-signature over the raw body, not a service token.
// The gateway injects its internal token when proxying here, but Stripe itself
// cannot supply it. Keep the raw parser before express.json for signature checks.
app.post("/api/create-order", createOrderLimiter(), bodyParser.raw({type:"application/json"}), (req,res,next)=>{
  (req as any).rawBody = req.body;
  next();
},
createOrder
)
app.use(express.json());
applyExpress4Compat(app);
app.use(cookieParser())


mountHealthRoutes(app, "order-service", { database: prisma, redis, details: () => ({ jobRecordHealth: publicJobRecordHealth() }) });
app.use(createLoggingMiddleware('order-service'));

app.use(checkInternalToken);

app.get('/', (req, res) => {
  res.send({ message: 'Welcome to order-service!' });
});

// routes
app.use("/api",router);



app.use(notFoundHandler);
app.use(createErrorLoggingMiddleware('order-service'));
app.use(errorMiddleware)

const port = process.env.PORT || 6004;

// The per-user coupon limit is enforced by one unique index, and a deploy that
// generates the Prisma client without pushing the schema would serve with the
// index missing and the limit open. Checking it here turns that into a service
// that refuses to start instead of one that quietly discounts a one-per-buyer
// code twice.
const start = async () => {
  // Row 698: one use of one coupon is one row, and the partial unique index on dedupeKey is
  // what says so. Prisma cannot declare a partial index, so `prisma db push` never creates this
  // one, and the repo's other partial indexes are left to a DEPLOY.md command - the step that
  // does not happen. This builds it here instead, before the service serves: collapse the
  // duplicate keys that block the build (archiving every row it removes), create the index,
  // read it back, and refuse to start unless it is really there. A database that already has
  // it does no work at all. utils/coupon-redemption-index.ts carries the argument.
  const redemptionKey = await ensureCouponRedemptionIndex(prisma, {
    info: (line) => console.log(line),
    warning: (line) => console.warn(line),
  });
  console.log(
    redemptionKey.state === "present"
      ? `coupon_redemptions unique key in place: ${redemptionKey.name}`
      : `coupon_redemptions unique key built at boot: ${redemptionKey.name} (${redemptionKey.groups} duplicate key(s) collapsed, ${redemptionKey.removed} row(s) archived and removed)`,
  );
  // Everything below is a database prerequisite this service refuses to serve without, checked as
  // one set rather than one after another with the first failure thrown. They are independent -
  // each reads one collection's indexes and answers about its own key - so collecting them costs
  // nothing but the list. A fresh database then costs one refusal that names every missing index
  // instead of one failed boot per index, and no boot can succeed before a later check runs and
  // leave the service serving without that guard. utils/boot-index-report.ts carries the argument.
  await requireIndexesAtBoot(
    [
      // The derived floor, first: every unique index the schema declares, read from Prisma's own
      // metadata rather than from this list. The nine below are the guards a person remembered,
      // and they stay because each names the query it protects and the script that creates it; this
      // one is what catches the tenth, which nobody remembers until it is missing.
      //
      // First is about which sentence leads, not about survival: the gather runs every probe and
      // collects each refusal, so a failure here is printed and so are the nine's. Putting the floor
      // first means a stale probe among the nine - an index the push renamed, or one this database
      // holds under another shape - cannot be the only thing a reader sees before the general answer
      // that would have covered it.
      {
        what: "the schema's declared unique indexes",
        check: async () =>
          `schema unique indexes in place: ${await assertSchemaUniqueIndexes(prisma)}`,
      },
      {
        what: "coupon_user_usage unique index",
        check: async () =>
          `coupon_user_usage unique index in place: ${await assertCouponUsageIndex(prisma)}`,
      },
      // The withdrawal cap rests on two unique indexes the deploy creates, not the
      // image. A database without them serves withdrawals that can be requested twice
      // and never committed, or answered with another shop's row, so the service
      // refuses to start rather than open the flag over them.
      {
        what: "withdrawal_requests unique indexes",
        check: async () => {
          const withdrawalIndexes = await assertWithdrawalIndexes(prisma);
          return `withdrawal indexes in place: ${withdrawalIndexes.holds}, ${withdrawalIndexes.requests}`;
        },
      },
      // The ledger's idempotency guard is the same kind of index and the same kind of gap: a
      // database that was never pushed since `idempotencyKey` became unique serves healthy, and
      // the retry that follows a lost status update inserts a second debit instead of being
      // refused. Narrow, invisible, and a shop paid twice.
      {
        what: "ledger_entries unique index",
        check: async () =>
          `ledger_entries unique index in place: ${await assertLedgerEntryIndex(prisma)}`,
      },
      // The refusal record is the third guard of the same kind. A movement the ledger owes and
      // cannot write is recorded once per movement and reason, and that unique index is what makes
      // it once: without it every sync pass appends the same refusal again, so the collection stops
      // answering "what is stuck" and starts answering "how often it was noticed".
      {
        what: "ledger_refusals unique index",
        check: async () =>
          `ledger_refusals unique index in place: ${await assertLedgerRefusalIndex(prisma)}`,
      },
      // The dispute record is the fourth index of this kind: one row per order and dispute,
      // and the upsert that writes it is a read and a create without the unique key. A
      // redelivered dispute event then inserts a second row for one dispute, and both of the
      // ledger's chargeback arms are planned from a record that names the same dispute twice.
      {
        what: "chargeback_disputes unique index",
        check: async () =>
          `chargeback_disputes unique index in place: ${await assertChargebackDisputeIndex(prisma)}`,
      },
      // The one index here that guards a read rather than a write: the wallet's reserved-refund
      // figure asks orders for one shop in a refund state, and without this pair it walks the
      // shop's orders and filters each row. The number stays right and the page gets slower every
      // month the shop sells, which is the kind of gap a deploy never hears about.
      {
        what: "orders (shopId, refundStatus) index",
        check: async () =>
          `orders (shopId, refundStatus) index in place: ${await assertShopRefundIndex(prisma)}`,
      },
      // The rail's reference is a key, and it is the one index here that `prisma db push` cannot
      // create: Prisma cannot declare a partial index, so a script creates it (DEPLOY.md). A
      // database that never ran that script serves with the guard absent, and the guard is what
      // stops one transfer being recorded on two requests of a shop - both rows paid, two debits,
      // one payment, and nothing that tells them apart.
      {
        what: "withdrawal_requests (shopId, payoutReference) partial unique index",
        check: async () =>
          `withdrawal_requests (shopId, payoutReference) partial unique index in place: ${await assertWithdrawalReferenceIndex(prisma)}`,
      },
      // One order, one open case. The create is a read-then-create and this index is what refuses
      // the second open; without it five findFirst reads of "this order's open case" can each land
      // on a different case. The message names both scripts, because the index cannot build over an
      // order that already holds two and the check is what finds those orders.
      {
        what: "order_cases (orderId) partial unique index over the open statuses",
        check: async () =>
          `order_cases (orderId) partial unique index in place: ${await assertOpenCaseIndex(prisma)}`,
      },
      // The order number is the label a buyer reads out and a support agent searches by, so
      // two orders carrying one number is two people naming different orders with one word.
      // The allocator cannot produce a duplicate by construction; the partial unique index is
      // what makes that a property of the database, and Prisma cannot declare it, so a deploy
      // that never ran the script serves without the guard. Same refusal as the two above:
      // the service does not start over a database that can mint a duplicate.
      //
      // This is the one probe that also writes: the counter has to exist before the first
      // checkout, because the allocation runs inside the checkout transaction. So its read is
      // the check and its seed is the `apply`, which the gather runs only once every index is in
      // place - a boot that is going to refuse must not have seeded anything.
      {
        what: "orders (orderNumber) partial unique index",
        check: async () =>
          `orders (orderNumber) partial unique index in place: ${await readOrderNumberIndex(prisma)}`,
        apply: async () =>
          (await seedOrderNumberCounter(prisma)) ? "order_number_counter seeded" : "",
      },
    ],
    (line) => console.log(line),
  );
  const server = app.listen(port, () => {
    console.log(`Order ServiceListening at http://localhost:${port}/api`);
  });
  server.on('error', console.error);
  installGracefulShutdown({ service: "order-service", server });
};

start().catch((error) => {
  console.error('Order service refusing to start:', error);
  process.exit(1);
});
