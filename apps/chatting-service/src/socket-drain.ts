import { WebSocket } from "ws";

// Walking every chat socket this process holds.
//
// A chat socket map is one user to their sockets - Map<userId, Set<socket>> - and
// a process can hold several maps, because a test runs two servers against one
// Redis to see a frame cross between them. The shutdown drain used to walk that
// with `map.forEach`, which hands the callback each user's Set rather than a
// socket: `socket.readyState` was then undefined, nothing was ever pushed, and the
// drain closed nothing while looking exactly like success.
//
// The traversal lives in its own module so a unit test can drive it with fake
// sockets. Importing the websocket module would connect Kafka, Prisma and Redis
// at load, which is more machinery than an assertion about a loop needs.
export type ChatSocketMap = Map<string, Set<WebSocket>>;

/** The close code the drain sends: 1001, going away, so a client reconnects elsewhere. */
export const DRAIN_CLOSE_CODE = 1001;

/**
 * Whether a socket is one the drain has to close: open, or still connecting. A
 * socket that is already closing or gone is left alone - there is no close frame
 * to send it, and nothing to terminate a moment later.
 *
 * This lives here rather than in the caller so the rule the module's behaviour
 * depends on is the same rule the test asserts; a predicate re-declared in the
 * spec would let a dropped CONNECTING survive green.
 */
export const isDrainable = (socket: WebSocket): boolean =>
  socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING;

/** Every socket in every map, once each. */
export const eachChatSocket = (
  maps: Iterable<ChatSocketMap>,
  visit: (socket: WebSocket) => void,
): void => {
  for (const map of maps) {
    for (const sockets of map.values()) {
      for (const socket of sockets) visit(socket);
    }
  }
};

/**
 * Closes the sockets that are still open or connecting and returns them, so the
 * caller can terminate whatever is still there a moment later.
 *
 * `close` throwing is not a reason to stop draining: a socket already closing
 * throws, and the rest of the process's sockets still have to go.
 */
export const drainSockets = (
  maps: Iterable<ChatSocketMap>,
  hooks: {
    isOpen: (socket: WebSocket) => boolean;
    close: (socket: WebSocket) => void;
  },
): WebSocket[] => {
  const open: WebSocket[] = [];
  eachChatSocket(maps, (socket) => {
    if (!hooks.isOpen(socket)) return;
    open.push(socket);
    try {
      hooks.close(socket);
    } catch {
      // already closing
    }
  });
  return open;
};
