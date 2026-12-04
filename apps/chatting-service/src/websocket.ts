import redis from "@packages/libs/redis";
import { Server as HttpServer } from "http";
import { kafka, kafkaEnabled } from "@packages/libs/kafka";
import prisma from "@packages/libs/prisma";
import { verifyAccessTokenWithDb } from "@packages/middleware/verify-access-token";
import { sessionsWereRevoked } from "@packages/libs/auth/session-revocation";
import { isSessionAlive } from "./socket-session";
import { registerLiveSender } from "./live-events";
import {
  clearUnseenCount,
  getUnseenCount,
  incrementUnseenCount,
  unseenMessageKey,
} from "@packages/libs/redis/message.redis";
import { WebSocketServer, WebSocket } from "ws";

const producer = kafka.producer();
// A person can be connected from several tabs or devices at once.
const connectedUsers: Map<string, Set<WebSocket>> = new Map();

const sendToUser = (key: string, payload: string) => {
  connectedUsers.get(key)?.forEach((socket) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(payload);
  });
};

registerLiveSender(sendToUser);

const hasOpenSocket = (key: string) =>
  Array.from(connectedUsers.get(key) ?? []).some(
    (socket) => socket.readyState === WebSocket.OPEN,
  );

type IncomingMessage = {
  type?: string;
  fromUserId: string;
  toUserId: string;
  messageBody: string;
  conversationId: string;
  senderType: string;
};

