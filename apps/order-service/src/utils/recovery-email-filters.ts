import { unset } from "@packages/libs/mongo/unset";

// The recovery-email sweep's page, and the attempts it may make on one order.
//
// The sweep reads abandoned orders that have never been emailed and sends each one
// a cart reminder. Two things were wrong with how it read and retried them.
//
// 1. No bound and no order. The read had no take, so every run returned every
//    abandoned order in the database that had never been emailed, and the send
//    loop is one SMTP round trip per order: the length of the run was set by how
//    many orders had ever been abandoned. The page is bounded now and ordered by
//    updatedAt ascending, so the order abandoned longest ago goes first, and an
//    order leaves the filter the moment its email is stamped.
//
// 2. No record of a failed attempt. sendEmail reports a delivery failure by
//    returning false, and a false send left the order unstamped, so the same order
//    came back on the next run and the one after that, forever, once every thirty
//    minutes. Each attempt is counted before the send now, so a permanent failure
//    backs off and then stops.
//
// The cart-cooldown branch above the send is deliberately outside this: when the
// product service's own reminder has just gone out, that branch stamps the order
// as handled without sending anything, and it keeps doing exactly that.
export const RECOVERY_EMAIL_BATCH = 50;
// Recheck at the cadence of the product service's daily cart reminder, not
// on each half-hour recovery sweep. No stamp has to be cleared on restock.
export const RECOVERY_EMAIL_UNAVAILABLE_RETRY_MS = 24 * 60 * 60 * 1000;
export const RECOVERY_EMAIL_MAX_ATTEMPTS = 4;
export const RECOVERY_EMAIL_BACKOFF_MS = [
  0,
  30 * 60 * 1000,
  2 * 60 * 60 * 1000,
  6 * 60 * 60 * 1000,
];

/** How long an order waits before the sweep tries its email again. */
export const recoveryEmailBackoffMs = (attempts: number) =>
  RECOVERY_EMAIL_BACKOFF_MS[
    Math.min(
      Math.max(Number.isFinite(attempts) ? attempts : 0, 0),
      RECOVERY_EMAIL_BACKOFF_MS.length - 1,
    )
  ];

/**
 * The orders due a recovery email: abandoned, never emailed, past the delay, and
 * still inside the attempt cap.
 */
export const recoveryEmailDueWhere = (cutoff: Date, now = Date.now()) => ({
  status: "abandoned",
  updatedAt: { lt: cutoff },
  AND: [
    // unset() returns an index-signature OR arm, which Prisma's generated where
    // type refuses once this array also carries a keyed arm; the cast is on the
    // clause, not on the filter, so the shape is still asserted at runtime in
    // tests/unit/optional-column-filters.spec.ts.
    unset("recoveryEmailSentAt") as any,
    // An order that never carried an attempt count has it absent, not zero, so
    // the cap is an OR over the two absent arms and the comparison. The arms are
    // written out rather than spread from unset(): the spread's arms carry an
    // index signature, and mixing them with a keyed arm here makes the whole AND
    // array fail Prisma's where type, which tsc catches and jest does not.
    {
      OR: [
        { recoveryEmailAttempts: null },
        { recoveryEmailAttempts: { isSet: false } },
        { recoveryEmailAttempts: { lt: RECOVERY_EMAIL_MAX_ATTEMPTS } },
      ],
    },
    {
      OR: [
        ...unset("recoveryEmailUnavailableAt").OR,
        { recoveryEmailUnavailableAt: { lte: new Date(now - RECOVERY_EMAIL_UNAVAILABLE_RETRY_MS) } },
      ],
    },
  ],
});

/** Unchecked orders first, then the least recently skipped. */
export const recoveryEmailPage = (cutoff: Date) => ({
  where: recoveryEmailDueWhere(cutoff),
  orderBy: [{ recoveryEmailUnavailableAt: "asc" as const }, { updatedAt: "asc" as const }, { id: "asc" as const }],
  take: RECOVERY_EMAIL_BATCH,
});

/**
 * The claim taken before a send.
 *
 * It carries the attempt count the run read, so two runs cannot both count the
 * same attempt: the second one's filter no longer matches. It is written before
 * sendEmail rather than after it, so a run that dies mid-send still moves the
 * order's next attempt back instead of retrying it straight away. A send that
 * succeeds stamps recoveryEmailSentAt as it always did, and that stamp is what
 * takes the order out of the page.
 */
export const recoveryEmailClaimWhere = (orderId: string, attempts: number) => ({
  id: orderId,
  AND: [
    // unset() returns an index-signature OR arm, which Prisma's generated where
    // type refuses once this array also carries a keyed arm; the cast is on the
    // clause, not on the filter, so the shape is still asserted at runtime in
    // tests/unit/optional-column-filters.spec.ts.
    unset("recoveryEmailSentAt") as any,
    // A count of 0 is the absent field AND an explicit 0: the page reads both (its
    // third arm is the comparison), so the claim has to accept both or the two
    // disagree about what the same count is. unset() alone matches only the absent
    // arms, which left a row holding an explicit 0 read on every run and never
    // claimed - no send, and its count never moved. Written out rather than spread
    // for the same type reason the page's arms are.
    ...(attempts === 0
      ? [
          {
            OR: [
              { recoveryEmailAttempts: null },
              { recoveryEmailAttempts: { isSet: false } },
              { recoveryEmailAttempts: 0 },
            ],
          },
        ]
      : [{ recoveryEmailAttempts: attempts }]),
  ],
});
