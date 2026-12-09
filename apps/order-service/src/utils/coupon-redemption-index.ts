// One use of one coupon is one row: the partial unique index Prisma cannot declare, built by
// the service that depends on it.
//
// `coupon_redemptions` had no unique key, so the identity of a use was a convention: every
// writer computed `dedupeKey` (coupon-redemption.ts) and looked for an existing row first, and
// two completions that read before either wrote both inserted. The column landed first (row
// 698, #1103); this is the index that turns the column into a guarantee.
//
// On `dedupeKey`, partial over the rows that carry one - not on `(orderId, userId)`:
// `orderId` is nullable for a redemption written for a checkout claim, and MongoDB indexes a
// missing field as null, so a compound key would put every orderless redemption of one buyer on
// the same key and refuse that buyer's second orderless use whatever its coupon, while still
// being unable to tell two claims apart. `coupon-redemption.ts:10-13` rejects the compound key
// in the code's own words.
//
// Why the boot builds it rather than a script. Prisma cannot express a partial index, so
// `prisma db push` never creates this one, and the repo's shape for that class of index is a
// script plus a boot assertion that refuses to serve without it (withdrawal-reference-index.ts,
// create-open-case-index.mjs). That shape still leaves the index to a person: DEPLOY.md asks for
// one command on the machine that holds the database, and the row this file answers sat open for
// two days because that command was never run. The assertion is what the service needs anyway;
// the same code that asserts the index can build it, so it does - before `app.listen`, in the
// one process that already cannot serve without it.
//
// The order is the whole argument, and it is three committed steps:
//
//   1. collapse the duplicate keys that block the build, archiving every row removed;
//   2. create the index;
//   3. read the collection back and refuse to start unless the key is really there.
//
// Step 1 first because MongoDB refuses to build a unique index over duplicate values, and a
// refused build in the middle of a deploy leaves the release half applied. Step 3 because a
// create that answers `ok` proves nothing: the deploy log has to be able to say the index is on
// the collection, and the only witness is the collection.
//
// The predicate is `{ dedupeKey: { $gt: "" } }` rather than `{ dedupeKey: { $type: "string" } }`.
// Both select exactly the rows that carry a key, because every key this code writes is a non-empty
// string - a property a future writer keeps by writing a key at all, without knowing how the
// existing ones are built - and `$type` is the one that cannot be used, measured against a real
// server: Prisma reads a `$`-prefixed key in a raw reply as a tagged value, so `listIndexes` throws
// "Unknown tagged value" on a collection carrying an index whose filter names `$type`. A boot step
// that cannot read the collection it is about to build on is worse than no step, and
// withdrawal-reference-index.ts:41-53 already made the same measurement for the same reason. The
// collapse matches on the same predicate the index covers, so the two cannot disagree about which
// rows they are talking about: an empty key is outside both.
//
// What this does not do. Rows with no key are outside the index and outside every group keyed on
// `dedupeKey`: the fact they encode was never stored, so no key can be derived for them. They keep
// inflating `discount_codes.usedCount` and the per-user counts, and a new duplicate can still be
// written for one of them, because there is nothing to derive a key from. This pass fixes the
// population that has a key, from now on and for what is already there, and leaves that one alone.
//
// The counters. `discount_codes.usedCount` is a row count by construction, so this pass lowers it to
// the rows that are left, immediately, rather than waiting for the hourly reconcile that rewrites
// at most 50 coupons a run and cannot write a coupon with no counter at all. `coupon_user_usage.count`
// is not a row count - the conditional increment at admission caps it - so this pass does not touch
// it, and a buyer whose allowance was seeded from an inflated count stays refused at admission until
// a person lowers that row. The pass names every such row in its log.
type IndexClient = {
  $runCommandRaw: (command: any) => PromiseLike<any>;
  coupon_redemptions: {
    findMany: (args: any) => PromiseLike<any[]>;
    deleteMany: (args: any) => PromiseLike<any>;
    count: (args: any) => PromiseLike<number>;
  };
  discount_codes: {
    findUnique: (args: any) => PromiseLike<any>;
    updateMany: (args: any) => PromiseLike<any>;
  };
};

