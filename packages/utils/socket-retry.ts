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
