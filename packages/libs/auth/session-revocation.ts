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
  try {
    await redis.set(key(role, id), String(Math.floor(Date.now() / 1000)), "EX", REVOKED_TTL_SECONDS);
  } catch (error) {
    // Revocation itself already happened; the marker only shortens how long a
    // socket can linger. A Redis outage must not fail a logout.
    console.error("Failed to mark sessions revoked:", error);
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
    // Unknown reads as "not revoked": a Redis outage must not log everyone out.
    return false;
  }
};