const connectProducer = async () => {
  if (!kafkaEnabled) {
    console.log("kafka is off, chat messages are saved directly");
    return;
  }
  for (;;) {
    try {
      await producer.connect();
      console.log("kafka producer connected");
      return;
    } catch (error) {
      console.error("kafka producer connect failed, retrying in 5s:", error);
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
};

export async function createWebSocketServer(server: HttpServer) {
  const wss = new WebSocketServer({ server });
  void connectProducer();
  // Browsers send Origin on cross-site WebSocket handshakes; with cookies
  // doing the auth, a page on another site could otherwise open the socket
  // as the victim. Same rule as the gateway: an Origin we do not know is
  // refused, no Origin (non-browser clients) passes.
  const allowedOrigins = new Set(
    (process.env.CORS_ORIGINS || "http://localhost:3000")
      .split(",")
      .map((o) => o.trim()),
  );
  wss.on("connection", async (ws: WebSocket, request) => {
    console.log("New Websocket connection");

    const origin = request.headers.origin;
    if (origin && !allowedOrigins.has(origin)) {
      ws.close(4003, "Forbidden origin");
      return;
    }

    let decoded;
    try {
      decoded = await verifyAccessTokenWithDb(
        request.headers.cookie,
        request.headers.authorization as string,
      );
    } catch {
      ws.close(4001, "Unauthorized");
      return;
    }

    // The socket is authenticated once, at connect. Nothing below re-reads the
    // session, so a blocked or deleted account, a logged-out browser or a
    // changed password kept chatting (and broadcasting "online") until the tab
    // closed. Keep the credentials and re-check them.
    const handshakeCookie = request.headers.cookie;
    const handshakeAuth = request.headers.authorization as string;
    let tokenExpiresAt = decoded.exp ? decoded.exp * 1000 : null;

    const sessionStillValid = async (): Promise<boolean> => {
      const alive = await isSessionAlive({
        now: Date.now(),
        tokenExpiresAt,
        expected: { id: decoded.id, role: decoded.role },
        verify: async () => {
          const fresh = await verifyAccessTokenWithDb(handshakeCookie, handshakeAuth);
          tokenExpiresAt = fresh.exp ? fresh.exp * 1000 : tokenExpiresAt;
          return fresh;
        },
        wasRevoked: sessionsWereRevoked,
      });
      return alive;
    };

    const closeDeadSession = (reason: string) => {
      console.log(`Closing websocket for ${decoded.role} ${decoded.id}: ${reason}`);
      try {
        ws.close(4001, "Session no longer valid");
      } catch {
        // already closing
      }
    };

    const rawUserId = decoded.id;
    const registeredUserId =
      decoded.role === "seller" ? `seller_${decoded.id}` : `user_${decoded.id}`;

    const sockets = connectedUsers.get(registeredUserId) ?? new Set<WebSocket>();
    sockets.add(ws);
    connectedUsers.set(registeredUserId, sockets);
    console.log(`registered websocket for userId:${registeredUserId}`);

    let messageCount = 0;
    const RATE_LIMIT = 30;
    const RATE_WINDOW_MS = 60 * 1000;
    const rateInterval = setInterval(() => {
      messageCount = 0;
    }, RATE_WINDOW_MS);

    const isSeller = decoded.role === "seller";
    const redisKey = isSeller
      ? `online:seller:${rawUserId}`
      : `online:user:${rawUserId}`;
    void (async () => {
      try {
        await redis.set(redisKey, "1");
        await redis.expire(redisKey, 300);
      } catch (error) {
        // Presence is best effort: without Redis everyone shows offline.
        console.error("Failed to mark socket online:", error);
      }

      const statusMessage = JSON.stringify({
        type: isSeller ? "SELLER_ONLINE_STATUS" : "USER_ONLINE_STATUS",
        payload: {
          userId: rawUserId,
          isOnline: true,
        },
      });

      connectedUsers.forEach((userSockets, userId) => {
        if (userId === registeredUserId) return;
        userSockets.forEach((socket) => {
          if (socket.readyState === WebSocket.OPEN) socket.send(statusMessage);
        });
      });
    })();

    const ttlInterval = setInterval(async () => {
      try {
        await redis.expire(redisKey, 300);
      } catch {
        // ignore — socket close will clean up
      }
    }, 60000);

    // Same cadence: a socket outlives its token, its account or its session by
    // at most a minute.
    const sessionInterval = setInterval(async () => {
      if (!(await sessionStillValid())) closeDeadSession("session expired or revoked");
    }, 60000);

    ws.on("message", async (rawMessage) => {
      // A closed session must not get one more message through.
      if (!(await sessionStillValid())) {
        closeDeadSession("session expired or revoked");
        return;
      }

      messageCount++;
      if (messageCount > RATE_LIMIT) {
        ws.send(
          JSON.stringify({
            type: "ERROR",
            message: "Rate limit exceeded. Slow down.",
          }),
        );
        return;
      }
      try {
        const messageStr = rawMessage.toString();
        const data: IncomingMessage = JSON.parse(messageStr);

        if (data.type === "MARK_AS_SEEN") {
          if (!data.conversationId) return;

          const conversation = await prisma.conversationGroup.findUnique({
            where: { id: data.conversationId },
          });
          if (!conversation) return;
          if (!conversation.participantIds.includes(rawUserId)) return;

          // The badge lives in Redis only, so clearing it here is the whole
          // job: the next push reads the same store every tab reads from.
          const receiverType = isSeller ? "seller" : "user";
          await clearUnseenCount(receiverType, data.conversationId);

          return;
        }

        const { toUserId, messageBody, conversationId } = data;
        const senderType = decoded.role;
        if (!data || !toUserId || !messageBody || !conversationId) {
          console.warn("Invalid message format :", data);
          return;
        }

        const conversation = await prisma.conversationGroup.findUnique({
          where: { id: conversationId },
        });
        if (!conversation || !conversation.participantIds.includes(rawUserId)) {
          console.warn(
            `Unauthorized message attempt by ${rawUserId} on conversation ${conversationId}`,
          );
          return;
        }
        if (toUserId === rawUserId || !conversation.participantIds.includes(toUserId)) {
          console.warn(
            `Rejected message from ${rawUserId}: ${toUserId} is not the other participant of ${conversationId}`,
          );
          return;
        }

        if (!messageBody || messageBody.length > 2000) {
          console.warn(
            `Message rejected: body missing or exceeds 2000 chars from ${rawUserId}`,
          );
          return;
        }

        const now = new Date().toISOString();
        const messagePayload = {
          conversationId,
          senderId: rawUserId,
          senderType,
          content: messageBody,
          createdAt: now,
        };

        const messageEvent = JSON.stringify({
          type: "NEW_MESSAGE",
          payload: messagePayload,
        });

        const receiverKey =
          senderType === "user" ? `seller_${toUserId}` : `user_${toUserId}`;
        const senderKey =
          senderType === "user" ? `user_${rawUserId}` : `seller_${rawUserId}`;

        // Count the message in Redis before anyone is told about it. The
        // consumer counts the same message again under the same member key,
        // which is a no-op, so the number the receiver sees is the number the
        // conversation list will show.
        const receiverType = senderType === "user" ? "seller" : "user";
        await incrementUnseenCount(
          receiverType,
          conversationId,
          unseenMessageKey(senderType, rawUserId, messagePayload.createdAt),
        );
        const unseenCount = await getUnseenCount(receiverType, conversationId);

        if (hasOpenSocket(receiverKey)) {
          sendToUser(receiverKey, messageEvent);
          sendToUser(
            receiverKey,
            JSON.stringify({
              type: "UNSEEN_COUNT_UPDATE",
              payload: {
                conversationId,
                count: unseenCount,
              },
            }),
          );

          console.log(`Delivered message + unseen count to ${receiverKey}`);
        } else {
          console.log(`User ${receiverKey} is offline. Message queued.`);
        }

        if (hasOpenSocket(senderKey)) {
          sendToUser(senderKey, messageEvent);
          console.log(`Echoed message to sender ${senderKey}`);
        }

        // With no broker - or a broker that dies mid-session - the message is
        // saved directly. Otherwise it would live only in the sockets and be
        // gone for anyone who was offline.
        const persistDirectly = async () => {
          try {
            await prisma.message.create({
              data: {
                conversationId: messagePayload.conversationId,
                senderId: messagePayload.senderId,
                senderType: messagePayload.senderType,
                content: messagePayload.content,
                createdAt: new Date(messagePayload.createdAt),
              },
            });
            const receiverType = senderType === "user" ? "seller" : "user";
            await incrementUnseenCount(
              receiverType,
              conversationId,
              unseenMessageKey(senderType, rawUserId, messagePayload.createdAt),
            );
          } catch (persistError) {
            console.error("Failed to save chat message without kafka:", persistError);
          }
        };

        if (!kafkaEnabled) {
          await persistDirectly();
          return;
        }
        try {
          await producer.send({
            topic: "chat.new_message",
            messages: [
              {
                key: conversationId,
                value: JSON.stringify(messagePayload),
              },
            ],
          });
          console.log(`message queued to kafka: ${conversationId}`);
        } catch (sendError) {
          console.error("Kafka publish failed; saving the chat message directly:", sendError);
          await persistDirectly();
        }
      } catch (error) {
        console.error("Error processing WebSocket message :", error);
      }
    });

    ws.on("close", async () => {
      clearInterval(ttlInterval);
      clearInterval(rateInterval);
      clearInterval(sessionInterval);
      const userSockets = connectedUsers.get(registeredUserId);
      userSockets?.delete(ws);
      if (userSockets && userSockets.size > 0) {
        // still connected from another tab or device
        return;
      }
      connectedUsers.delete(registeredUserId);
      console.log(`Disconnected user ${registeredUserId}`);
      try {
        await redis.del(redisKey);
      } catch (error) {
        // The key expires on its own; the last-seen update below still matters.
        console.error("Failed to clear online status:", error);
      }

      if (decoded.role === "seller") {
        await prisma.participant.updateMany({
          where: { sellerId: rawUserId },
          data: { lastSeenAt: new Date() },
        });
      } else {
        await prisma.participant.updateMany({
          where: { userId: rawUserId },
          data: { lastSeenAt: new Date() },
        });
      }

      // Broadcast offline status to all connected users
      const statusMessage = JSON.stringify({
        type: isSeller ? "SELLER_ONLINE_STATUS" : "USER_ONLINE_STATUS",
        payload: {
          userId: rawUserId,
          isOnline: false,
        },
      });

      connectedUsers.forEach((otherSockets) => {
        otherSockets.forEach((socket) => {
          if (socket.readyState === WebSocket.OPEN) socket.send(statusMessage);
        });
      });
    });
    ws.on("error", (err) => {
      console.error("WebSocket error :", err);
    });
  });
  console.log("WebSocket server ready");
}
