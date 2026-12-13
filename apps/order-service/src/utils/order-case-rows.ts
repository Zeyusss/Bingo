// One way to read `order_cases` by `orderId`, for a column that holds two types.
//
// `order_cases.orderId` is declared `@db.ObjectId`, so Prisma casts a filter value to an
// ObjectId and a row holding a plain string can never match it. Six live rows hold a string,
// and they are six of the buyer's own live orders. Every read below decides something about
// money, and a miss on these reads does not make a guard stricter - it makes it permissive:
// a release that counts zero holding cases pays out, a close that sees no other holding case
// pools a refunded figure, an order that reads as never cased is drained and closed.
//
// So the match lives here, once, and it is `$in: [{ $oid }, string]`: two exact forms of one
// id. Prisma cannot express that against an `@db.ObjectId` field, which is why this is an
// `aggregateRaw` pipeline and why the reply needs parsing - and why the parsing is here too,
// once, rather than at each site. A hand-written `$date` parse at a money read is the same
// defect class as the string id: nothing throws, the answer is just wrong.
/** Anything with `order_cases.aggregateRaw`: the module client, or a transaction client. */
export type CaseRowsClient = {
  // The argument type is Prisma's own generated `aggregateRaw` args, which this module cannot
  // name without depending on the generated client; `any` here is the boundary between them,
  // not a loosened check on the pipeline this module builds. `PromiseLike` rather than
  // `Promise`: a Prisma client returns a PrismaPromise, which is thenable but is not a Promise
  // subclass, and a transaction client returns the same.
  order_cases: { aggregateRaw: (args: any) => PromiseLike<unknown> };
};

/**
 * The `orderId` match, in both types the column can hold.
 *
 * Exported because it is the one line that must never drift: a copy of it that spells only
 * `{ $oid }` is a filter that answers "no case" about a case that exists.
 *
 * **This shape only works on the raw path.** `{ $in: [{ $oid: ... }, ...] }` is Extended JSON,
 * which the server reads in a `$runCommandRaw` pipeline - `aggregateRaw` here - and it returns
 * the row for either type. Through the node driver's own `aggregate()` the server answers
 * `cannot nest $ under $in`, because there `{ $oid }` is an ordinary subdocument rather than a
 * literal. A caller who copies this shape into a driver aggregate gets an error that has
 * nothing to do with the data, so this module uses the raw path and every caller goes through
 * it rather than building its own.
 *
 * A non-hex id in the `$oid` position makes the read throw (`Malformed ObjectID`), which is
 * fail-closed but is the boundary of what the data guard proves: `check-objectid-columns.mjs`
 * checks that a value's *type* is wrong, not that a string is hex-valid, so a 24-character
 * non-hex string passes that guard and then throws here.
 */
export const orderIdEitherType = (orderId: string) => ({ $in: [{ $oid: orderId }, orderId] });

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * One BSON value back into the shape a Prisma read would have returned.
 *
 * The pipeline hands back the database's own encoding: `{ $oid }` for an id, `{ $date }` for
 * a timestamp, `{ $numberLong }` and friends for numbers. Callers compare ids, sort by dates
 * and add up minor units, so each of those has to come back as the JS value it stands for.
 *
 * An encoding this does not know is a **failed read, not a value**: a BSON wrapper we cannot
 * decode is thrown rather than passed through, because passing it through is the silent
 * version of the defect this module exists to remove - a `{ $timestamp }` compared with `>`
 * against a date answers false, and a `{ $numberLong }` added to a total answers NaN, with
 * nothing thrown and a wrong answer either way. A caller that wants a shape we do not decode
 * has to come here and add it.
 */
export const parseMongoValue = (value: unknown): unknown => {
  // A Date has no enumerable keys, so the object branch below would turn it into `{}` - the
  // one input that quietly loses the value it stands for, and it is the value these readers
  // sort and compare on.
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return value.map(parseMongoValue);
  if (!isPlainObject(value)) return value;
  const keys = Object.keys(value);
  if (keys.length === 1) {
    const [key] = keys;
    const inner = value[key];
    if (key === "$oid" && typeof inner === "string") return inner;
    if (key === "$date") {
      const date =
        typeof inner === "string"
          ? new Date(inner)
          : isPlainObject(inner) && typeof inner.$numberLong === "string"
            ? new Date(Number(inner.$numberLong))
            : typeof inner === "number"
              ? new Date(inner)
              : null;
      // An unparseable date is not a date: every comparison against Invalid Date is false,
      // which is the silent wrong answer this file exists to remove.
      if (date === null || Number.isNaN(date.getTime())) {
        throw new Error(`order case row: unreadable $date ${JSON.stringify(inner)}`);
      }
      return date;
    }
    if ((key === "$numberLong" || key === "$numberInt" || key === "$numberDouble" || key === "$numberDecimal") && typeof inner === "string") {
      return Number(inner);
    }
    if (key === "$regularExpression" && isPlainObject(inner)) {
      const { pattern, options } = inner as { pattern?: unknown; options?: unknown };
      if (typeof pattern === "string") return new RegExp(pattern, typeof options === "string" ? options : "");
    }
    // Any other single-key `$` wrapper is a BSON value this parser cannot decode. Throwing
    // here fails the read, which every caller treats as a failed read; returning the wrapper
    // would hand a caller something it will compare as if it were the value.
    if (key.startsWith("$")) {
      throw new Error(`order case row: unmodelled BSON value ${key}; add it to parseMongoValue before reading it`);
    }
  }
  const parsed: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) parsed[key] = parseMongoValue(inner);
  return parsed;
};

