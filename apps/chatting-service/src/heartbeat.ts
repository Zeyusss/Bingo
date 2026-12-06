// A socket that dies without a close frame - a laptop lid, a network that drops,
// a phone that loses signal - stays OPEN on this side. Presence then says the
// account is online indefinitely, and the client believes it can still send.
//
// A ping every HEARTBEAT_MS with a missed pong treated as dead is what turns
// that into a close. The close is deliberate: terminate() fires the socket's
// own "close" handler, so presence, lastSeenAt and the multi-tab guard all
// unwind through the path a real close already takes. There is no second
// liveness mechanism here, and there should not be.
//
// Browsers answer a ping in the protocol layer without any client code, so this
// needs nothing from the two front ends.
export const HEARTBEAT_MS = 30_000;

type HeartbeatSocket = {
  ping: () => void;
  terminate: () => void;
  on: (event: "pong", listener: () => void) => void;
};

/**
 * Starts the heartbeat for one socket and returns the function that stops it.
 *
 * The first tick pings; a tick that finds the previous ping unanswered means the
 * peer is gone, so the socket is terminated rather than pinged again. Answering
 * resets the flag, so a slow but live client is not closed for one late pong.
 */
export const startHeartbeat = (
  socket: HeartbeatSocket,
  intervalMs: number = HEARTBEAT_MS,
): (() => void) => {
  let answered = true;
  socket.on("pong", () => {
    answered = true;
  });

  const timer = setInterval(() => {
    if (!answered) {
      // No pong since the last ping: the peer is not there. terminate() fires
      // "close", which is what clears presence and the connection set.
      socket.terminate();
      return;
    }
    answered = false;
    try {
      socket.ping();
    } catch {
      // Already closing; the "close" handler will do the rest.
    }
  }, intervalMs);

  return () => clearInterval(timer);
};