type IndexLogger = {
  info: (line: string) => void;
  warning: (line: string) => void;
};

const COLLECTION = "coupon_redemptions";

/** The index this file exists to build, and the name a person reads in the deploy log. */
export const COUPON_REDEMPTION_INDEX = "coupon_redemptions_one_use_per_key";

/**
 * Where a collapsed row goes. Not a Prisma model on purpose: nothing in the application reads
 * it, it is the record a person restores from, and a model would make the archive part of the
 * schema a `db push` has to agree with. The row keeps its `_id`, so putting it back is a copy.
 *
 * Two limits, because they are the kind of thing someone discovers a year later otherwise:
 * `createdAt` is archived as null when the value on the row is not a JS Date, which is the only
 * case where the date cannot be carried over as it stands; and this collection holds the rows
 * *this* process removed. A row another instance collapsed, or a row an earlier boot collapsed,
 * is in that instance's or that boot's record, so the archive is a log of removals, not a list of
 * everything that was ever a duplicate.
 */
export const COUPON_REDEMPTION_ARCHIVE = "coupon_redemption_dedupe_records";

/** The rows the key covers: every redemption that carries a dedupe key. */
export const couponRedemptionKeyFilter = () => ({ dedupeKey: { $gt: "" } });

/**
 * The filter above, as read back from the server. `$gt: ""` excludes a null and a missing field
 * (both sort below every string) and an empty key (which this code never writes and which would
 * otherwise be one key for every row that has one).
 */
const carriesAKey = (filter: any): boolean => {
  if (!filter || typeof filter !== "object") return false;
  const keys = Object.keys(filter);
  if (keys.length !== 1 || keys[0] !== "dedupeKey") return false;
  const only = filter.dedupeKey;
  if (!only || typeof only !== "object") return false;
  const operators = Object.keys(only);
  return operators.length === 1 && operators[0] === "$gt" && only.$gt === "";
};

/**
 * Is this the key? Matched by shape, not by name: a hand-written createIndex names its index
 * differently from one built here, and the guard is the key and the filter, not the label.
 */
export const isOneUsePerKey = (index: any): boolean => {
  if (index?.unique !== true || !index?.key) return false;
  // A sparse index skips every document missing the field, which on a unique key means the
  // duplicates the guard exists to refuse are exactly the ones it stops seeing.
  if (index?.sparse === true) return false;
  const keyed = Object.keys(index.key);
  if (keyed.length !== 1 || keyed[0] !== "dedupeKey") return false;
  // Direction is not the column: `-1` is the same field in the other order.
  if (Math.abs(Number(index.key.dedupeKey)) !== 1) return false;
  return carriesAKey(index.partialFilterExpression);
};

/**
 * The collection's indexes, as the server reports them. A collection nothing has written yet has
 * none, and that is the empty list rather than a failure: the create below brings it into being.
 */
export const listCouponRedemptionIndexes = async (prisma: IndexClient): Promise<any[]> => {
  try {
    const answer: any = await prisma.$runCommandRaw({ listIndexes: COLLECTION });
    return answer?.cursor?.firstBatch ?? [];
  } catch (error) {
    const message = String((error as Error)?.message ?? error);
    if (/ns does not exist|NamespaceNotFound|Code: `26`/.test(message)) return [];
    throw new Error(
      `${COLLECTION} cannot be listed (${message}). The coupon redemption key is a unique index on this collection and this service will not serve without reading it. ` +
        (message.includes("Unknown tagged value")
          ? `This is the shape a partialFilterExpression naming $type produces: Prisma cannot read that reply. Drop that index (db.${COLLECTION}.dropIndex(<name>)) and start the service again - it builds the readable one.`
          : "Check the connection and the collection before starting the service."),
      { cause: error },
    );
  }
};

/**
 * Prisma returns an ObjectId in a raw reply as `{ $oid: "<hex>" }` and, for a projection that
 * reaches it another way, sometimes as the hex string itself. Anything else is refused rather
 * than guessed: the guess would delete the wrong row.
 */
