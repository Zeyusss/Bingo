import redis from "@packages/libs/redis";
import { Server as HttpServer } from "http";
import { kafka, kafkaEnabled } from "@packages/libs/kafka";
import prisma from "@packages/libs/prisma";
import { verifyAccessTokenWithDb } from "@packages/middleware/verify-access-token";
import { sessionsWereRevoked } from "@packages/libs/auth/session-revocation";
import { isSessionAlive } from "./socket-session";
import { startHeartbeat } from "./heartbeat";
import { parseCorsOrigins } from "@packages/utils/cors-origins";
import { registerLiveSender } from "./live-events";
import { presenceRecipientKeys } from "./presence-recipients";
import {
  clearSeenMessages,
  getUnseenCount,
  incrementUnseenCount,
  unseenMessageKey,
} from "@packages/libs/redis/message.redis";
import { WebSocketServer, WebSocket } from "ws";

// Diagnostics for a frame that was answered without doing what it asked. Module
// scope on purpose: a client reconnecting in a loop would otherwise log once per
// socket per conversation, which turns the trace into the flood it exists to
// explain. One line per user, conversation and reason per process, capped so a
// long-lived process cannot grow this without bound.
const reportedFrameProblems = new Set<string>();
const REPORTED_FRAME_PROBLEMS_MAX = 1_000;

const reportOnce = (
  reason: string,
  userId: string,
  conversationId: string,
  line: string,
) => {
  const marker = `${reason}:${userId}:${conversationId}`;
  if (reportedFrameProblems.has(marker)) return;
  if (reportedFrameProblems.size >= REPORTED_FRAME_PROBLEMS_MAX) {
    // Evict the oldest, which is the one least likely to be asked about again.
    // Clearing the whole set would forget every other user's marker and log
    // their conversations a second time.
    const oldest = reportedFrameProblems.values().next().value;
    if (oldest !== undefined) reportedFrameProblems.delete(oldest);
  }
  reportedFrameProblems.add(marker);
  console.warn(line);
};

// How many message keys one MARK_AS_SEEN may name. The client sends one per
// message it rendered and a page is ten, so a real frame is tens of keys; the
// cap is fifty pages of history. Past it the first SEEN_KEYS_MAX are cleared and
// the rest ignored, because an authenticated client can otherwise make a shared
// Redis do work its own tiny set cannot justify.
const SEEN_KEYS_MAX = 500;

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
  // The id the client drew for its own optimistic bubble. Echoed back in the
  // echo and in a rejection so the client can settle exactly that bubble.
  clientMessageId?: string;
};

