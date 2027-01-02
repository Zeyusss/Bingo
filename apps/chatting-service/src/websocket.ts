import { Server as HttpServer } from "http";
import { kafka, kafkaEnabled } from "@packages/libs/kafka";
import prisma from "@packages/libs/prisma";
import { verifyAccessTokenWithDb } from "@packages/middleware/verify-access-token";
import { sessionsWereRevoked } from "@packages/libs/auth/session-revocation";
import { isSessionAlive } from "./socket-session";
import { stampCaseForSellerMessage } from "./seller-message-case";
import { randomUUID } from "crypto";
import { screenMessage } from "@packages/chat-guard";
import { writeModerationBlock } from "./moderation-blocks";
import { startHeartbeat } from "./heartbeat";
import redisClient from "@packages/libs/redis";
import { onBusReconcile, publishLive, registerDeliver, startLiveBus, stopLiveBus } from "./live-bus";
import {
  acquireLease,
  reapLapsed,
  refreshLease,
  releaseLease,
  REFRESH_MS,
} from "./presence-lease";
import { parseCorsOrigins } from "@packages/utils/cors-origins";
import { presenceRecipientKeys } from "./presence-recipients";
import {
  clearSeenMessages,
  getUnseenCount,
  incrementUnseenCount,
  unseenMessageKey,
} from "@packages/libs/redis/message.redis";
import { WebSocketServer, WebSocket } from "ws";
import {
  DRAIN_CLOSE_CODE,
  drainSockets,
  isDrainable,
  type ChatSocketMap as SocketMap,
} from "./socket-drain";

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

// A person can be connected from several tabs or devices at once. This map is
// one server's own sockets, and it is deliberately the only thing this process
// knows about who is connected: there is no cross-replica view to keep in sync.
const socketMaps = new Set<SocketMap>();
const reapTimers = new Set<ReturnType<typeof setInterval>>();

const sendToUser = (sockets: SocketMap, key: string, payload: string) => {
  sockets.get(key)?.forEach((socket) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(payload);
  });
};

const sendToLocalSockets = (key: string, payload: string) => {
  for (const sockets of socketMaps) sendToUser(sockets, key, payload);
};

// One frame out. Through the bus when it is up, so whichever replica holds the
// socket receives it; straight to the caller's own sockets when it is not, which
// is exactly what a single replica did before the bus existed. The local path is
// not a second delivery while the bus works: the publisher's own subscription is
// what brings its frame back. "Own sockets" is the caller's map, not every map in
// the process - a fallback that swept them all would look like cross-replica
// delivery while the bus was down, and would pass a test that proves nothing.
const publishFrame = async (from: SocketMap | null, keys: string[], payload: string) => {
  if (await publishLive(keys, payload)) return true;
  for (const key of keys) {
    if (from) sendToUser(from, key, payload);
    else sendToLocalSockets(key, payload);
  }
  return false;
};

