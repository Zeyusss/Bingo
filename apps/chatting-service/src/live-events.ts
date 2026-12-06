// Lets a controller tell open chat sockets about a change without importing the
// socket server (and everything it pulls in).
//
// Row 382: this used to hold a sender the socket server was supposed to register
// at startup, and nothing ever did - a repo-wide search found no caller - so
// every push from here returned at the null check and reached nobody. The clients
// carried a live branch for the frame and the comment above it said it worked,
// which is the worst shape a missing feature can take: it looks implemented.
//
// The frame now goes out on the live bus (live-bus.ts), the same path every
// message frame takes, so it reaches the sockets on every replica. A
// process-local sender could never do that: the other side of the conversation
// is usually connected to a different replica, and a sender registered here only
// knows this process's map.
import { deliverLocal, publishLive } from "./live-bus";

// A socket is registered under role_id. A participant id is one account, but the
// same id can be a buyer and a seller, so both keys are tried.
const keysFor = (participantIds: string[]) =>
  participantIds.flatMap((id) => [`user_${id}`, `seller_${id}`]);

// True when the frame was handed to the bus. False means it went to this
// process's own sockets only, which is the right fallback for a single replica
// and the best anything can do while Redis is down - the database is already
// right, and the next page load reads it.
export const pushToParticipants = async (
  participantIds: string[],
  event: unknown,
): Promise<boolean> => {
  const keys = keysFor(participantIds);
  if (keys.length === 0) return false;
  const payload = JSON.stringify(event);
  if (await publishLive(keys, payload)) return true;
  deliverLocal(keys, payload);
  return false;
};