const hexId = (value: any): string => {
  if (typeof value === "string" && value.length > 0) return value;
  if (value && typeof value === "object" && typeof value.$oid === "string") return value.$oid;
  throw new Error(
    `${COLLECTION}: cannot read an ObjectId out of ${JSON.stringify(value)}, so which row to remove is unknown. Nothing was removed.`,
  );
};

/**
 * Every key held by more than one row, oldest row first. The sort is in the database, before the
 * group, so "the oldest" is the server's ordering rather than this process's idea of it. The
 * tie-break is `{ createdAt, _id }`: `createdAt` first, and where two rows carry the same one to the
 * millisecond - which the undo of a cancellation can produce, because it re-creates the row with the
 * original timestamp (orders.ts) - the ObjectId, which is write order. Stated here because "keep the
 * oldest" is not a rule until it says what happens when two rows claim to be equally old.
 */
export const duplicateRedemptionKeys = async (
  prisma: IndexClient,
): Promise<Array<{ key: string; keepId: string; removeIds: string[] }>> => {
  const answer: any = await prisma.$runCommandRaw({
    aggregate: COLLECTION,
    pipeline: [
      { $match: { dedupeKey: { $gt: "" } } },
      { $sort: { createdAt: 1, _id: 1 } },
      { $group: { _id: "$dedupeKey", n: { $sum: 1 }, ids: { $push: "$_id" } } },
      { $match: { n: { $gt: 1 } } },
      { $sort: { _id: 1 } },
    ],
    cursor: {},
  });
  return (answer?.cursor?.firstBatch ?? []).map((group: any) => {
    const ids = (group?.ids ?? []).map(hexId);
    return {
      key: String(group?._id),
      keepId: ids[0],
      removeIds: ids.slice(1),
    };
  });
};

/**
 * Write the row into the archive before anything deletes it. The insert is answered with
 * `writeErrors` rather than a throw, and 11000 there means an earlier attempt archived this row
 * and died before the delete - the state this function exists to leave behind, so it is not a
 * failure. Any other refusal is: a row is never deleted without its record.
 */
const archiveRow = async (
  prisma: IndexClient,
  row: any,
  keptId: string,
): Promise<void> => {
  const reply: any = await prisma.$runCommandRaw({
    insert: COUPON_REDEMPTION_ARCHIVE,
    documents: [
      {
        _id: { $oid: row.id },
        keptId: { $oid: keptId },
        couponId: { $oid: row.couponId },
        userId: { $oid: row.userId },
        orderId: row.orderId ? { $oid: row.orderId } : null,
        dedupeKey: row.dedupeKey,
        // `$date`, not a JS Date and not an ISO string: Prisma serialises a JS Date in a raw
        // command as a string, and a row whose `createdAt` is a string is a row Prisma cannot
        // read (measured: P2023 "Failed to convert ... to 'DateTime'" on the next findMany). The
        // record is meant to be insertable back as it is, so the date is stored as a date.
        createdAt:
          row.createdAt instanceof Date ? { $date: row.createdAt.toISOString() } : null,
        removedAt: { $date: new Date().toISOString() },
        removedBy: COUPON_REDEMPTION_INDEX,
      },
    ],
  });
  const refused = (reply?.writeErrors ?? [])[0];
  if (!refused) return;
  if (Number(refused.code) === 11000) return;
  throw new Error(
    `${COUPON_REDEMPTION_ARCHIVE} refused the record of redemption ${row.id} (code ${refused.code}: ${refused.errmsg}), so it was not removed. Nothing was deleted for this row.`,
  );
};

/**
 * Step 1: leave one row per key, the oldest, and archive the rest. Returns what it found.
 *
 * A duplicate key is not a second use: the row carries no amount and no state, only the use it
 * names, so the copy removed here is a use that was counted twice and never spent. The buyer
 * keeps the discount either way - the order was charged with it - and the counter is left to
 * the reconcile, which recomputes it from the rows.
 */
