require('dotenv').config({ path: require('path').resolve(__dirname, '../../../.env') });

import { requireEnv } from "@packages/libs/validation/requireEnv";
requireEnv("DATABASE_URL", "ACCESS_TOKEN_SECRET", "INTERNAL_SERVICE_TOKEN");

import express from 'express';
import WebSocket from "ws";
import http from "http"
import prisma from "@packages/libs/prisma";
import { consumeKafkaMessages } from './logger-consumer';
import { isAdminSocketRequest } from './admin-socket-auth';
const app = express();


app.get('/api', (req, res) => {
  res.send({ message: 'Welcome to logger-service!' });
});
const wsServer = new WebSocket.Server({noServer:true})
export const clients = new Set<WebSocket>();

wsServer.on("connection", (ws)=>{
  console.log("New logger client connected")
  clients.add(ws);

  ws.on("close",()=>{
    console.log("Logger client disconnected");
    clients.delete(ws)
  })
})

const server = http.createServer(app);

const allowedOrigins = (process.env.CORS_ORIGINS || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

server.on("upgrade", async (request, socket, head) => {
  let allowed = false;
  try {
    allowed = await isAdminSocketRequest(
      { cookie: request.headers.cookie, origin: request.headers.origin },
      (id) =>
        prisma.users.findUnique({
          where: { id },
          select: { role: true, isBlocked: true, isDeleted: true },
        }),
      allowedOrigins,
    );
  } catch (error) {
    console.error("Logger socket auth failed", error);
  }
  if (!allowed) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }
  wsServer.handleUpgrade(request, socket, head, (ws) => {
    wsServer.emit("connection", ws, request);
  });
})

server.listen(process.env.PORT || 6008 , ()=>{
  console.log(`Logger ServiceListening at http://localhost:6008/api`)
})

// start kafka consumer
consumeKafkaMessages()
