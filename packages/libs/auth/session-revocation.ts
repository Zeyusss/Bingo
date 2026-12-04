import redis from "@packages/libs/redis";

// A short-lived "this account's sessions were killed" marker.
//
// Access tokens carry no session id and live for 15 minutes, so nothing in the
// token itself says the session behind it is gone. Logging out or changing a
// password deletes the refresh keys; this marker makes that visible to the
// parts of the app that only hold an access token, like an open chat socket.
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
    await redis.set(key(role, id), "1", "EX", REVOKED_TTL_SECONDS);
  } catch (error) {
    // Revocation itself already happened; the marker only shortens how long a
    // socket can linger. A Redis outage must not fail a logout.
    console.error("Failed to mark sessions revoked:", error);
  }
};

export const sessionsWereRevoked = async (
  role: string,
  id: string,
): Promise<boolean> => {
  try {
    return (await redis.get(key(role, id))) !== null;
  } catch {
    // Unknown reads as "not revoked": a Redis outage must not log everyone out.
    return false;
  }
};
