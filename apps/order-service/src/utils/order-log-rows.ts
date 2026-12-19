// One way to read an order's log, for a column that holds two types.
//
// `order_events.orderId` is declared `@db.ObjectId`, so Prisma casts a filter value to an
// ObjectId and a row holding a plain string can never match it. Live orders have their log
// under both types: a copy of the same events under each, and on some orders the newest fact
// exists only under the string. A typed read sees the ObjectId half and answers as if that
// were the whole history - and every answer built from it is a decision about money, so a
// miss here does not make a guard stricter, it makes it permissive. The fold's `seq` is the
// number the next append takes: read the log short and the writer takes a number the log
// already holds, which nothing in the database refuses.
//
// So the match lives here, once, and it is the `orderIdEitherType` shape this repository
// already proved on `order_cases`: two exact forms of one id, on the raw path, because
// Prisma cannot express `$in: [{ $oid }, string]` against an `@db.ObjectId` field. The parse
// comes from the same module for the same reason - a hand-written `$date` decode at a money
// read is the same defect class as the string id, where nothing throws and the answer is
// just wrong.
import { orderIdEitherType, parseMongoValue } from "./order-case-rows";

/** Anything with `order_events.aggregateRaw`: the module client, or a transaction client. */
export type OrderLogRowsClient = {
  // Prisma's own generated `aggregateRaw` args cannot be named here without depending on the
  // generated client; `any` is the boundary between the two, not a loosened check on the
  // pipeline this module builds. `PromiseLike` rather than `Promise` for the same reason as
  // the case reader: a Prisma client returns a PrismaPromise, which is thenable but is not a
  // Promise subclass, and a transaction client returns the same.
  order_events: { aggregateRaw: (args: any) => PromiseLike<unknown> };
};

/** One event row as the database returned it, with every BSON value decoded. */
export type OrderLogRow = Record<string, any>;

/**
 * The `orderId` match, in both types the column can hold, for one id or a page of them.
 *
 * Built out of `orderIdEitherType` rather than spelled again: that line is the one that must
 * never drift, and a copy of it that names only `{ $oid }` is a filter that answers "no
 * history" about an order that has one.
 *
 * A non-hex id in the `$oid` position makes the read throw, which is fail-closed and is the
 * boundary of what the data guard proves (`check-objectid-columns.mjs` checks a value's type,
 * not that a string is hex).
 */
export const orderLogMatch = (orderIds: string | string[]) => {
  const ids = Array.isArray(orderIds) ? orderIds : [orderIds];
  return { $in: ids.flatMap((id) => orderIdEitherType(id).$in) };
};

/** Whether the database stored this row's `orderId` as an ObjectId or as a plain string. */
const keyTypeOf = (raw: unknown): "oid" | "string" => {
  const orderId = (raw as Record<string, any> | null)?.orderId;
  return orderId && typeof orderId === "object" && typeof orderId.$oid === "string" ? "oid" : "string";
};

/**
 * One row per fact: copies under the other id type collapse, and two facts at one `seq` throw.
 *
 * Two things are true of this data at once, and they need different answers.
 *
 * A fact stored twice, once under each id type, is one event: `idempotencyKey` is the schema's
 * one unique column on this table, so the same key is the same fact, and the ObjectId copy is the
 * one a typed write makes - that copy is kept.
 *
 * A `seq` held by an ObjectId row and by a string row under two different keys is the shape the
 * live rows actually have: the log written once as strings, then written again as ObjectIds with
 * a suffix on the key, minutes later. That is one fact stored twice too, and the ObjectId copy is
 * the one the writer maintains - so at a shared `seq` the ObjectId rows stand and the string row
 * is its shadow. A `seq` held ONLY by string rows is the other case entirely: a fact the typed
 * read cannot see, which is the miss this module exists to read, and it stands as it is.
 *
 * What is left after both - two different keys at one `seq` under the same id type - is not a
 * copy but two facts claiming one number, and the log cannot be ordered. That throws rather than
 * picking one: the fold's result becomes the row's `stateVersion`, so a wrong fold stamps a false
 * state permanently, and a silent choice here would be the defect this module exists to remove.
 * The message names the seq and both keys, because the next person to meet it is reading a log.
 */
const collapseOrderLog = (rows: OrderLogRow[], typeOf: WeakMap<object, "oid" | "string">): OrderLogRow[] => {
  const canonical = (row: OrderLogRow) => (typeOf.get(row) ?? "string") === "oid";

  const byFact = new Map<string, OrderLogRow>();
  for (const [position, row] of rows.entries()) {
    // A row with no key is its own fact: a double that builds rows by hand leaves the column out,
    // and collapsing every one of them onto "" would fold a whole log into a single event.
    const fact = String(row.idempotencyKey ?? "") || `no-key:${position}`;
    const held = byFact.get(fact);
    if (!held || (canonical(row) && !canonical(held))) byFact.set(fact, row);
  }

  const bySeq = new Map<string, OrderLogRow[]>();
  for (const row of byFact.values()) {
    const position = `${String(row.orderId ?? "")}:${String(row.seq ?? "")}`;
    const list = bySeq.get(position) ?? [];
    list.push(row);
    bySeq.set(position, list);
  }

  const kept: OrderLogRow[] = [];
  for (const [position, list] of bySeq) {
    const typed = list.filter(canonical);
    const standing = typed.length > 0 ? typed : list;
    if (standing.length > 1) {
      const keys = standing.map((row) => String(row.idempotencyKey ?? "")).sort();
      throw new Error(
        `order log ${position.slice(0, position.lastIndexOf(":"))}: two different facts at seq ` +
          `${String(standing[0]?.seq ?? "")} - "${keys[0]}" and "${keys[1]}". The log cannot be ordered at that ` +
          `number and the fold would take a stateVersion from both, so the read fails instead. Fix the row first.`,
      );
    }
    kept.push(...standing);
  }

  return kept.sort(
    (a, b) =>
      String(a.orderId ?? "").localeCompare(String(b.orderId ?? "")) ||
      Number(a.seq ?? 0) - Number(b.seq ?? 0) ||
      String(a._id ?? a.id ?? "").localeCompare(String(b._id ?? b.id ?? "")),
  );
};

