import * as dotenv from 'dotenv';

import { requireEnv } from "@packages/libs/validation/requireEnv";
dotenv.config();
requireEnv("DATABASE_URL", "ACCESS_TOKEN_SECRET", "INTERNAL_SERVICE_TOKEN");

import  cookieParser from 'cookie-parser';
import express from "express";
import { createWebSocketServer } from './websocket';
import { startConsumer } from './chat-message.consumer';
import checkInternalToken from '@packages/middleware/check-internal-token';
import { mountHealthRoutes } from "@packages/middleware/health";
import prisma from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import { createErrorLoggingMiddleware } from '@packages/middleware/logging.middleware';
import { errorMiddleware } from '@packages/error-handler/error-middleware';
import router from './routes/chat.routes';


const app = express();
app.use(express.json());
app.use(cookieParser());

mountHealthRoutes(app, "chatting-service", { database: prisma, redis });
app.use(checkInternalToken);

app.get("/", (req, res) => {
  res.send({ message: "Welcome to chatting-service!" });
});

// routes
app.use("/api",router)

app.use(createErrorLoggingMiddleware('chatting-service'));
app.use(errorMiddleware)

const port = process.env.PORT || 6006;

const server = app.listen(port, () => {
  console.log(`Chatting Service Listening at http://localhost:${port}/api`);
});

//websocket server
createWebSocketServer(server);

//start kafka consum
startConsumer().catch((error:any)=>{
  console.log(error);
})


server.on("error", console.error);
