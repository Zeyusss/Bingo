require('dotenv').config({ path: require('path').resolve(__dirname, '../../../.env') });

import { requireEnv } from "@packages/libs/validation/requireEnv";
requireEnv("DATABASE_URL", "ACCESS_TOKEN_SECRET", "INTERNAL_SERVICE_TOKEN");

import  cookieParser  from 'cookie-parser';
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


const app = express();
app.use(express.json({limit:"1mb"}))
app.use(express.urlencoded({limit:"1mb",extended:true}))
applyExpress4Compat(app);
app.use(cookieParser())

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
