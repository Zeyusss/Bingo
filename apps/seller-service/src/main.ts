require('dotenv').config({ path: require('path').resolve(__dirname, '../../../.env') });

import { requireEnv } from "@packages/libs/validation/requireEnv";
import { parseCorsOrigins } from "@packages/utils/cors-origins";
// Row 299: REFRESH_TOKEN_SECRET is what the CSRF check verifies with, so a
// service without it would refuse every write it guards. Missing is a boot
// failure that names the variable, not a runtime 403 nobody can explain.
requireEnv(
  "DATABASE_URL",
  "ACCESS_TOKEN_SECRET",
  "REFRESH_TOKEN_SECRET",
  "INTERNAL_SERVICE_TOKEN",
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
import router from "./routes/seller.routes";
import "./jobs/shop-deletion.job";
import { applyExpress4Compat } from "@packages/middleware/express4-compat";

const app = express();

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