export const collapseDuplicateRedemptionKeys = async (
  prisma: IndexClient,
  logger?: IndexLogger,
): Promise<{ groups: number; removed: number }> => {
  const groups = await duplicateRedemptionKeys(prisma);
  if (groups.length === 0) return { groups: 0, removed: 0 };

  const removeIds = groups.flatMap((group) => group.removeIds);
  const rows = await prisma.coupon_redemptions.findMany({
    where: { id: { in: removeIds } },
    select: { id: true, couponId: true, userId: true, orderId: true, dedupeKey: true, createdAt: true },
  });
  const rowById = new Map<string, any>((rows ?? []).map((row: any) => [String(row.id), row]));

  // Archive first, for every row, and only then delete: a process that dies between the two
  // leaves rows that are still duplicates and already recorded, which the next boot collapses
  // again. The other order would leave a row gone and unrecorded.
  for (const group of groups) {
    for (const id of group.removeIds) {
      const row = rowById.get(id);
      // Another instance collapsed this key between the aggregate and this read. Its archive
      // record is the one that counts, and the delete below removes nothing.
      if (!row) continue;
      await archiveRow(prisma, row, group.keepId);
    }
  }

  let removed = 0;
  const removedByCoupon = new Map<string, number>();
  const affectedBuyers = new Set<string>();
  for (const group of groups) {
    for (const id of group.removeIds) {
      const gone = await prisma.coupon_redemptions.deleteMany({ where: { id } });
      const count = Number(gone?.count ?? 0);
      if (count > 0) {
        removed += 1;
        const row = rowById.get(id);
        if (row) {
          const couponId = String(row.couponId);
          removedByCoupon.set(couponId, (removedByCoupon.get(couponId) ?? 0) + 1);
          affectedBuyers.add(`${couponId}|${String(row.userId)}`);
        }
      }
    }
    logger?.info(
      `coupon_redemptions: key ${group.key} was held by ${group.removeIds.length + 1} rows; kept ${group.keepId} and removed ${group.removeIds.join(", ")}, each archived in ${COUPON_REDEMPTION_ARCHIVE}.`,
    );
  }

  // The rows are gone; the counter that counted them is not. Lowering it here, in the same pass,
  // is the difference between a code that can be used again now and one that keeps refusing a
  // legitimate buyer for up to an hour with nothing on screen to say why. Same pass, not the same
  // operation: each row went by its own deleteMany above, and each affected coupon is lowered
  // below with a compare-and-set on the value that was read.
  for (const couponId of removedByCoupon.keys()) {
    await lowerUsedCountToRows(prisma, couponId, logger);
  }

  if (affectedBuyers.size > 0) {
    const named = [...affectedBuyers].slice(0, 5).map((pair) => {
      const [couponId, userId] = pair.split("|");
      return `coupon ${couponId} / buyer ${userId}`;
    });
    logger?.warning(
      `coupon_user_usage: ${affectedBuyers.size} buyer allowance row(s) were seeded from a count that included the rows removed here, and nothing reconciles them (${named.join(", ")}${affectedBuyers.size > named.length ? ", ..." : ""}). ` +
        `They are left alone on purpose: count is capped by the conditional increment at admission (coupon-claim.ts takeUserUse), not a row count, so lowering it by the rows removed could hand back a use the buyer never had. ` +
        `A buyer whose allowance sits at their limit stays refused at admission until that row is lowered by hand.`,
    );
  }

  return { groups: groups.length, removed };
};