// Controllers push through here - a deleted message, a new conversation - and
// they have no sockets and no way to know which replica holds one.
registerDeliver(sendToLocalSockets);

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
// Row 384: the badge read fails for every message in a thread while Redis is
// down, so its warning is logged once per process rather than once per send.
let warnedUnknownUnseenCount = false;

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
  // This server's own sockets. A deployment runs one server per process; the
  // set of maps exists so a test can run two servers with separate maps against
  // one real Redis, which is the only way to see a frame cross between them.
  const socketMap: SocketMap = new Map();
  socketMaps.add(socketMap);
  void connectProducer();

  // The bus carries frames between replicas. A subscriber that drops and comes
  // back is a window in which frames went nowhere; pub/sub cannot replay them,
  // so every local client is told to refetch instead of being left stale.
  void startLiveBus();
  onBusReconcile(() => {
    for (const sockets of socketMaps) {
      for (const key of sockets.keys()) {
        sendToUser(sockets, key, JSON.stringify({ type: "RESYNC" }));
      }
    }
  });

  // A replica killed without closing its sockets leaves leases that only expire.
  // This finds the accounts whose last lease lapsed and announces each one once;
  // the script claims the transition, so two replicas cannot both announce it.
  // Only where the client can run the script: a test double that cannot would
  // log a failure on every tick for no one's benefit.
  const reapTimer =
    typeof (redisClient as any).eval === "function"
      ? setInterval(() => {
    void (async () => {
      const lapsed = await reapLapsed().catch((error) => {
        console.error("Presence reaper failed:", error);
        return [] as Array<{ role: "user" | "seller"; id: string }>;
      });
      for (const person of lapsed) {
        try {
          if (person.role === "seller") {
            await prisma.participant.updateMany({
              where: { sellerId: person.id },
              data: { lastSeenAt: new Date() },
            });
          } else {
            await prisma.participant.updateMany({
              where: { userId: person.id },
              data: { lastSeenAt: new Date() },
            });
          }
          const recipients = await presenceRecipientKeys({
            id: person.id,
            isSeller: person.role === "seller",
          }).catch(() => [] as string[]);
          if (recipients.length > 0) {
            await publishFrame(
              null,
              recipients,
              JSON.stringify({
                type:
                  person.role === "seller" ? "SELLER_ONLINE_STATUS" : "USER_ONLINE_STATUS",
                payload: { userId: person.id, isOnline: false },
              }),
            );
          }
        } catch (error) {
          console.error("Failed to announce a lapsed presence lease:", error);
        }
      }
    })();
      }, 60_000)
      : null;
  reapTimer?.unref?.();
  if (reapTimer) reapTimers.add(reapTimer);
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

    const sockets = socketMap.get(registeredUserId) ?? new Set<WebSocket>();
    sockets.add(ws);
    socketMap.set(registeredUserId, sockets);
    console.log(`registered websocket for userId:${registeredUserId}`);

    let messageCount = 0;
    const RATE_LIMIT = 30;
    // A message the guard refuses does not spend the send budget: a person who tries to paste a
    // phone number and then sends a normal message should not be throttled for the attempt. Probing
    // is not free either, so blocked attempts get their own, tighter counter.
    let blockedCount = 0;
    const BLOCKED_LIMIT = 10;
    // Row 386: a badge clear has its own budget. It used to spend the send
    // slot, so scrolling a long thread could exhaust the 30-a-minute allowance
    // and the next real message was refused as "sending too fast" - a reader
    // punished for reading. One clear is sent per rendered batch rather than
    // per message, so 120 a minute is far above what scrolling produces and
    // still bounds the frame.
    let seenCount = 0;
    const SEEN_RATE_LIMIT = 120;
    const RATE_WINDOW_MS = 60 * 1000;
    const rateInterval = setInterval(() => {
      messageCount = 0;
      seenCount = 0;
    }, RATE_WINDOW_MS);

    const isSeller = decoded.role === "seller";
    const presenceRole = isSeller ? "seller" : "user" as const;

    // Presence is worth a bus frame: the people who need to hear it may be
    // connected to the other replica.
    const announcePresence = async (isOnlineNow: boolean) => {
      const statusMessage = JSON.stringify({
        type: isSeller ? "SELLER_ONLINE_STATUS" : "USER_ONLINE_STATUS",
        payload: {
          userId: rawUserId,
          isOnline: isOnlineNow,
        },
      });
      // Only the people this account has a conversation with hear about it. A
      // failed lookup sends nothing: presence is not worth telling the whole
      // platform about because the database was slow.
      const recipients = await presenceRecipientKeys({ id: rawUserId, isSeller }).catch((error) => {
        console.error("Failed to resolve presence recipients:", error);
        return [] as string[];
      });
      if (recipients.length > 0) await publishFrame(socketMap, recipients, statusMessage);
    };

    // One lease per socket. The account is online while any replica holds an
    // unexpired lease, so this tab closing no longer says the person is offline
    // while another replica still has them - which is what one key per account
    // used to say.
    const leaseMember = `${process.env.HOSTNAME || "replica"}:${randomUUID()}`;
    void (async () => {
      try {
        const transition = await acquireLease(presenceRole, rawUserId, leaseMember);
        // Only the socket that takes the account from no leases to one says
        // "online"; a second tab on either replica stays quiet.
        if (transition.cameOnline) await announcePresence(true);
      } catch (error) {
        // Presence is best effort: without Redis nobody knows who is online.
        console.error("Failed to record presence:", error);
      }
    })();

    // Refreshed well inside the lease, so a live socket never lapses and a
    // crashed replica's leases lapse after LEASE_TTL_MS at most.
    const leaseInterval = setInterval(async () => {
      try {
        await refreshLease(presenceRole, rawUserId, leaseMember);
      } catch {
        // the next tick tries again; a dead process expires on its own
      }
    }, REFRESH_MS);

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
        // Row 386: its own budget, and a refusal the client can see. It used to
        // spend the send slot and, over the limit, return in silence - so a
        // scroller's badge clears vanished with nothing logged, and the same
        // counter then refused their next real message. The answer is not the
        // ERROR frame a failed send gets: that would take a stored message off
        // the screen. It is its own frame, so the client can tell the two apart.
        if (seenCount >= SEEN_RATE_LIMIT) {
          reportOnce(
            "seen-rate-limited",
            registeredUserId,
            typeof data.conversationId === "string" ? data.conversationId : "unknown",
            `MARK_AS_SEEN from ${registeredUserId} refused: more than ${SEEN_RATE_LIMIT} badge clears in a minute. The badge is left as it was.`,
          );
          try {
            ws.send(
              JSON.stringify({
                type: "SEEN_NOT_CLEARED",
                payload: {
                  conversationId: data.conversationId,
                  code: "rate_limited",
                  // What actually happens: nothing retries. The badge keeps the count it
                  // had until the reader opens the thread again, which is what sends the
                  // next clear. Saying "it will clear on the next read" would promise a
                  // retry the code does not make.
                  message: "The badge could not be cleared just now; it is left as it was.",
                },
              }),
            );
          } catch (error) {
            console.error("Failed to tell the reader the badge was not cleared:", error);
          }
          return;
        }
        seenCount++;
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

        // The filter runs here, after the shape check and before any lookup, counter or write: a
        // message that will be refused never reaches the database, so nothing has to be deleted,
        // retracted or hidden afterwards. The layer order inside the guard puts contact details and
        // links before abuse, so the reason the sender reads names the most specific thing wrong.
        const verdict = screenMessage((data as IncomingMessage).messageBody);
        // A guard that threw allowed this message. The sender is not told - the message went
        // through - but the fact has to reach a person, because a guard that is failing open on
        // every message is a filter that is not running, and nothing else in the product would
        // notice. `reportOnce` is this file's own once-per-user-per-conversation alarm.
        if (verdict.allowed && verdict.degraded) {
          reportOnce(
            "guard-degraded",
            rawUserId,
            data.conversationId,
            `chat guard failed and allowed a message from ${rawUserId} in conversation ${data.conversationId}; the filter is not running on this process.`,
          );
        }
        if (!verdict.allowed) {
          blockedCount++;
          if (blockedCount > BLOCKED_LIMIT) {
            rejectMessage(
              "rate_limited",
              "Too many messages were refused. Wait a moment and try again.",
              rejected,
            );
            return;
          }
          // Recorded before the sender hears about it, so a refused message always has a row an
          // admin can read. The writer swallows its own failure: the refusal stands either way.
          await writeModerationBlock({
            conversationId: data.conversationId,
            senderId: rawUserId,
            senderType: decoded.role,
            clientMessageId: (data as IncomingMessage).clientMessageId ?? null,
            rawContent: (data as IncomingMessage).messageBody,
            verdict,
          });
          rejectMessage(
            "message_blocked",
            verdict.reason,
            {
              conversationId: data.conversationId,
              clientMessageId: (data as IncomingMessage).clientMessageId,
            },
          );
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

        // Row 383: the id the client drew for its own bubble is the idempotency
        // key, not the text and the millisecond. The key used to be
        // [conversationId, senderId, content, createdAt], so two different
        // sends made in the same millisecond became one row and a bubble
        // vanished on reload, while a retry after a lost ack arrived with a new
        // createdAt and was stored twice. The client already sent
        // clientMessageId and the echo already carried it back; nothing used it
        // to decide whether the row existed. A client that sends none gets a
        // server-made one, so the index never holds a missing value.
        const clientMessageId = rejected.clientMessageId ?? randomUUID();

        // The row is the source of truth. Nothing is pushed to either side
        // until it exists: the frames used to go out first and the write came
        // later, so a failed insert left the sender's bubble standing and the
        // receiver holding a message that was never stored.
        let stored: { id?: string } | undefined;
        // Whether this send is the one that wrote the row. A duplicate - the
        // same frame twice, or a retry after a lost ack - must not count the
        // badge again, the way the consumer does not count a row it did not
        // write.
        let storedHere = false;
        try {
          // Look before inserting: an ordinary retry arrives after the row is
          // already there, and answering it from the row keeps the unique index
          // as the race guard rather than the everyday path.
          stored =
            (await prisma.message.findFirst({
              where: { conversationId, clientMessageId },
              select: { id: true },
            })) ?? undefined;
        } catch (lookupError) {
          // A failed lookup is not a reason to refuse the send: the insert
          // below carries the same key and the index still answers for it.
          console.error(
            "Could not check whether the chat message was already stored:",
            lookupError,
          );
          stored = undefined;
        }

        if (!stored) {
          try {
            stored = await prisma.message.create({
              data: {
                conversationId,
                senderId: rawUserId,
                senderType,
                content: messageBody,
                clientMessageId,
                createdAt: new Date(createdAt),
              },
            });
            storedHere = true;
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
            // The unique index [conversationId, clientMessageId] answered, so a
            // concurrent send of the same id wrote the row first. That is a
            // stored message, not a failed one - the consumer reads it the same
            // way - so the id is read back and the message is delivered.
            try {
              stored =
                (await prisma.message.findFirst({
                  where: { conversationId, clientMessageId },
                  select: { id: true },
                })) ?? undefined;
            } catch {
              stored = undefined;
            }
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

          const messagePayload = {
            id: stored?.id,
            conversationId,
            senderId: rawUserId,
            senderType,
            content: messageBody,
            createdAt,
          };

          // Row 383: only the send that wrote the row tells the receiver. A
          // retry arrives with a new createdAt, so announcing it again would
          // count the badge twice and hand the receiver a second bubble for a
          // message it already has. It still gets an echo below, because the
          // retry is the sender asking whether its own bubble landed.
          if (storedHere) {
            // Count the message in Redis before anyone is told about it. The
            // consumer sees the row already there and does not count it again,
            // so the number the receiver is shown is the number the
            // conversation list will show.
            const counted = await incrementUnseenCount(
              receiverType,
              conversationId,
              unseenMessageKey(senderType, rawUserId, createdAt),
            );
            // A member redis would not take is not in the set, so reading the
            // count back would report a number that leaves this message out and
            // publish it as the truth (row 384). Unknown, like a failed read.
            const unseenCount = counted
              ? await getUnseenCount(receiverType, conversationId)
              : undefined;

            // One frame out per event, through the bus, so it reaches whichever
            // replica holds the receiver's sockets. This process no longer
            // reads its own map to decide whether someone is "offline": the
            // only facts it has are that the row is stored and that the frame
            // was published.
            const published = await publishFrame(
              socketMap,
              [receiverKey],
              JSON.stringify({ type: "NEW_MESSAGE", payload: messagePayload }),
            );
            // Row 384: an unknown count is not published. The read comes back
            // undefined when Redis could not answer, and sending 0 there would
            // tell the receiver there is nothing unseen in a thread that has a
            // message it has not read - a fact the read never produced. The
            // message itself still goes out above: NEW_MESSAGE is not held
            // hostage to the badge, and a missing badge frame leaves the client
            // with the count it had instead of a wrong one.
            if (unseenCount === undefined) {
              if (!warnedUnknownUnseenCount) {
                warnedUnknownUnseenCount = true;
                console.error(
                  `Unseen count for ${receiverKey} could not be read, or the member for this message could not be counted; the badge frame was not published. Logged once per process.`,
                );
              }
            } else {
              await publishFrame(
                socketMap,
                [receiverKey],
                JSON.stringify({
                  type: "UNSEEN_COUNT_UPDATE",
                  payload: {
                    conversationId,
                    count: unseenCount,
                  },
                }),
              );
            }

            console.log(
              `Stored message ${stored?.id} for ${receiverKey}; delivered ${
                published ? "through the live bus" : "to this replica's own sockets"
              }.`,
            );
          }

          // The echo carries the id of the stored row and the id of the bubble
          // this tab drew, so the client settles exactly that bubble and keeps
          // the id it needs to take the message back.
          await publishFrame(
            socketMap,
            [senderKey],
            JSON.stringify({
              type: "NEW_MESSAGE",
              payload: { ...messagePayload, clientMessageId },
            }),
          );

          // Fan-out only, now that the row exists: other services still see
          // the message, and a broker that is down or slow can no longer cost
          // the sender their message. The consumer's insert hits the unique
          // index, skips the row and leaves the badge alone - the member is
          // already there and may already have been read.
          // A duplicate is not fanned out again: the row is already there and
          // the consumer would only skip it.
          if (storedHere && kafkaEnabled) {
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
                      // Row 383: the consumer inserts with this, so the row the
                      // socket already wrote is the same key and the consumer's
                      // insert is answered by the index instead of doubling it.
                      clientMessageId,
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

        // The seller wrote, and the buyer's case can be told so without saying
        // the seller answered. Here rather than only in the consumer because
        // this is where the row is written on the live path: the consumer sees a
        // copy, and with Kafka off it never sees one at all, so a case would go
        // unstamped in every deployment that runs without a broker. Outside the
        // block above on purpose - the message is already stored and delivered,
        // and the stamp never throws, so it cannot turn a stored message into a
        // "could not be sent" for the sender.
        if (storedHere && senderType === "seller") {
          await stampCaseForSellerMessage(prisma, {
            conversationId,
            sellerId: rawUserId,
            now: new Date(createdAt),
          });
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
      clearInterval(leaseInterval);
      clearInterval(rateInterval);
      clearInterval(sessionInterval);
      const userSockets = socketMap.get(registeredUserId);
      userSockets?.delete(ws);
      if (userSockets && userSockets.size > 0) {
        // still connected from another tab or device
        return;
      }
      socketMap.delete(registeredUserId);
      console.log(`Disconnected user ${registeredUserId}`);

      // Giving up the lease is what decides whether anyone is told anything:
      // another replica may still hold this person, and then the account never
      // went offline at all.
      let wentOffline = false;
      try {
        wentOffline = (await releaseLease(presenceRole, rawUserId, leaseMember)).wentOffline;
      } catch (error) {
        console.error("Failed to release presence lease:", error);
      }
      if (!wentOffline) return;

      // Last seen is only written when the account really left, so a tab
      // closing on one replica cannot stamp a time while another replica has a
      // live socket.
      try {
        if (isSeller) {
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
      } catch (error) {
        console.error("Failed to record last seen:", error);
      }
      await announcePresence(false);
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
  for (const timer of reapTimers) clearInterval(timer);
  reapTimers.clear();
  // The traversal is in socket-drain.ts: a map holds one Set of sockets per user,
  // and walking the map with forEach hands back the Set, not a socket.
  const open = drainSockets(socketMaps, {
    isOpen: isDrainable,
    close: (socket) => socket.close(DRAIN_CLOSE_CODE, "server shutting down"),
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
  socketMaps.clear();
  void stopLiveBus();
};