const connectProducer = async () => {
  if (!kafkaEnabled) {
    console.log("kafka is off, chat messages are stored without fan-out");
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

const MAX_MESSAGE_LENGTH = 2000;

// Prisma reports the unique index as P2002; the raw Mongo error is 11000. Same
// rule the Kafka consumer applies to a redelivery.
const isDuplicateMessage = (error: any) =>
  error?.code === "P2002" || error?.code === 11000;

type MessageRejection = { code: string; message: string };

// The shape check for an outgoing chat message. It runs once, at the edge,
// before any lookup, counter or write, and answers what to tell the sender.
const checkMessageShape = (data: any): MessageRejection | null => {
  if (!data || typeof data !== "object") {
    return { code: "invalid_message", message: "That message could not be read." };
  }
  if (typeof data.toUserId !== "string" || !data.toUserId) {
    return { code: "invalid_recipient", message: "That message has no recipient." };
  }
  if (typeof data.conversationId !== "string" || !data.conversationId) {
    return { code: "invalid_conversation", message: "That message has no conversation." };
  }
  // A body that is not text used to reach the client: {a:1}.length is
  // undefined, so the length cap did not catch it, the echo carried the
  // object, and the buyer's inbox crashed rendering it.
  if (typeof data.messageBody !== "string") {
    return { code: "message_not_text", message: "A message has to be text." };
  }
  if (!data.messageBody.trim()) {
    return { code: "empty_message", message: "A message cannot be empty." };
  }
  if (data.messageBody.length > MAX_MESSAGE_LENGTH) {
    return {
      code: "message_too_long",
      message: `A message can be at most ${MAX_MESSAGE_LENGTH} characters.`,
    };
  }
  return null;
};

export async function createWebSocketServer(server: HttpServer) {
  const wss = new WebSocketServer({ server });
  void connectProducer();
  // Browsers send Origin on cross-site WebSocket handshakes; with cookies
  // doing the auth, a page on another site could otherwise open the socket
  // as the victim. Same rule as the gateway: an Origin we do not know is
  // refused, no Origin (non-browser clients) passes.
  const allowedOrigins = new Set(parseCorsOrigins(process.env.CORS_ORIGINS));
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

      // Only the people this account has a conversation with hear about it. A
      // failed lookup sends nothing: presence is not worth telling the whole
      // platform about because the database was slow.
      const recipients = await presenceRecipientKeys({ id: rawUserId, isSeller }).catch((error) => {
        console.error("Failed to resolve presence recipients:", error);
        return [] as string[];
      });
      recipients.forEach((key) => sendToUser(key, statusMessage));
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

    // A connection that died without a close frame never fires "close", so
    // presence kept saying online. The heartbeat terminates it, and terminate()
    // runs the same "close" handler below that a clean close does.
    const stopHeartbeat = startHeartbeat(ws);

    // One shape for "your message was not sent", so the client has a single
    // branch: it drops the bubble that is still optimistic and shows the
    // reason. Every rejection below answers the sender with this frame.
    const rejectMessage = (
      code: string,
      message: string,
      extra: { conversationId?: string; clientMessageId?: string } = {},
    ) => {
      const payload: Record<string, unknown> = { code, message };
      if (extra.conversationId) payload.conversationId = extra.conversationId;
      if (extra.clientMessageId) payload.clientMessageId = extra.clientMessageId;
      try {
        ws.send(JSON.stringify({ type: "ERROR", payload }));
      } catch (error) {
        console.error("Failed to tell the sender the message was rejected:", error);
      }
    };

    ws.on("message", async (rawMessage) => {
      // A closed session must not get one more message through.
      if (!(await sessionStillValid())) {
        closeDeadSession("session expired or revoked");
        return;
      }

      let data: any;
      try {
        data = JSON.parse(rawMessage.toString());
      } catch {
        rejectMessage("invalid_message", "That message could not be read.");
        return;
      }

      // What a rejection says back: which thread it belonged to, and which
      // bubble the client should take off the screen.
      const rejected = {
        conversationId:
          typeof data?.conversationId === "string" ? data.conversationId : undefined,
        clientMessageId:
          typeof data?.clientMessageId === "string" && data.clientMessageId
            ? data.clientMessageId
            : undefined,
      };

      // A badge clear is not a send: it carries no message, draws no bubble and
      // has nothing to report to the sender. Its failure is logged, never
      // answered with the send-failure frame - a stored message shown as failed
      // would send the buyer round again and store it twice.
      if (data?.type === "MARK_AS_SEEN") {
        // It spends the same rate-limit slot a message does, as it did before
        // the shape check moved above the counter, and over the limit it is
        // dropped rather than answered: there is nothing on screen to correct.
        if (messageCount >= RATE_LIMIT) return;
        messageCount++;
        try {
          if (!data.conversationId) return;

          const conversation = await prisma.conversationGroup.findUnique({
            where: { id: data.conversationId },
          });
          if (!conversation) return;
          if (!conversation.participantIds.includes(rawUserId)) return;

          // The badge lives in Redis only, so clearing here is the whole
          // job: the next push reads the same store every tab reads from.
          //
          // Only the messages the client says it rendered. The set holds one
          // member per unseen message, and this used to delete the whole key,
          // so loading older history cleared the badge for the newest message
          // - which the buyer had not reached and may never have seen.
          const receiverType = isSeller ? "seller" : "user";
          const renderedKeys = Array.isArray(data.seenMessageKeys)
            ? data.seenMessageKeys.filter(
                (key: unknown): key is string => typeof key === "string",
              )
            : [];
          if (renderedKeys.length > SEEN_KEYS_MAX) {
            reportOnce(
              "truncated",
              registeredUserId,
              data.conversationId,
              `MARK_AS_SEEN from ${registeredUserId} for conversation ${data.conversationId} carried ${renderedKeys.length} keys; only the first ${SEEN_KEYS_MAX} were cleared.`,
            );
          }
          const seenMessageKeys = renderedKeys.slice(0, SEEN_KEYS_MAX);
          if (seenMessageKeys.length === 0) {
            // Nothing seen, nothing cleared, and no guess: leave the set alone
            // and leave a trace instead, once per user and conversation for the
            // whole process rather than once per socket.
            reportOnce(
              "keyless",
              registeredUserId,
              data.conversationId,
              `MARK_AS_SEEN without seenMessageKeys from ${registeredUserId} for conversation ${data.conversationId}; the badge is left as it was.`,
            );
            return;
          }
          await clearSeenMessages(receiverType, data.conversationId, seenMessageKeys);
        } catch (error) {
          console.error("Failed to clear the unseen badge:", error);
        }
        return;
      }

      try {
        // A chat message is checked once, here, before any lookup, any counter
        // and any write. The old order spent a rate-limit slot before the
        // length check and let a non-string body through to the client.
        const shape = checkMessageShape(data);
        if (shape) {
          rejectMessage(shape.code, shape.message, rejected);
          return;
        }

        // Only a message that passed the check spends a rate-limit slot.
        if (messageCount >= RATE_LIMIT) {
          rejectMessage(
            "rate_limited",
            "You are sending messages too fast. Wait a moment and try again.",
            rejected,
          );
          return;
        }
        messageCount++;

        // The check above guarantees the body is text and the ids are there.
        const { toUserId, messageBody, conversationId } = data as IncomingMessage;
        const senderType = decoded.role;

        const conversation = await prisma.conversationGroup.findUnique({
          where: { id: conversationId },
        });
        if (!conversation || !conversation.participantIds.includes(rawUserId)) {
          console.warn(
            `Unauthorized message attempt by ${rawUserId} on conversation ${conversationId}`,
          );
          rejectMessage(
            "not_a_participant",
            "You are not part of this conversation.",
            rejected,
          );
          return;
        }
        if (toUserId === rawUserId || !conversation.participantIds.includes(toUserId)) {
          console.warn(
            `Rejected message from ${rawUserId}: ${toUserId} is not the other participant of ${conversationId}`,
          );
          rejectMessage(
            "invalid_recipient",
            "That person is not in this conversation.",
            rejected,
          );
          return;
        }

        const createdAt = new Date().toISOString();

        // The row is the source of truth. Nothing is pushed to either side
        // until it exists: the frames used to go out first and the write came
        // later, so a failed insert left the sender's bubble standing and the
        // receiver holding a message that was never stored.
        let stored: { id?: string } | undefined;
        try {
          stored = await prisma.message.create({
            data: {
              conversationId,
              senderId: rawUserId,
              senderType,
              content: messageBody,
              createdAt: new Date(createdAt),
            },
          });
        } catch (storageError) {
          if (!isDuplicateMessage(storageError)) {
            console.error("Failed to store chat message:", storageError);
            rejectMessage(
              "storage_failed",
              "Your message could not be saved. Try again.",
              rejected,
            );
            return;
          }
          // The unique index [conversationId, senderId, content, createdAt]
          // answered, so the row is already there: the same sender sent the
          // same text in the same millisecond. That is a stored message, not a
          // failed one - the consumer reads it the same way - so the id is read
          // back and the message is delivered.
          try {
            stored =
              (await prisma.message.findFirst({
                where: {
                  conversationId,
                  senderId: rawUserId,
                  senderType,
                  content: messageBody,
                  createdAt: new Date(createdAt),
                },
                select: { id: true },
              })) ?? undefined;
          } catch {
            stored = undefined;
          }
        }

        // Stored. From here a failure is a missed live update, never a lost
        // message, so it is logged rather than reported as a failed send.
        try {
          const receiverType = senderType === "user" ? "seller" : "user";
          const receiverKey =
            senderType === "user" ? `seller_${toUserId}` : `user_${toUserId}`;
          const senderKey =
            senderType === "user" ? `user_${rawUserId}` : `seller_${rawUserId}`;

          // Count the message in Redis before anyone is told about it. The
          // consumer counts the same message again under the same member key,
          // which is a no-op, so the number the receiver sees is the number the
          // conversation list will show.
          await incrementUnseenCount(
            receiverType,
            conversationId,
            unseenMessageKey(senderType, rawUserId, createdAt),
          );
          const unseenCount = await getUnseenCount(receiverType, conversationId);

          const messagePayload = {
            id: stored?.id,
            conversationId,
            senderId: rawUserId,
            senderType,
            content: messageBody,
            createdAt,
          };
          const messageEvent = JSON.stringify({
            type: "NEW_MESSAGE",
            payload: messagePayload,
          });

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
            // The echo carries the id of the stored row and the id of the
            // bubble this tab drew, so the client settles exactly that bubble
            // and keeps the id it needs to take the message back.
            sendToUser(
              senderKey,
              JSON.stringify({
                type: "NEW_MESSAGE",
                payload: rejected.clientMessageId
                  ? { ...messagePayload, clientMessageId: rejected.clientMessageId }
                  : messagePayload,
              }),
            );
            console.log(`Echoed message to sender ${senderKey}`);
          }

          // Fan-out only, now that the row exists: other services still see
          // the message, and a broker that is down or slow can no longer cost
          // the sender their message. The consumer's insert hits the unique
          // index and is skipped, then it counts the badge, which is the member
          // the socket just added.
          if (kafkaEnabled) {
            try {
              await producer.send({
                topic: "chat.new_message",
                messages: [
                  {
                    key: conversationId,
                    value: JSON.stringify({
                      conversationId,
                      senderId: rawUserId,
                      senderType,
                      content: messageBody,
                      createdAt,
                    }),
                  },
                ],
              });
              console.log(`message queued to kafka: ${conversationId}`);
            } catch (sendError) {
              console.error(
                "Kafka publish failed after the message was stored:",
                sendError,
              );
            }
          }
        } catch (error) {
          console.error("Message stored, but the live update failed:", error);
        }
      } catch (error) {
        console.error("Error processing WebSocket message :", error);
        rejectMessage(
          "server_error",
          "Your message could not be sent. Try again.",
          rejected,
        );
      }
    });

    ws.on("close", async () => {
      stopHeartbeat();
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

      // Same recipient rule as the connect handler: the conversations this
      // account is in, not every socket on the server.
      const recipients = await presenceRecipientKeys({ id: rawUserId, isSeller }).catch((error) => {
        console.error("Failed to resolve presence recipients:", error);
        return [] as string[];
      });
      recipients.forEach((key) => sendToUser(key, statusMessage));
    });
    ws.on("error", (err) => {
      console.error("WebSocket error :", err);
    });
  });
  console.log("WebSocket server ready");
}

/**
 * Closes every chat socket on shutdown. A server close does not end an open
 * WebSocket, so without this the drain waits out its whole budget on sockets
 * that will never close by themselves. The close frame goes first (the client
 * gets a normal 1001 and can reconnect to another replica), and whatever is
 * still open a moment later is terminated so the process can exit on time.
 */
export const closeChatSockets = () => {
  const open: WebSocket[] = [];
  connectedUsers.forEach((sockets) => {
    sockets.forEach((socket) => {
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        open.push(socket);
        try {
          socket.close(1001, "server shutting down");
        } catch {
          // already closing
        }
      }
    });
  });
  if (open.length > 0) {
    const timer = setTimeout(() => {
      for (const socket of open) {
        try {
          socket.terminate();
        } catch {
          // already gone
        }
      }
    }, 1000);
    timer.unref?.();
  }
};
