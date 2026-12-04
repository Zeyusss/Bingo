// The log stream authenticates once, at upgrade. A socket that was allowed then
// must not keep receiving logs after its token expires, or after the admin is
// blocked, demoted or deleted. These are the two reasons to hang up, kept
// separate from the socket so the decision is testable.

export type AdminSocketState = {
  tokenExpiresAtMs: number;
  // The session generation the socket's token was issued with. Required, not
  // optional: a socket whose generation is unknown cannot be checked against the
  // account, so no state is ever built without one.
  tokenVersion: number;
  // The user as the database has them now, or null when the row is gone.
  user: {
    role?: string;
    isBlocked?: boolean;
    isDeleted?: boolean;
    tokenVersion?: number | null;
  } | null;
};

export const LOG_SOCKET_CLOSE_EXPIRED = 4401;
export const LOG_SOCKET_CLOSE_REVOKED = 4403;

/**
 * Null when the socket may stay open, otherwise the close code to send.
 */
export const adminSocketCloseCode = (
  state: AdminSocketState,
  nowMs: number,
): number | null => {
  if (!state.tokenExpiresAtMs || nowMs >= state.tokenExpiresAtMs) {
    return LOG_SOCKET_CLOSE_EXPIRED;
  }
  const user = state.user;
  if (!user || user.role !== "admin" || user.isBlocked || user.isDeleted) {
    return LOG_SOCKET_CLOSE_REVOKED;
  }
  // A logout or a password change bumps the account's token version; the socket
  // that was opened with an older one is over, even though its token has not
  // expired yet. This runs on the per-minute pass, so a bumped session keeps
  // receiving for up to a minute after the bump, not until its token expires.
  if (Number(user.tokenVersion ?? 0) !== state.tokenVersion) {
    return LOG_SOCKET_CLOSE_REVOKED;
  }
  return null;
};