/**
 * Bring one coupon's counter down to the rows that are left.
 *
 * `usedCount` is a row count by construction: every writer moves it one per redemption row, and the
 * hourly reconcile defines it as the row count written back (coupon-usage-reconcile.ts). Removing
 * rows without moving it leaves the counter high, and `couponLimitRefusal` refuses when
 * usedCount + held >= maxUses, so a code at its cap keeps refusing a legitimate buyer for as long as
 * the drift lasts. The reconcile does not close that window: it runs hourly, rewrites at most 50
 * coupons a run, and cannot write a coupon whose row has no counter at all.
 *
 * It only ever lowers, and only to the number of rows the coupon has now, conditional on the value
 * it read. Never raising is the point: a counter that is low lets a code past its cap, which is the
 * direction that gives a discount away, and drift in that direction is the reconcile's to fix, not
 * this pass's. A coupon whose row has no `usedCount` is named and left alone, because writing one
 * would invent a count that no writer ever took.
 *
 * A process that dies between the last delete and this write leaves the counter high, and no later
 * boot repairs it: ensureCouponRedemptionIndex returns as soon as it finds the index, so the
 * collapse never runs again on that collection. The repair is the hourly reconcile's, which is the
 * wait this pass exists to avoid. The window is narrow - the deletes have committed and this is a
 * few round trips later - but it is a window, and it fails in the safe direction: the code refuses
 * a buyer it should admit, rather than admitting one it should not.
 */
const lowerUsedCountToRows = async (
  prisma: IndexClient,
  couponId: string,
  logger?: IndexLogger,
): Promise<"lowered" | "unchanged" | "skipped"> => {
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    const coupon = await prisma.discount_codes.findUnique({
      where: { id: couponId },
      select: { usedCount: true, discountCode: true },
    });
    if (!coupon) {
      logger?.warning(
        `coupon_redemptions: coupon ${couponId} no longer exists, so the rows removed for it are counted by nothing and there is no counter to lower.`,
      );
      return "skipped";
    }
    const stored = coupon.usedCount;
    if (typeof stored !== "number") {
      logger?.warning(
        `coupon_redemptions: coupon ${couponId} (${coupon.discountCode}) has no usedCount, so there is no number to lower. Left alone: scripts/backfill-legacy-defaults.mjs is the fix for a row that never had one.`,
      );
      return "skipped";
    }
    const rows = Number(await prisma.coupon_redemptions.count({ where: { couponId } }));
    if (rows >= stored) {
      if (rows > stored) {
        logger?.warning(
          `coupon_redemptions: coupon ${couponId} (${coupon.discountCode}) counts ${rows} rows but stores usedCount ${stored}. This pass only lowers a counter, so it is left alone; the hourly reconcile raises it.`,
        );
      }
      return rows === stored ? "unchanged" : "skipped";
    }
    const written = await prisma.discount_codes.updateMany({
      where: { id: couponId, usedCount: stored },
      data: { usedCount: rows },
    });
    if (Number(written?.count ?? 0) === 1) {
      logger?.warning(
        `coupon_redemptions: coupon ${couponId} (${coupon.discountCode}) stored usedCount ${stored}, rows now ${rows}: set to ${rows} so the code does not keep refusing buyers for a use that was never spent.`,
      );
      return "lowered";
    }
    // A writer moved the counter between the read and the write. Read it again and recount, so the
    // next comparison is made against the value that is there now.
  }
  logger?.warning(
    `coupon_redemptions: coupon ${couponId} changed while its counter was being lowered, ${ATTEMPTS} times. Left as it is; the hourly reconcile corrects it.`,
  );
  return "skipped";
};

const isDuplicateKeyError = (error: unknown): boolean =>
  /E11000|DuplicateKey/i.test(String((error as Error)?.message ?? error));

/**
 * The server's own words, cut down to the part an operator can use. Prisma wraps a raw command
 * failure in several lines and an index-build id; what matters is the key it refused on.
 */
const refusalDetail = (error: unknown): string => {
  const message = String((error as Error)?.message ?? error).replace(/\s+/g, " ").trim();
  const key = /dup key: (\{[^}]*\})/.exec(message);
  if (key) return key[1];
  return message.length > 240 ? `${message.slice(0, 240)}...` : message;
};

const ATTEMPTS = 3;

