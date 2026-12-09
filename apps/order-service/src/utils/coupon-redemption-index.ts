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
// Both select exactly the rows that carry a key - every key this code writes starts with `o:` or
// `s:`, so it is a non-empty string - and `$type` is the one that cannot be used, measured
// against a real server: Prisma reads a `$`-prefixed key in a raw reply as a tagged value, so
// `listIndexes` throws "Unknown tagged value" on a collection carrying an index whose filter
// names `$type`. A boot step that cannot read the collection it is about to build on is worse
// than no step, and withdrawal-reference-index.ts:41-53 already made the same measurement for
// the same reason.
//
// What this does not do. It leaves rows with no key alone: the fact those rows encode was never
// stored, they cannot block the build, and the count correction they need is a person's, not a
// boot step's. It does not touch `discount_codes.usedCount`, which the usage reconcile
// recomputes from the rows (coupon-usage-reconcile.ts:125): a decrement here would be undone on
// that job's next pass and would only make the counter and the rows disagree in between.
type IndexClient = {
  $runCommandRaw: (command: any) => PromiseLike<any>;
  coupon_redemptions: {
    findMany: (args: any) => PromiseLike<any[]>;
    deleteMany: (args: any) => PromiseLike<any>;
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
 * group, so "the oldest" is the server's ordering rather than this process's idea of it: a
 * transaction that writes two rows can give them the same `createdAt` to the millisecond, and
 * the ObjectId tie-break is write order.
 */
export const duplicateRedemptionKeys = async (
  prisma: IndexClient,
): Promise<Array<{ key: string; keepId: string; removeIds: string[] }>> => {
  const answer: any = await prisma.$runCommandRaw({
    aggregate: COLLECTION,
    pipeline: [
      { $match: { dedupeKey: { $type: "string" } } },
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
  for (const group of groups) {
    for (const id of group.removeIds) {
      const gone = await prisma.coupon_redemptions.deleteMany({ where: { id } });
      const count = Number(gone?.count ?? 0);
      if (count > 0) removed += 1;
    }
    logger?.info(
      `coupon_redemptions: key ${group.key} was held by ${group.removeIds.length + 1} rows; kept ${group.keepId} and removed ${group.removeIds.join(", ")}, each archived in ${COUPON_REDEMPTION_ARCHIVE}.`,
    );
  }
  return { groups: groups.length, removed };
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