/**
 * Every case on an order, whichever type its `orderId` holds, newest first.
 *
 * Whole rows, with no `$project`: the callers here ask different questions of different
 * fields, and a narrowed projection would be a second place where the answer can be wrong.
 * The client is a parameter rather than the module client on purpose, and it is not a style
 * choice: several of these reads decide inside a transaction - the case close, the settle,
 * the hand-payout release - and a read that went outside the snapshot it is deciding on
 * would be a defect no test would catch, because both reads answer something plausible.
 * A caller inside a transaction passes `tx`; a caller outside passes the module client.
 */
export const readOrderCases = async (client: CaseRowsClient, orderId: string): Promise<Record<string, any>[]> => {
  const answer = await client.order_cases.aggregateRaw({
    pipeline: [{ $match: { orderId: orderIdEitherType(orderId) } }, { $sort: { _id: -1 } }],
  });
  // No case at all is the ordinary answer for most orders, and the engine may render an
  // empty result as null rather than []. Any other non-list reply is a failed read, and
  // reading that as "no case" is exactly the miss this module exists to stop.
  if (answer === null || answer === undefined) return [];
  if (!Array.isArray(answer)) {
    throw new Error(`order cases for order ${orderId}: the database reply was not a list of rows`);
  }
  return answer.map((row) => {
    const parsed = parseMongoValue(row) as Record<string, any>;
    if (parsed && parsed._id !== undefined && parsed.id === undefined) parsed.id = parsed._id;
    return parsed;
  });
};

/**
 * How many of an order's cases satisfy the caller's own predicate.
 *
 * The predicate stays at the call site because the differences between these reads are
 * deliberate and load-bearing: one asks about the status half only, one about a settled
 * marker, one about the reservation statuses. What is shared is the match and the parse,
 * which are the two things that must not differ.
 */
export const countOrderCasesWhere = async (
  client: CaseRowsClient,
  orderId: string,
  predicate: (row: Record<string, any>) => boolean,
): Promise<number> => {
  const rows = await readOrderCases(client, orderId);
  return rows.filter(predicate).length;
};

/**
 * An order's decided cases, whichever type its `orderId` holds.
 *
 * Decided rows are what a cancel, a reinstatement and a release read, and a miss on them is
 * permissive in each: the cancel is allowed, the reinstatement finds nothing to re-price, the
 * release skips the order as having no decided case. What "decided" means differs by caller -
 * one asks for any row with a `decidedAt`, the other only the statuses its own table calls
 * decided - so the predicate stays at the call site and the match and the parse do not.
 */
export const readDecidedCases = async (
  client: CaseRowsClient,
  orderId: string,
  isDecided: (row: Record<string, any>) => boolean,
): Promise<Record<string, any>[]> => {
  const rows = await readOrderCases(client, orderId);
  // Ordered by the decision, not by the row. The two typed reads this replaced asked the
  // database for `decidedAt: desc`, and a caller that takes the first row is naming a case:
  // the reinstatement re-prices it, the cancel puts it in a refusal. `_id` order is creation
  // order, and those differ on an order holding two decided rows - each help request opens its
  // own row, and the second can be decided before the first. Sorted here, after the predicate,
  // so this is a fact about decided rows rather than about the fetch.
  return rows.filter(isDecided).sort((a, b) => {
    const left = decidedAtMillis(a);
    const right = decidedAtMillis(b);
    if (left !== right) {
      if (left === null) return 1;
      if (right === null) return -1;
      return right - left;
    }
    // Same millisecond: `_id` descending, the newest-created row first. Ids are compared as
    // strings because that is how they sort in the pipeline this replaced.
    return String(b._id ?? b.id ?? "").localeCompare(String(a._id ?? a.id ?? ""));
  });
};

/** `decidedAt` as a comparable number, or `null` when the row does not carry one. */
const decidedAtMillis = (row: Record<string, any>): number | null => {
  const value = row.decidedAt;
  if (value === null || value === undefined) return null;
  const millis = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isNaN(millis) ? null : millis;
};