/**
 * Make sure the key exists, building it if it does not. Idempotent: a collection that already
 * carries the key answers without a write, so every boot after the first does nothing.
 *
 * The retry is for a live writer, not for a flaky server. During a rolling deploy the previous
 * instance is still completing orders while this one boots, and a duplicate that lands between
 * the collapse and the build fails the build with E11000. Collapsing again is the same rule as
 * before, applied to the row that arrived; a build that keeps failing is refused rather than
 * retried for ever, because the service that would serve without the key is the one thing worse
 * than a service that does not start.
 *
 * How wide that window is, stated honestly, because it is the number that decides whether this can
 * stop a boot: it is not one round trip. The collapse is an aggregate, a read of the rows it named,
 * one archive insert and one delete per removed row, so 2 + 2N round trips for N removed rows, and
 * then the createIndexes call. Ten duplicate rows is twenty-two round trips, which is seconds
 * rather than milliseconds, and it happens three times if the first build is refused. So on a busy
 * collection a writer that keeps producing the same key can exhaust the attempts and the service
 * will not start. That is a deploy decision, not a bug in the retry: stop the previous instance
 * first, and the window closes because nothing is writing while it builds.
 */
export const ensureCouponRedemptionIndex = async (
  prisma: IndexClient,
  logger?: IndexLogger,
): Promise<{ state: "present" | "created"; name: string; groups: number; removed: number }> => {
  const existing = await listCouponRedemptionIndexes(prisma);
  const found = existing.find(isOneUsePerKey);
  if (found) {
    return { state: "present", name: String(found.name ?? ""), groups: 0, removed: 0 };
  }

  const named = existing.find((index) => String(index?.name ?? "") === COUPON_REDEMPTION_INDEX);
  if (named) {
    throw new Error(
      `${COLLECTION} carries an index named ${COUPON_REDEMPTION_INDEX} that is not a unique partial key on dedupeKey (key ${JSON.stringify(named.key)}, unique ${named.unique === true}, filter ${JSON.stringify(named.partialFilterExpression ?? null)}). ` +
        `This service will not treat an index it did not build as the guard: drop it and start again, and the boot builds the one the row settled on.`,
    );
  }

  let groups = 0;
  let removed = 0;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    const collapsed = await collapseDuplicateRedemptionKeys(prisma, logger);
    groups += collapsed.groups;
    removed += collapsed.removed;

    try {
      await prisma.$runCommandRaw({
        createIndexes: COLLECTION,
        indexes: [
          {
            key: { dedupeKey: 1 },
            name: COUPON_REDEMPTION_INDEX,
            unique: true,
            partialFilterExpression: couponRedemptionKeyFilter(),
          },
        ],
      });
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
      if (attempt === ATTEMPTS) {
        throw new Error(
          `${COUPON_REDEMPTION_INDEX} could not be built: a key was held by more than one redemption row on every one of ${ATTEMPTS} attempts, so a writer kept landing duplicates while the collection was being cleaned up. ` +
            `The service does not serve without the key: stop the writers that are completing orders and start this one, and it builds the index on the way up. (${refusalDetail(error)})`,
          { cause: error },
        );
      }
      logger?.warning(
        `coupon_redemptions: a duplicate key landed between the cleanup and the index build; collapsing again (attempt ${attempt} of ${ATTEMPTS}).`,
      );
      continue;
    }

    // The reply said ok; the collection says whether it is there. A create that silently did
    // nothing must not read as a deploy that built the guard.
    const after = await listCouponRedemptionIndexes(prisma);
    const built = after.find((index) => String(index?.name ?? "") === COUPON_REDEMPTION_INDEX);
    if (!built) {
      throw new Error(
        `createIndexes answered without an error but ${COUPON_REDEMPTION_INDEX} is not on ${COLLECTION}. Check the server log before serving: the coupon redemption key is not there.`,
      );
    }
    if (!isOneUsePerKey(built)) {
      throw new Error(
        `${COUPON_REDEMPTION_INDEX} is on ${COLLECTION} but is not a unique partial key on dedupeKey (key ${JSON.stringify(built.key)}, unique ${String(built.unique)}, filter ${JSON.stringify(built.partialFilterExpression)}), so it refuses nothing.`,
      );
    }
    return { state: "created", name: COUPON_REDEMPTION_INDEX, groups, removed };
  }

  // The loop returns or throws on every path; this is for the compiler.
  throw new Error(`${COUPON_REDEMPTION_INDEX} was not built.`);
};
