
require('dotenv').config({ path: require('path').resolve(__dirname, '../../../.env') });

import { requireEnv } from "@packages/libs/validation/requireEnv";
import { parseCorsOrigins } from "@packages/utils/cors-origins";
requireEnv("DATABASE_URL", "ACCESS_TOKEN_SECRET", "INTERNAL_SERVICE_TOKEN", "EMAIL_UNSUBSCRIBE_SECRET", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET");

import { errorMiddleware } from '@packages/error-handler/error-middleware';
import { createLoggingMiddleware, createErrorLoggingMiddleware } from '@packages/middleware/logging.middleware';
import checkInternalToken from '@packages/middleware/check-internal-token';
import { notFoundHandler } from '@packages/middleware/not-found';
import { mountHealthRoutes } from "@packages/middleware/health";
import prisma from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import  cookieParser  from 'cookie-parser';
import { installGracefulShutdown } from "@packages/libs/lifecycle";
import express from 'express';
import cors from "cors"
import bodyParser from "body-parser";
import router from './routes/order.routes';
import { createOrder } from './controllers/order';
import './jobs/order-lifecycle.job';
import './jobs/order-notifications.job';
import './jobs/case-sweep.job';
import { applyExpress4Compat } from "@packages/middleware/express4-compat";
import { assertCouponUsageIndex } from './utils/coupon-usage-index';

const app = express();

const corsOrigins = parseCorsOrigins(process.env.CORS_ORIGINS);

app.use(
  cors({
    origin : corsOrigins,
    allowedHeaders:["Authorization","Content-Type"],
    credentials:true,
  })
)
// Deliberately before checkInternalToken: this is the Stripe webhook, authenticated
// by createOrder with stripe-signature over the raw body, not a service token.
// The gateway injects its internal token when proxying here, but Stripe itself
// cannot supply it. Keep the raw parser before express.json for signature checks.
app.post("/api/create-order", bodyParser.raw({type:"application/json"}), (req,res,next)=>{
  (req as any).rawBody = req.body;
  next();
},
createOrder
)
// the gateway passes the real client address in x-forwarded-for
app.set('trust proxy', 1);
app.use(express.json());
applyExpress4Compat(app);
app.use(cookieParser())


mountHealthRoutes(app, "order-service", { database: prisma, redis });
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
  const indexName = await assertCouponUsageIndex(prisma);
  console.log(`coupon_user_usage unique index in place: ${indexName}`);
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
