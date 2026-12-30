require('dotenv').config({ path: require('path').resolve(__dirname, '../../../.env') });

import { requireEnv } from "@packages/libs/validation/requireEnv";
import { assertPrismaClientMatchesSchema } from "@packages/libs/prisma/client-schema-stamp";
import { parseCorsOrigins } from "@packages/utils/cors-origins";
requireEnv("DATABASE_URL", "ACCESS_TOKEN_SECRET", "INTERNAL_SERVICE_TOKEN");

import express from 'express';
import WebSocket from "ws";
import http from "http"
import prisma from "@packages/libs/prisma";
import { consumeKafkaMessages, logConsumerService } from './logger-consumer';
import { installGracefulShutdown } from "@packages/libs/lifecycle";
import { adminSocketIdentity, AdminSocketIdentity } from './admin-socket-auth';
import { adminSocketCloseCode } from './socket-revalidation';

// The boot refuses on a client older than prisma/schema.prisma rather than serving until the first
// write that names a new field and reporting it as an unknown argument (see client-schema-stamp.ts).
assertPrismaClientMatchesSchema();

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

// The same parser every other service uses: a hand split kept a space in
// "a, b", let " , ," through as an empty list, and an empty list turned the
// socket Origin check below into a no-op.
const allowedOrigins = parseCorsOrigins(process.env.CORS_ORIGINS);

// Who a socket belongs to, and when its token dies. The upgrade check alone
// would let a socket watch the log stream forever.
const socketState = new WeakMap<WebSocket, AdminSocketIdentity>();

const loadAdmin = (id: string) =>
  prisma.users.findUnique({
    where: { id },
    select: { role: true, isBlocked: true, isDeleted: true, tokenVersion: true },
  });

server.on("upgrade", async (request, socket, head) => {
  let identity: AdminSocketIdentity | null = null;
  try {
    identity = await adminSocketIdentity(
      { cookie: request.headers.cookie, origin: request.headers.origin },
      loadAdmin,
      allowedOrigins,
    );
  } catch (error) {
    console.error("Logger socket auth failed", error);
  }
  if (!identity) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }
  const accepted = identity;
  wsServer.handleUpgrade(request, socket, head, (ws) => {
    socketState.set(ws, accepted);
    wsServer.emit("connection", ws, request);
  });
})

// A connected socket is re-checked every minute: an expired token, a blocked or
// deleted admin, or a lost admin role closes it. A database error is not a
// reason to drop every admin watching logs, so it is skipped until the next pass.
const REVALIDATE_INTERVAL_MS = 60 * 1000;
setInterval(async () => {
  for (const ws of clients) {
    const state = socketState.get(ws);
    if (!state) continue;
    let user: {
      role?: string;
      isBlocked?: boolean;
      isDeleted?: boolean;
      tokenVersion?: number | null;
    } | null = null;
    try {
      user = await loadAdmin(state.userId);
    } catch (error) {
      console.error("Logger socket revalidation failed", error);
      continue;
    }
    const code = adminSocketCloseCode({ ...state, user }, Date.now());
    if (code !== null) {
      clients.delete(ws);
      ws.close(code, code === 4401 ? "token expired" : "session ended");
    }
  }
}, REVALIDATE_INTERVAL_MS).unref?.();

server.listen(process.env.PORT || 6008 , ()=>{
  console.log(`Logger ServiceListening at http://localhost:6008/api`)
})

// start kafka consumer. The one place it is started: logger-consumer.ts used to
// call this at module load as well, so every boot started it twice (row 401).
void consumeKafkaMessages()

// The admin log stream is a WebSocket, which a server close does not end.
installGracefulShutdown({
  service: "logger-service",
  server,
  closeSockets: () => {
    for (const ws of clients) {
      try {
        ws.close(1001, "server shutting down");
      } catch {
        // already closing
      }
    }
  },
  // The consumer holds queued log lines; stop() flushes them before it
  // disconnects, inside the same bounded shutdown.
  onDrained: () => logConsumerService.stop(),
});
