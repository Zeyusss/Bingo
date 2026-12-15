// The chat socket's reconnect budget.
//
// A socket that opens and drops straight away used to reset the counter in
// `onopen`, so a server that accepted and immediately closed was retried at one
// second forever: the backoff grew only for connections that never opened at
// all. The cap was unreachable in exactly the case it exists for.
//
// So the counter resets only when a connection stayed open long enough to be
// useful. Anything shorter is the same failure as never connecting, and the
// delay keeps doubling to the cap.
// The close code the chat service uses when it refuses the handshake or finds the session gone:
// `ws.close(4001, "Unauthorized")` at apps/chatting-service/src/websocket.ts:269 and
// `ws.close(4001, "Session no longer valid")` at :295. It is the only close a token refresh can
// fix; every other code means something a fresh token would not change.
export const SOCKET_CLOSE_UNAUTHORIZED = 4001;

export const RETRY_BASE_MS = 1_000;
export const RETRY_MAX_MS = 30_000;

// How long a connection has to stay up before it counts as a working one. Short
// enough that a tab left open overnight is not penalised, long enough that a
// server closing every connection on accept cannot reset the budget.
export const STABLE_OPEN_MS = 10_000;

export class ReconnectBudget {
  private attempts = 0;
  private openedAt: number | null = null;

  // Called when the socket opens. The connection is on probation, not counted.
  noteOpen(now: number) {
    this.openedAt = now;
  }

  // Called when it closes, and returns how long to wait before reconnecting.
  noteClosed(now: number): number {
    const openedAt = this.openedAt;
    this.openedAt = null;
    if (openedAt !== null && now - openedAt >= STABLE_OPEN_MS) {
      this.attempts = 0;
    }
    const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** this.attempts);
    this.attempts += 1;
    return delay;
  }
}

/**
 * The chat socket's URL, or null when there is nothing to connect to.
 *
 * `new WebSocket(process.env.NEXT_PUBLIC_CHATTING_wEBSOCKET_URI!)` with the variable unset built a
 * socket against `undefined`, which fails, closes, and takes the reconnect path - and that path
 * refreshes a single-use token on every attempt. A missing variable therefore looked like a
 * sign-out loop on every page visit rather than like a configuration error. A URL that is present
 * but not a socket URL is the same failure with a better disguise, so it is refused here too.
 */
export const socketUrl = (raw: string | undefined | null): string | null => {
  const value = (raw ?? "").trim();
  if (!value) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "ws:" || parsed.protocol === "wss:" ? value : null;
  } catch {
    return null;
  }
};

// The name the two chat providers were written against, kept so the guard has one
// implementation: the admin log stream reads its socket URL from a different
// variable and had no guard at all, and it should not get a second copy of this
// decision to drift from.
export const chatSocketUrl = socketUrl;
