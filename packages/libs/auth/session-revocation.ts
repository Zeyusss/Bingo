import redis from "@packages/libs/redis";

// A short-lived "this account's sessions were killed" marker.
//
// Access tokens carry no session id and live for 15 minutes, so nothing in the
// token itself says the session behind it is gone. Logging out or changing a
// password deletes the refresh keys; this marker makes that visible to the
// parts of the app that only hold an access token, like an open chat socket.
//
// The marker holds the second the sessions were killed. A token issued before
// that second is revoked; one issued at or after it (the user logged in again)
// is not. Before this the marker was a bare flag, so a user who logged out and
// back in kept getting their chat socket closed for the next 15 minutes.
//
// The TTL matches the longest an access token can live, so a marker never needs
// to outlive the tokens it invalidates.
const REVOKED_TTL_SECONDS = 15 * 60;

const key = (role: string, id: string) => `sessions-revoked:${role}:${id}`;

export const markSessionsRevoked = async (
  role: string,
  id: string,
): Promise<void> => {
  const value = String(Math.floor(Date.now() / 1000));
  // One retry, because the marker is the only thing that ends an access token
  // whose refresh keys are already gone: a write lost to a single failed
  // connection leaves a logged-out session alive for the rest of the token's
  // fifteen minutes.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await redis.set(key(role, id), value, "EX", REVOKED_TTL_SECONDS);
      return;
    } catch (error) {
      if (attempt === 0) continue;
      // Still swallowed: revocation itself already happened, and a logout must
      // not fail after the refresh keys are deleted. But it is an error, not a
      // detail: the session it was meant to end outlives its refresh token.
      console.error(
        `Failed to mark sessions revoked for ${role} ${id} after two attempts: the access token for this session stays valid for up to ${REVOKED_TTL_SECONDS / 60} more minutes.`,
        error,
      );
    }
  }
};

// issuedAt is the token's `iat` in seconds. Without it the answer is the safe
// one: revoked.
export const sessionsWereRevoked = async (
  role: string,
  id: string,
  issuedAt?: number,
): Promise<boolean> => {
  try {
    const marker = await redis.get(key(role, id));
    if (marker === null) return false;
    const revokedAt = Number(marker);
    // An old bare "1" marker, or a token with no issue time: treat as revoked.
    if (!Number.isFinite(revokedAt) || revokedAt < 1e9 || typeof issuedAt !== "number") return true;
    return issuedAt < revokedAt;
  } catch {
    // Unknown reads as revoked, because this is the only check standing between
    // a logged-out or password-changed session and an open chat socket. A Redis
    // outage therefore closes chat sockets, which reconnect when it is back;
    // answering "not revoked" instead would let a session that was ended keep
    // acting for the rest of its token's life. Chat is the only caller, so the
    // cost is a socket, not a sign-out.
    console.error(`Could not read the revocation marker for ${role} ${id}; treating the session as revoked.`);
    return true;
  }
};
