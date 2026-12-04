// Whether a live chat socket may still act for its user.
//
// A socket authenticates once, when it connects, and can then sit open for
// hours while the token behind it expires in 15 minutes, the account gets
// blocked, or a password change kills every session. Each inbound message and a
// short timer both ask this question before anything happens.

export type SessionIdentity = { id: string; role: string };

export const isSessionAlive = async (params: {
  now: number;
  // From the token the socket opened with, in milliseconds. Null when the
  // token carried no expiry.
  tokenExpiresAt: number | null;
  // Who the socket connected as.
  expected: SessionIdentity;
  // Re-reads the credentials the handshake carried; throws when they no longer
  // work (expired, blocked, deleted).
  verify: () => Promise<{ id: string; role: string; exp?: number }>;
  // Whether the account's sessions were revoked since (logout of the last
  // session, password change or reset).
  wasRevoked: (role: string, id: string) => Promise<boolean>;
}): Promise<boolean> => {
  const { now, tokenExpiresAt, expected, verify, wasRevoked } = params;

  if (tokenExpiresAt !== null && now >= tokenExpiresAt) return false;

  let fresh: { id: string; role: string; exp?: number };
  try {
    fresh = await verify();
  } catch {
    return false;
  }

  // A token for somebody else must never keep this socket alive.
  if (fresh?.id !== expected.id || fresh?.role !== expected.role) return false;

  return !(await wasRevoked(expected.role, expected.id));
};
