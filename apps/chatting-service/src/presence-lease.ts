// Presence across replicas.
//
// "Online" used to be one Redis key per account, set when a socket connected and
// deleted when a socket closed. With two replicas the last close on replica A
// deleted the key while replica B still held a live tab, so the account read
// offline while connected.
//
// Now every socket holds a lease: a member of a per-account sorted set scored
// with its expiry. An account is online while the set has an unexpired member,
// whichever replica it came from. Connect and disconnect are one atomic script
// that prunes, changes the set and reports the size before and after, so
// exactly one caller sees the 0 to 1 or 1 to 0 transition and announces it.
//
// The active index is the record of what peers have been told: an identity is in
// it from the moment its first lease makes the account online until the account
// is announced offline. That is what makes the offline edge correct rather than
// merely "the set ended up empty". A socket whose own lease lapsed - a stalled
// replica, a Redis outage longer than the TTL, a laptop that slept and then
// dropped - closes into a set that the script's prune has already emptied, so
// the size before the call reads 0 and a size-only rule announced nothing: the
// account was offline, the index entry was gone, and the reaper could never
// claim it either. The offline edge is therefore "the set is empty and this
// identity was active", and a release for a lease nobody acquired stays silent.
//
// Time comes from Redis, not from the replicas, so clock skew between them
// cannot expire a live lease. A replica that is killed leaves its leases to
// expire; `reap` finds accounts whose last lease lapsed and claims the offline
// transition once. Leases last LEASE_TTL_MS and are refreshed every REFRESH_MS,
// so a crashed replica's users read online for up to LEASE_TTL_MS plus a reap
// tick - about 210s - and then read offline. That is not instant crash
// detection. The opposite direction exists too: a replica stalled past the TTL
// has its accounts announced offline by the reaper while their sockets are still
// open, and they flap back online on the next refresh, up to REFRESH_MS later.
import redis from "@packages/libs/redis";

export const LEASE_TTL_MS = 150_000;
export const REFRESH_MS = 30_000;

const leaseKey = (role: "user" | "seller", id: string) => `presence:${role}:${id}`;
const ACTIVE = "presence:active";

// KEYS[1] lease set, KEYS[2] active index. ARGV: op, member, ttl, identity.
// Returns {size before, size after, was the identity active}. `wasActive` is read
// before anything is written, because the writes below can take the identity out
// of the index and that would erase the only evidence of what peers were told.
const CHANGE = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local wasActive = redis.call('ZSCORE', KEYS[2], ARGV[4]) and 1 or 0
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
local before = redis.call('ZCARD', KEYS[1])
if ARGV[1] == 'remove' then
  redis.call('ZREM', KEYS[1], ARGV[2])
else
  redis.call('ZADD', KEYS[1], now + tonumber(ARGV[3]), ARGV[2])
end
local after = redis.call('ZCARD', KEYS[1])
if after > 0 then
  redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[3]) + 1000)
  redis.call('ZADD', KEYS[2], now + tonumber(ARGV[3]), ARGV[4])
else
  redis.call('ZREM', KEYS[2], ARGV[4])
end
return {before, after, wasActive}
`;

// KEYS[1] active index. ARGV: limit, ttl. Claims every identity whose leases have
// all lapsed and removes it from the index, so only one replica announces it.
const REAP = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', now, 'LIMIT', 0, tonumber(ARGV[1]))
local claimed = {}
for _, identity in ipairs(due) do
  local lease = 'presence:' .. identity
  redis.call('ZREMRANGEBYSCORE', lease, '-inf', now)
  if redis.call('ZCARD', lease) == 0 then
    redis.call('ZREM', KEYS[1], identity)
    table.insert(claimed, identity)
  else
    redis.call('ZADD', KEYS[1], now + tonumber(ARGV[2]), identity)
  end
end
return claimed
`;

export type Transition = { before: number; after: number; cameOnline: boolean; wentOffline: boolean };

const change = async (
  op: "add" | "remove",
  role: "user" | "seller",
  id: string,
  member: string,
): Promise<Transition> => {
  const [before, after, wasActive] = (await redis.eval(
    CHANGE, 2, leaseKey(role, id), ACTIVE, op, member, String(LEASE_TTL_MS), `${role}:${id}`,
  )) as [number, number, number];
  return {
    before,
    after,
    // Peers were told online when the first lease made the account online, which
    // is the same moment the index entry appeared. Announcing offline is gated on
    // that entry, not on the set having been non-empty before this call: a socket
    // closing after its own lease lapsed would otherwise announce nothing.
    cameOnline: before === 0 && after > 0,
    wentOffline: after === 0 && wasActive === 1,
  };
};

export const acquireLease = (role: "user" | "seller", id: string, member: string) =>
  change("add", role, id, member);
export const refreshLease = acquireLease;
export const releaseLease = (role: "user" | "seller", id: string, member: string) =>
  change("remove", role, id, member);

// Accounts that went offline without a close reaching any replica.
export const reapLapsed = async (limit = 100): Promise<Array<{ role: "user" | "seller"; id: string }>> => {
  const claimed = (await redis.eval(REAP, 1, ACTIVE, String(limit), String(LEASE_TTL_MS))) as string[];
  return claimed.flatMap((identity) => {
    const [role, ...rest] = identity.split(":");
    return role === "user" || role === "seller" ? [{ role, id: rest.join(":") }] : [];
  });
};

// Unknown is not offline. That sentence was here for months while the catch
// below returned false, so the comment described behaviour the code did not
// have: during a Redis outage every counterparty read as offline to every buyer
// and seller (row 387). A failed read now comes back as undefined, and callers
// leave the field out rather than publishing a fact they do not have. Callers
// must not write lastSeen from it either way.
export const isIdentityOnline = async (
  role: "user" | "seller",
  id: string,
): Promise<boolean | undefined> => {
  try {
    const t = await redis.time();
    const now = Number(t[0]) * 1000 + Math.floor(Number(t[1]) / 1000);
    return (await redis.zcount(leaseKey(role, id), `(${now}`, "+inf")) > 0;
  } catch (error) {
    console.error("Failed to read presence:", error);
    return undefined;
  }
};
