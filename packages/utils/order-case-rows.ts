// One way to read `order_cases` and `order_items` by `orderId`, for a column that holds two
// types.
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
 * Named for the column that needed it first, and the shape is the same for every
 * `@db.ObjectId` column on this table: `shopId` holds those two types as well, so the
 * waiting read below matches it with this rather than spelling a second copy.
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

/**
 * The same match for many orders at once: every id in both of the types the column holds.
 *
 * The `$oid` arm is emitted **only for ids that are 24-character hex**, because the pipeline
 * rejects a malformed ObjectId with an error rather than matching nothing (`orderIdEitherType`
 * documents that boundary). A single-id read can afford to fail closed on a bad id; a drain that
 * reads cases for a whole session's orders cannot, because one bad id would take the read with
 * it and the money would stay where it is. A non-hex string cannot be an ObjectId, so the arm
 * left out could never have matched anything: dropping it loses no row and removes the throw.
 */
const BULK_OBJECT_ID_HEX = /^[0-9a-fA-F]{24}$/;
export const orderIdsEitherType = (orderIds: readonly string[]) => ({
  $in: orderIds.flatMap((id) => (BULK_OBJECT_ID_HEX.test(id) ? [{ $oid: id }, id] : [id])),
});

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

/** Anything with `order_items.aggregateRaw`: the module client, or a transaction client. */
export type OrderItemRowsClient = {
  order_items: { aggregateRaw: (args: any) => PromiseLike<unknown> };
};

/**
 * Every line of an order, whichever type its `orderId` holds.
 *
 * The same column shape as `order_cases.orderId` and the same two types: `order_items.orderId`
 * is `@db.ObjectId`, so a typed filter answers nothing for a row that was written with a plain
 * string. A miss here is not a stricter guard, it is a permissive one - the case decision prices
 * a refund from these lines, so no lines reads as an order worth nothing, and a full refund on an
 * order that has lines is refused with "nothing left to refund".
 *
 * Four fields, because those are the four the decision prices from; a line's options and its
 * personalisation are not money. Rows come back with `id` set from `_id` and BSON values parsed,
 * the shape `readOrderCases` answers.
 */
