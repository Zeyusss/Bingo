import { unset } from "@packages/libs/mongo/unset";

// How long a claimed cart stays claimed. Long enough to cover one send, short
// enough that a process killed mid-send leaves the buyer one more chance today.
export const CART_EMAIL_LEASE_MS = 10 * 60 * 1000;

// The dedupe the sweep already had, now part of the claim instead of a read
// before it: two runs that both read "not mailed yet" can no longer both send.
export const CART_EMAIL_DEDUPE_MS = 24 * 60 * 60 * 1000;

// The claim a reminder sweep takes on one cart before it sends.
//
// A pure function so its clause shape can be asserted without a database
// (tests/unit/optional-column-filters.spec.ts): every optional column here is
// tested with unset(), because a bare null matches nothing on Mongo for a row
// written before the column existed, and that failure is silent.
export const claimableCartWhere = (userId: string, now: Date) => ({
  userId,
  emailOptOut: false,
  AND: [
    // Free means never claimed (absent or null) or claimed by a run that died.
    { OR: [{ emailLeaseUntil: { lt: now } }, ...unset("emailLeaseUntil").OR] },
    // The 24-hour dedupe: never mailed, or last mailed more than a day ago.
    {
      OR: [
        { emailSentAt: { lt: new Date(now.getTime() - CART_EMAIL_DEDUPE_MS) } },
        ...unset("emailSentAt").OR,
      ],
    },
  ],
});