/**
 * An order's log, or a page of orders' logs, whichever type each row's `orderId` holds.
 *
 * Whole rows and no `$project`: the callers here ask different questions of different fields,
 * and a narrowed projection would be a second place where the answer can be wrong. The client
 * is a parameter rather than the module client on purpose: several of these reads decide inside
 * a transaction - the append, the heal, the settle, the cancel refund - and a read that went
 * outside the snapshot it is deciding on would be a defect no test would catch, because both
 * reads answer something plausible. A caller inside a transaction passes `tx`.
 *
 * `match` narrows to one kind of event, `take` limits to the first or last row by `seq`, and
 * both exist for the two readers that ask a smaller question than "the whole history".
 */
export const readOrderLog = async (
  client: OrderLogRowsClient,
  orderIds: string | string[],
  options: { direction?: "asc" | "desc"; take?: number; match?: Record<string, unknown> } = {},
  // `any[]` on purpose: every caller maps these rows with its own stored-row helper, and the row
  // shape is the schema's, which this module does not restate.
): Promise<any[]> => {
  const ids = Array.isArray(orderIds) ? orderIds : [orderIds];
  if (ids.length === 0) return [];
  const model = (client as any)?.order_events;
  if (!model || typeof model !== "object") {
    throw new Error(`order log for ${ids.join(", ")}: the client has no "order_events" model`);
  }
  const typeOf = new WeakMap<object, "oid" | "string">();
  let rows: OrderLogRow[];

  if (typeof model.aggregateRaw === "function") {
    // The production path, and the only one that can answer this question: the match is
    // `$in: [{ $oid }, string]`, which Prisma cannot express against an `@db.ObjectId` field.
    const answer = await model.aggregateRaw({
      pipeline: [{ $match: { ...(options.match ?? {}), orderId: orderLogMatch(ids) } }],
    });
    // An order with no events is the ordinary answer for a fresh order, and the engine may render
    // an empty result as null rather than []. Any other non-list reply is a failed read, and
    // reading that as "no history" is exactly the miss this module exists to stop.
    if (answer === null || answer === undefined) return [];
    if (!Array.isArray(answer)) {
      throw new Error(`order log for ${ids.join(", ")}: the database reply was not a list of rows`);
    }
    rows = answer.map((raw) => {
      const parsed = parseMongoValue(raw) as OrderLogRow;
      if (parsed && parsed._id !== undefined && parsed.id === undefined) parsed.id = parsed._id;
      typeOf.set(parsed, keyTypeOf(raw));
      return parsed;
    });
  } else {
    // THE DOUBLE PATH, and the only branch here that is not production. A model with `findMany`
    // and no `aggregateRaw` is a test double: every Prisma client, module or transaction, carries
    // `aggregateRaw`, so this cannot be reached by one. It exists because thirty unit specs build
    // their own `order_events` fake by hand, and teaching each of them to answer a pipeline would
    // put thirty private readings of the same query in the way of the next change to it. The rows
    // a double holds are plain values, so they are all one type, and the collapse below still
    // applies to them. A register row tracks migrating those fakes onto one shared factory, which
    // is when this branch can go.
    const found = await model.findMany({
      where: { orderId: ids.length === 1 ? ids[0] : { in: ids }, ...(options.match ?? {}) },
      orderBy: { seq: options.direction === "desc" ? "desc" : "asc" },
    });
    const match = Object.entries(options.match ?? {});
    // No collapse on this arm: a double's rows are the log it wrote, in one id type, so there is
    // nothing to reconcile - and collapsing them would fold a hand-built log by a rule the fake
    // never modelled. The pipeline arm above is where the union and the refusals live.
    const doubled = (Array.isArray(found) ? found : [])
      .filter((row: OrderLogRow) => match.every(([field, value]) => row?.[field] === value))
      .sort((a: OrderLogRow, b: OrderLogRow) => Number(a?.seq ?? 0) - Number(b?.seq ?? 0));
    // `take` and `direction` are honoured here as well, and they have to be: a double that ignored
    // them answered the whole log in seq order whichever way the caller asked, so a reader that
    // takes `[0]` got the OLDEST row while asking for `desc` - and every spec built on that double
    // was blind to the direction, which is a claim about production code that the suite could not
    // see. The rows stay uncollapsed (a double's log is one id type, and folding it by a rule the
    // fake never modelled would invent a reconciliation), but the ordering the caller asked for is
    // not the fake's to ignore.
    const take = options.take;
    if (take === undefined) return doubled;
    return options.direction === "desc" ? doubled.slice(-take) : doubled.slice(0, take);
  }

  const ordered = collapseOrderLog(rows, typeOf);
  const take = options.take;
  if (take === undefined) return ordered;
  // Taken per order, from the order `collapseOrderLog` already put the log in: `take` is asked
  // for by readers that want one order's first or last row, and slicing the whole result would
  // answer the wrong order's row the moment a page holds two.
  const byOrder = new Map<string, any[]>();
  for (const row of ordered) {
    const list = byOrder.get(String(row.orderId ?? "")) ?? [];
    list.push(row);
    byOrder.set(String(row.orderId ?? ""), list);
  }
  const taken = [...byOrder.values()].map((list) =>
    options.direction === "desc" ? list.slice(-take) : list.slice(0, take),
  );
  return taken.flat();
};