export const readOrderItemsEitherType = async (
  client: OrderItemRowsClient,
  orderId: string,
): Promise<Array<{ id: string; productId: string; quantity: number; price: number }>> => {
  const answer = await client.order_items.aggregateRaw({
    pipeline: [
      { $match: { orderId: orderIdEitherType(orderId) } },
      { $project: { _id: 1, productId: 1, quantity: 1, price: 1 } },
    ],
  });
  // No line at all is the ordinary answer for an order that never had one, and the engine may
  // render an empty result as null rather than []. Any other non-list reply is a failed read,
  // and reading that as "no lines" is the miss this reader exists to stop.
  if (answer === null || answer === undefined) return [];
  if (!Array.isArray(answer)) {
    throw new Error(`order items for order ${orderId}: the database reply was not a list of rows`);
  }
  return answer.map((row) => {
    const parsed = parseMongoValue(row) as Record<string, any>;
    return {
      id: String(parsed?._id ?? ""),
      productId: String(parsed?.productId ?? ""),
      quantity: Number(parsed?.quantity ?? 0),
      price: Number(parsed?.price ?? 0),
    };
  });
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
export const readOrderCases = async (
  client: CaseRowsClient,
  orderId: string,
  counter?: CaseRowMatchCounter,
): Promise<Record<string, any>[]> => {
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
  countStringKeyedRows(answer as Record<string, any>[], counter);
  return answer.map((row) => {
    const parsed = parseMongoValue(row) as Record<string, any>;
    if (parsed && parsed._id !== undefined && parsed.id === undefined) parsed.id = parsed._id;
    return parsed;
  });
};

/**
 * Every case on any of these orders, whichever type each row's `orderId` holds.
 *
 * The bulk form of `readOrderCases`, for the readers that price a whole session or a whole page
 * at once. It exists for the same reason: a typed `orderId: { in: ids }` answers nothing for a
 * row that holds a plain string, and every caller of this one treats a miss as "this order has no
 * case", which is the permissive direction. `$project` is optional because two of the three
 * callers want three fields and one wants the row whole.
 *
 * Rows come back with `id` set from `_id` and their BSON values parsed, exactly as
 * `readOrderCases` answers them; the order of the reply is not promised, so a caller that needs
 * an order sorts for itself with `newestOpenedCaseFirst` or `newestDecidedCaseFirst`, by name,
 * rather than with a comparator written at the call site.
 */
export const readOrderCasesForOrders = async (
  client: CaseRowsClient,
  orderIds: readonly string[],
  project?: Record<string, unknown>,
  counter?: CaseRowMatchCounter,
): Promise<Record<string, any>[]> => {
  if (orderIds.length === 0) return [];
  const pipeline: unknown[] = [{ $match: { orderId: orderIdsEitherType(orderIds) } }];
  if (project) pipeline.push({ $project: project });
  const answer = await client.order_cases.aggregateRaw({ pipeline });
  if (answer === null || answer === undefined) return [];
  if (!Array.isArray(answer)) {
    throw new Error(`order cases for ${orderIds.length} order(s): the database reply was not a list of rows`);
  }
  countStringKeyedRows(answer as Record<string, any>[], counter);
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

/**
 * How many waiting cases a caller can act on: one, and the second that proves it is not one.
 *
 * At most one case on an order is open or awaiting_seller - that is what makes a second ask
 * impossible while one is - so a third row would change no answer, only the cost of reading
 * it. The read below stops at two, and a reply that carries more is a failed read rather than
 * a longer list.
 */
const WAITING_CASE_LIMIT = 2;

/** An ObjectId in the only form the typed client accepts for an `@db.ObjectId` id. */
const OBJECT_ID_HEX = /^[0-9a-fA-F]{24}$/;

/**
 * The id a projected row carries, in one of the two shapes the driver answers with: `{ $oid }`
 * or a bare string.
 *
 * **Validated, not coerced.** The callers hand this value to a typed `where: { id }`, so it has
 * to be something that client can consume - a 24-character hex string, which is the only string
 * form Prisma accepts for an `@db.ObjectId` id. `String()` on whatever arrived would turn a
 * number, a boolean, a nested wrapper, an array or a plain object into a candidate: the row
 * would count as a waiting case and the update that follows would be handed an id the client
 * refuses, or one that quietly matches nothing. A value that is not an ObjectId string is a
 * failed read, not a row.
 */
export const caseIdFromProjectedRow = (row: unknown, orderId: string): string => {
  const raw = typeof row === "object" && row !== null ? (row as { _id?: unknown })._id : undefined;
  const value =
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as { $oid?: unknown }).$oid
      : raw;
  if (typeof value !== "string" || !OBJECT_ID_HEX.test(value)) {
    throw new Error(
      `order cases for order ${orderId}: a row's id is not an ObjectId the typed client can use`,
    );
  }
  return value;
};

/**
 * The cases on one order waiting for this shop's seller to answer, as ids, at most two.
 *
 * This is a question with a fixed shape, not a slice of the order's history, so it is asked as
 * one: the match is in the pipeline - both id columns in both types they can hold, this shop,
 * `awaiting_seller`, no decision stamp - and the pipeline stops at the two candidates the
 * callers can act on. Filtering a whole order's cases in the caller would read every row the
 * order ever had to answer a question about at most one of them, and would put the conditions
 * somewhere a reader of the query cannot see them.
 *
 * A null stamp and an absent one are both undecided. On the raw pipeline `{decidedAt: null}`
 * matches a null field and a missing one, which is the same pair `unset()` spells for the
 * typed client; the two arms are the same rule, not a widened one.
 *
 * **The reply is validated, because a zero here is a permission.** The seller-answer route
 * records an answer when nothing is waiting, so an unreadable reply read as empty is an answer
 * recorded on a case that was waiting for it. A reply that is not a list, a row whose id does
 * not resolve, and more rows than the limit are each a failed read. This deliberately does not
 * inherit `readOrderCases`' null-is-empty arm: that reader's callers read empty as "this order
 * has no case", and here empty means "record the answer".
 */
export const readWaitingCaseIds = async (
  client: CaseRowsClient,
  orderId: string,
  shopId: string,
): Promise<string[]> => {
  const answer = await client.order_cases.aggregateRaw({
    pipeline: [
      {
        $match: {
          orderId: orderIdEitherType(orderId),
          shopId: orderIdEitherType(shopId),
          status: "awaiting_seller",
          decidedAt: null,
        },
      },
      { $sort: { _id: -1 } },
      { $limit: WAITING_CASE_LIMIT },
      { $project: { _id: 1 } },
    ],
  });
  if (!Array.isArray(answer)) {
    throw new Error(`order cases for order ${orderId}: the database reply was not a list of rows`);
  }
  if (answer.length > WAITING_CASE_LIMIT) {
    throw new Error(
      `order cases for order ${orderId}: the database answered ${answer.length} rows for a read limited to ${WAITING_CASE_LIMIT}`,
    );
  }
  return answer.map((row) => caseIdFromProjectedRow(row, orderId));
};

/**
 * A tally of matched rows whose `orderId` holds a plain string.
 *
 * A caller that wants to know how often the string-keyed population shows up passes one of
 * these in; the accessor stays pure and imports nothing, which is what lets it be tested
 * without a harness. What it measures is **how often a string row is matched** - the
 * population - and not how often one of those rows decided a hold, because that is a fact
 * about what the caller did with the row afterwards and a counter cannot see it. Read the
 * number as the input to that question, not as its answer.
 */
export type CaseRowMatchCounter = { stringKeyed: number };

/** Count the string-keyed rows in a matched set, when the caller asked for a count. */
export const countStringKeyedRows = (
  rows: readonly Record<string, any>[],
  counter?: CaseRowMatchCounter,
): void => {
  if (!counter) return;
  // Counted on the engine's own encoding, before `parseMongoValue` runs. That is not a detail:
  // the parser decodes `{ $oid }` into a string, so after it every row's `orderId` is a string
  // and a count taken there would answer "all of them" whatever the column holds.
  for (const row of rows) if (typeof row?.orderId === "string") counter.stringKeyed += 1;
};

const fieldMillis = (row: Record<string, any> | null | undefined, field: string): number | null => {
  const value = row?.[field];
  if (value === null || value === undefined) return null;
  const millis = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isNaN(millis) ? null : millis;
};

const newestFirst = (left: number | null, right: number | null): number => {
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return right - left;
};

const idDescending = (a: Record<string, any>, b: Record<string, any>): number =>
  String(b?._id ?? b?.id ?? "").localeCompare(String(a?._id ?? a?.id ?? ""));

/**
 * Newest-opened first: `openedAt` descending, then `_id` descending.
 *
 * One of two named comparators rather than one that takes a key. The call site names the
 * ordering it wants, so a site that means "the case the seller is looking at" and a site that
 * means "the case the refund evidence is on" cannot be swapped by a mistyped string: a wrong
 * key would sort stably and plausibly, and on a money read that is a wrong answer with no red.
 */
export const newestOpenedCaseFirst = (a: Record<string, any>, b: Record<string, any>): number => {
  const byOpened = newestFirst(fieldMillis(a, "openedAt"), fieldMillis(b, "openedAt"));
  return byOpened !== 0 ? byOpened : idDescending(a, b);
};

/**
 * Newest-decided first: `decidedAt` descending, then `openedAt` descending, then `_id`
 * descending.
 *
 * The three-key ordering, which is what the reads it replaces asked the database for. The
 * middle key is not decoration: two cases decided in the same millisecond are told apart by
 * when they opened, and only then by creation order.
 */
export const newestDecidedCaseFirst = (a: Record<string, any>, b: Record<string, any>): number => {
  const byDecided = newestFirst(fieldMillis(a, "decidedAt"), fieldMillis(b, "decidedAt"));
  if (byDecided !== 0) return byDecided;
  const byOpened = newestFirst(fieldMillis(a, "openedAt"), fieldMillis(b, "openedAt"));
  return byOpened !== 0 ? byOpened : idDescending(a, b);
};
