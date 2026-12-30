import * as dotenv from 'dotenv';
import { assertPrismaClientMatchesSchema } from "@packages/libs/prisma/client-schema-stamp";

import { requireEnv } from "@packages/libs/validation/requireEnv";
dotenv.config();
// REFRESH_TOKEN_SECRET is what the CSRF check verifies with - the token is an
// HMAC of the refresh session keyed from it - so a service without it would
// refuse every write it guards (row 484). Missing is a boot failure, not a
// runtime 403 nobody can explain.
requireEnv("DATABASE_URL", "ACCESS_TOKEN_SECRET", "REFRESH_TOKEN_SECRET", "INTERNAL_SERVICE_TOKEN");

import  cookieParser from 'cookie-parser';
import express from "express";
import { createWebSocketServer, closeChatSockets } from './websocket';
import { startConsumer } from './chat-message.consumer';
// The dead-letter sweep. Imported for its side effect, the way order-service registers its
// schedules: a schedule file nothing imports is a sweep that never runs.
import './jobs/chat-dead-letter-sweep.schedule';
import { installGracefulShutdown } from "@packages/libs/lifecycle";
import checkInternalToken from '@packages/middleware/check-internal-token';
import { notFoundHandler } from '@packages/middleware/not-found';
import { mountHealthRoutes } from "@packages/middleware/health";
import prisma from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import { createErrorLoggingMiddleware } from '@packages/middleware/logging.middleware';
import { errorMiddleware } from '@packages/error-handler/error-middleware';
import router from './routes/chat.routes';
import { applyExpress4Compat } from "@packages/middleware/express4-compat";



// The boot refuses on a client older than prisma/schema.prisma rather than serving until the first
// write that names a new field and reporting it as an unknown argument (see client-schema-stamp.ts).
assertPrismaClientMatchesSchema();

const app = express();
app.use(express.json());
applyExpress4Compat(app);
app.use(cookieParser());

mountHealthRoutes(app, "chatting-service", { database: prisma, redis });
app.use(checkInternalToken);

app.get("/", (req, res) => {
  res.send({ message: "Welcome to chatting-service!" });
});

// routes
app.use("/api",router)

app.use(notFoundHandler);
app.use(createErrorLoggingMiddleware('chatting-service'));
app.use(errorMiddleware)

const port = process.env.PORT || 6006;

const server = app.listen(port, () => {
  console.log(`Chatting Service Listening at http://localhost:${port}/api`);
});

//websocket server
createWebSocketServer(server);

//start kafka consum
// Without the consumer, chat messages published to Kafka are never written to
// the database while the service still looks healthy. If it cannot start, exit
// so the orchestrator restarts the service instead of silently dropping chats.
startConsumer().catch((error:any)=>{
  console.error("chatting-service: Kafka consumer failed to start, exiting.", error);
  process.exit(1);
})


server.on("error", console.error);

// The chat sockets are not ended by a server close, so they are closed by hand
// as soon as the listener stops accepting.
installGracefulShutdown({
  service: "chatting-service",
  server,
  closeSockets: closeChatSockets,
});
