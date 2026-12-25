import { readFileSync } from "node:fs";
import { join } from "node:path";
import { asTransactionHandle } from "./interactive-transaction-fixture";

/**
 * A Prisma-shaped double: it answers the call the code made, not the call the test
 * imagined.
 *
 * The class this exists for. Four defects shipped past green suites in one morning and
 * every one was a fake answering a question the test asked instead of the one the code
 * asked:
 *
 *  - a page gate keyed on "state exists" stayed green because the fake returned
 *    whatever state the test handed it;
 *  - a select naming a field the model does not have stayed green because the fake
 *    ignored the select, so a query that throws in production looked healthy;
 *  - a projection fake returned the row it was given, so a field the real select never
 *    asks for read as present;
 *  - a declared return type omitted a field, and the injected double answered whatever
 *    the test handed it, so the type error at the call site was invisible.
 *
 * What makes those invisible is that a fake which ANSWERS a call is indistinguishable,
 * in a test, from a fake which IGNORES it. So this double reads its argument:
 *
 *  1. Every field name in `where`, `select`, `orderBy` and `data` is checked against a
 *     declared schema. An unknown field throws the way Prisma throws, which is how the
 *     currency-select defect would have failed here instead of in production.
 *  2. `select` projects. A field the select did not name is ABSENT from the answer, not
 *     undefined-but-present, so a suite cannot read a column the query never asked for.
 *  3. Counts are counted. `updateMany` returns the number of rows its `where` actually
 *     matched, and the rows it matched are the rows it changed, so a guarded write that
 *     matches nothing answers `{ count: 0 }` without the test having to say so.
 *  4. Writes land on the data. A test asserts the row afterwards, not the mock's answer.
 *
 * WHAT A TRANSACTION RESTORES, AND WHAT IT DOES NOT. `$transaction` snapshots the rows at
 * the outermost `begin` and restores them if the callback throws, so an attempt that lost a
 * race leaves the rows it found rather than the writes it made before the conflict. The
 * journal is not rolled back - what was attempted is the record, only the rows move. It has
 * no isolation, though: a second transaction opened inside the same case does not see the
 * first one's uncommitted writes the way a database would, and two interleaved transactions
 * do not block each other. A case that depends on either is asserting this double and not
 * the database, and it cannot fail for the reason it was written.
 * TWO FORMS, AND THAT IS THE POINT OF THE SECOND ONE. `form: "transaction"` gives the
 * handle a `$transaction`; `form: "no-transaction"` gives it none. Product code that
 * branches on whether it can open a transaction therefore takes a different path, and
 * the journal says which one it took:
 *
 *   with $transaction:      begin, orders.findUnique@tx, order_events.create@tx, end
 *   without $transaction:   orders.findUnique@root, order_events.create@root
 *
 * A case that asserts its branch fails when the handle loses `$transaction`, which is
 * the bar for migrating a suite: a migration where every case stays green has proved
 * nothing, it has only moved code.
 *
 * What this does NOT do, stated so it is not assumed: it is not an escape detector.
 * A write that reaches the root client while a transaction is open is recorded in the
 * journal with `@root` and lands on the data, but nothing throws - telling those apart
 * from legitimate root writes is `transaction-double.ts`'s job, and the two compose:
 * pass this double's root client in as that one's `client` when a suite needs both.
 */

export type Row = Record<string, any>;
export type Schema = Record<string, string[]>;
export type Seed = Record<string, Row[]>;

/**
 * Every field each model declares, read from `prisma/schema.prisma` rather than mirrored by hand.
 *
 * The defect this closes: a spec declared the fields it thought a model had, so a select naming a
 * field the schema gained threw `Unknown field` in a suite that had done nothing wrong. Two reds in
 * one night were that shape - a hand-built client with no `ledger_entries`, another with
 * `order_cases.findMany` and no `aggregateRaw` - each a fixture modelling an older client than the
 * code was using.
 *
 * Read the way `message-unique-read-shape.spec.ts` reads its model: the schema is the source, and a
 * parse that finds nothing must not pass for a schema with no fields. `schemaFields` throws on a
 * source it cannot read a single model out of, because a silent empty answer here would make every
 * field unknown and red the whole tree at once, which is a worse failure than saying so.
 */
export const schemaFields = (source?: string): Record<string, string[]> => {
  const text = source ?? readFileSync(join(__dirname, "../../prisma/schema.prisma"), "utf8");
  const models: Record<string, string[]> = {};
  // Indentation-agnostic on purpose, in both places. The closing brace is matched at any indent
  // because one model in this file closes with ` }` - a single space - and a rule that expected the
  // model's own indent ran that block past the model after it, dropping `chat_dead_letter` from the
  // map entirely. The field rule takes any run of leading whitespace for the same reason: a field
  // indented three or four spaces is a field, and a two-space rule dropped `users.blogComments` and
  // `sellers.blogs` - the only two places where the two rules differ, which is exactly why nothing
  // noticed. Both are pinned against the file itself in the spec, by counting models rather than
  // naming a few.
  for (const block of text.matchAll(/^model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([\s\S]*?)^\s*\}/gm)) {
    const [, name, body] = block;
    models[name] = [...body.matchAll(/^\s+([A-Za-z_][A-Za-z0-9_]*)\s+\S/gm)].map((field) => field[1]);
  }
  if (Object.keys(models).length === 0) {
    throw new Error("prisma/schema.prisma declared no models; the double reads it for every field it accepts");
  }
  return models;
};

export type JournalEntry = {
  /** `begin`, `end`, or `<model>.<op>` for a model call. */
  op: string;
  model?: string;
  /** Which client the call arrived on. */
  on: "tx" | "root";
  args?: any;
};

export type PrismaDouble = {
  /** The handle the code under test receives. */
  client: any;
  /** Ordered: `begin` / `<model>.<op>@tx` / `end`, or `<model>.<op>@root`. */
  journal: string[];
  /** The same facts, structured, for a case that wants arguments as well as order. */
  entries: JournalEntry[];
  /** The live rows. A test asserts these, not the mock's answer. */
  rows: Seed;
  /**
   * The live rows of one model, typed as the spec seeded them.
   *
   * `rows` is deliberately loose - the double mutates it through a handle that has no idea what
   * shape a spec seeded, and a generic store breaks those writes (TS2862: a generic can only be
   * indexed for reading). This is the read side of the same store, so a spec can hand a live row
   * to a reader that requires fields without casting the row at the call site: the assertion is
   * here, once, where the only claim it makes is "these are the rows you seeded".
   */
  rowsOf: <T extends Row = Row>(model: string) => T[];
  form: "transaction" | "no-transaction";
  /** Everything the double was asked, in order. */
  calls: JournalEntry[];
  /** Replace a model's rows between cases. */
  setRows: (model: string, rows: Row[]) => void;
  /** The last call on a model, for a case that needs the argument it was given. */
  lastCall: (model: string) => JournalEntry | undefined;
  /**
   * Make the next matching write throw, the way a write fails in production: a
   * conflict, a dropped connection, a replica that is gone. Fault injection is
   * the one thing a case may tell the double, because a failure is not an answer
   * - it still may never decide what a write returns.
   */
  failNext: (model: string, op: string, error?: Error, when?: (args: any) => boolean) => void;
};

const OPERATORS = ["increment", "decrement", "multiply", "divide", "set", "push", "unset"] as const;

/**
 * Operation names the client refuses outright, with the sentence it refuses them in.
 *
 * `pull` is not an argument this connector has: the real client rejects it at validation,
 * before it sends a query, and names `set` and `push` as what it takes instead. Measured
 * against @prisma/client 6.10.1 on 2026-12-16 - the other seven operators in OPERATORS all
 * pass that validation, so this is one operator and not a family.
 *
 * Leaving `pull` merely absent from OPERATORS would fix nothing: `{ field: { pull: x } }`
 * would stop being read as an operator and fall through to a plain value write, which the
 * double would accept. A pull shipped green once because the double answered a write the
 * client refuses, so the refusal has to be explicit.
 *
 * A Map rather than an object, because the lookup is a key the caller supplies: on an object,
 * `{ field: { toString: x } }` walked the prototype, read the inherited `toString` as a refused
 * operator, and threw a validation error whose message was the string "undefined".
 */
const REFUSED_OPERATORS = new Map<string, string>([
  ["pull", "Unknown argument `pull`. Did you mean `push`?"],
]);

/**
 * Refuse a data object naming an operator the client refuses, before any field of it is applied.
 *
 * The client validates the whole argument before it sends anything, so a refused operator on the
 * last field of a write leaves the earlier fields untouched - and a double that checked per field
 * would have written them. This runs once over the whole object, ahead of applyData, on every path
 * that writes: create, createMany, update, updateMany, and both arms of upsert. Only applyData's
 * three callers used to consult it, which left a create's data - the shape a pull shipped in -
 * stored as a plain value.
 */
const refuseRefusedOperators = (data: any): void => {
  if (!data || typeof data !== "object") return;
  for (const value of Object.values(data)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    for (const key of Object.keys(value)) {
      const refusal = REFUSED_OPERATORS.get(key);
      if (refusal) fail(refusal);
    }
  }
};

/** The filter operators this double evaluates. Anything else throws. */
const WHERE_OPERATORS = [
  "in",
  "notIn",
  "isSet",
  "equals",
  "not",
  "lt",
  "lte",
  "gt",
  "gte",
  // String filters. A seller list's search box is `contains` on a name, and a double
  // that refused it made the search arm of a route impossible to drive: the case got a
  // 500 from the instrument and could not tell it from the defect it was guarding.
  "contains",
  "startsWith",
  "endsWith",
  // Scalar-list filters. A refund id lives in an array column, and the claim that a failure
  // has not already been taken off is `has` on one list and a NOT around `has` on the other,
  // so a double that refused these made the whole lowering impossible to drive against a
  // where that means anything. A row whose column is absent answers `false` to `has`, which
  // is what Prisma on Mongo does and the reason the refusals are written the way they are.
  "has",
  "hasSome",
  "hasEvery",
  "isEmpty",
] as const;

/** `mode: "insensitive"` modifies the string filters above; it is not an operator. */
const SCALAR_MODIFIERS = ["mode"] as const;

/** Relation filters: not implemented, and refused rather than ignored. */
const RELATION_OPERATORS = ["some", "every", "none", "is", "isNot"] as const;

/**
 * A copy of the value, keeping the types Prisma returns.
 *
 * Not a JSON round-trip: a Date is a Date in a row Prisma hands back, and a double
 * that stringifies one makes the code under test throw on `deliveredAt.getTime()`
 * for a reason production never has. A guard case then fails on the instrument
 * instead of on the behaviour.
 */
const clone = <T,>(value: T): T => {
  if (value === undefined || value === null) return value;
  if (typeof value !== "object") return value;
  if (value instanceof Date) return new Date(value.getTime()) as unknown as T;
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(value)) return Buffer.from(value as any) as unknown as T;
  if (value instanceof Map) {
    const copy = new Map();
    for (const [key, one] of value as any) copy.set(clone(key), clone(one));
    return copy as unknown as T;
  }
  if (value instanceof Set) {
    const copy = new Set();
    for (const one of value as any) copy.add(clone(one));
    return copy as unknown as T;
  }
  if (Array.isArray(value)) return value.map((one) => clone(one)) as unknown as T;
  if (ArrayBuffer.isView(value as any)) {
    const view: any = value;
    return (typeof view.slice === "function" ? view.slice() : value) as unknown as T;
  }
  // A class instance keeps its prototype: a Prisma Decimal, or anything else whose
  // methods read their own fields, has to answer the same way out of a row as in it.
  // The JSON round trip this replaced turned every one of them into a plain object.
  const prototype = Object.getPrototypeOf(value as any);
  const out: any = prototype === Object.prototype || prototype === null ? {} : Object.create(prototype);
  for (const key of Reflect.ownKeys(value as any)) out[key as any] = clone((value as any)[key as any]);
  return out as T;
};

/**
 * Extended JSON, unwrapped for the raw path.
 *
 * `aggregateRaw` is the one read that can express a column holding two types: the match is
 * `{ $in: [{ $oid: ... }, "<the same id as a string>"] }`, which is Extended JSON and is only
 * a literal in a `$runCommandRaw` pipeline. This double answers that pipeline against its
 * rows, and the rows hold plain values, so the wrappers come off here - `{ $oid }` to its
 * string, `{ $date }` to a Date. Anything else under a `$` is a BSON value the double does
 * not model, and it says so rather than matching every row.
 */
const unwrapExtendedJson = (value: any): any => {
  if (Array.isArray(value)) return value.map(unwrapExtendedJson);
  if (!value || typeof value !== "object" || value instanceof Date) return value;
  const keys = Object.keys(value);
  if (keys.length === 1) {
    const [key] = keys;
    if (key === "$oid" && typeof value.$oid === "string") return value.$oid;
    if (key === "$date") {
      const inner = value.$date;
      const date = new Date(typeof inner === "object" && inner ? inner.$numberLong : inner);
      if (Number.isNaN(date.getTime())) fail(`the double cannot read the $date ${JSON.stringify(inner)}`);
      return date;
    }
    // Any other single-key `$` wrapper is either a query operator (`$in`, `$gt`) whose
    // operand still has to be unwrapped, or a BSON value the double does not model. The
    // operator's operand is an object or an array; a scalar under an unmodelled `$` name is
    // the value case, and it says so rather than matching every row.
    if (key.startsWith("$")) {
      if (value[key] !== null && typeof value[key] === "object") return { [key]: unwrapExtendedJson(value[key]) };
      fail(`the double does not model the BSON value ${key}; add it before a read depends on it.`);
    }
  }
  const out: Record<string, any> = {};
  for (const [key, inner] of Object.entries(value)) out[key] = unwrapExtendedJson(inner);
  return out;
};

/**
 * A raw `$match` as the Prisma-shaped `where` the rest of this double already evaluates.
 *
 * The raw pipeline spells its operators with a `$` (`$in`, `$gt`) and Prisma spells them
 * without, so the names are translated here rather than in a second matcher: one place that
 * decides what a filter means is the reason this helper exists. An operator with no
 * translation refuses, the way every unimplemented filter does.
 */
const MONGO_OPERATORS: Record<string, string> = {
  $in: "in",
  $nin: "notIn",
  $eq: "equals",
  $ne: "not",
  $gt: "gt",
  $gte: "gte",
  $lt: "lt",
  $lte: "lte",
};

const mongoMatchToWhere = (match: any): any => {
  if (!match || typeof match !== "object") return match;
  const out: Record<string, any> = {};
  for (const [field, condition] of Object.entries(match)) {
    if (field === "$and" || field === "$or") {
      const clauses = (condition as any[]).map(mongoMatchToWhere);
      out[field === "$and" ? "AND" : "OR"] = clauses;
      continue;
    }
    if (field.startsWith("$")) fail(`the double does not implement the aggregate match operator ${field}.`);
    if (condition && typeof condition === "object" && !Array.isArray(condition)) {
      const translated: Record<string, any> = {};
      for (const [operator, operand] of Object.entries(condition as Record<string, any>)) {
        if (!operator.startsWith("$")) {
          translated[operator] = operand;
          continue;
        }
        const name = MONGO_OPERATORS[operator];
        if (!name) fail(`the double does not implement the aggregate match operator ${operator} on \`${field}\`.`);
        translated[name] = operand;
      }
      out[field] = translated;
      continue;
    }
    out[field] = condition;
  }
  return out;
};

const fail = (message: string): never => {
  const error = new Error(message);
  error.name = "PrismaClientValidationError";
  throw error;
};

/**
 * Query arguments the double does not implement. `cursor` and `distinct` change which rows
 * come back, so answering them as though they were absent is a lie the caller cannot see:
 * a `cursor` read would return the rows a real client starts from, and a `distinct` read
 * would return duplicates a real client folds. Refused the way `contains` is.
 */
const UNIMPLEMENTED_QUERY_ARGS = ["cursor", "distinct"] as const;

const checkQueryArgs = (args: any, op: "findMany" | "findFirst" | "count"): void => {
  for (const key of UNIMPLEMENTED_QUERY_ARGS) {
    if (args && args[key] !== undefined) {
      fail(
        `the double does not implement the \`${key}\` query argument: it would have to page or de-duplicate the rows, and answering without doing so is a read the case never made`,
      );
    }
  }
  // `skip` pages, and only `findMany` pages here. `findFirst` answers one row and `count`
  // answers a number, so an offset on either would change the answer, and ignoring it
  // would be the same lie one function along.
  if (op !== "findMany" && args && args.skip !== undefined) {
    fail(
      `the double does not implement \`skip\` on \`${op}\`: it answers one row (or a number), so an offset would change the answer and ignoring it would be a read the case never made`,
    );
  }
};

/** The fields a call names, so an unknown one can throw the way Prisma throws. */
const namedFields = (arg: any, path: string, out: Set<string>) => {
  if (!arg || typeof arg !== "object") return;
  // `AND: [...]` and `OR: [...]` are lists of clauses, not clauses with numbered
  // fields. Reading the index as a field name failed every write that carries a
  // compound where, which is the shape a guarded count always has.
  if (Array.isArray(arg)) {
    for (const one of arg) namedFields(one, path, out);
    return;
  }
  for (const [key, value] of Object.entries(arg)) {
    // Prisma's own operators and combinators are not model fields.
    if (["AND", "OR", "NOT", "some", "every", "none", "is", "isNot", "equals", "in", "notIn", "contains", "startsWith", "endsWith", "mode", "lt", "lte", "gt", "gte", "has", "hasEvery", "hasSome", "isEmpty"].includes(key)) {
      if (value && typeof value === "object") namedFields(value, path, out);
      continue;
    }
    out.add(key);
  }
};

export const prismaDouble = (
  schema: Schema,
  seed: Seed = {},
  options: { transaction?: boolean } = {},
): PrismaDouble => {
  const withTransaction = options.transaction !== false;
  const rows: Seed = clone(seed);
  const journal: string[] = [];
  const entries: JournalEntry[] = [];
  const failures: { model: string; op: string; error: Error; when?: (args: any) => boolean }[] = [];
  let depth = 0;

  // The fields each declared model accepts: what the schema declares, plus whatever the spec also
  // listed. A union rather than a replacement, because the two failure directions are not equal -
  // a derived list that dropped a field the schema has would make the double refuse a select the
  // client accepts, which is the defect this closes wearing the opposite sign. The union can only
  // add, so a spec that names a model the schema does not declare keeps working exactly as before.
  const declared = schemaFields();
  const effective: Schema = Object.fromEntries(
    Object.entries(schema).map(([model, fields]) => [
      model,
      // A spec may hand this map something that is not a field list; those entries pass through
      // untouched rather than turning a derivation into a crash on a suite that did nothing wrong.
      Array.isArray(fields) ? [...new Set([...(declared[model] ?? []), ...fields])] : fields,
    ]),
  );

  const allFields = new Set(
    Object.values(effective).filter((fields) => Array.isArray(fields)).flat(),
  );

  const checkFields = (model: string, arg: any, clause: string) => {
    const known = effective[model];
    if (!known) fail(`the double was asked about model "${model}", which this schema does not declare`);
    if (!arg || typeof arg !== "object") return;
    const named = new Set<string>();
    namedFields(arg, clause, named);
    for (const field of named) {
      if (!known.includes(field)) {
        // The currency-select defect, caught here: Prisma refuses a select on a field the
        // model does not have, and a double that ignores the select hides exactly that.
        fail(`Unknown field \`${field}\` for ${clause} statement on model \`${model}\`.`);
      }
    }
    // One level down: a nested select names fields of the related model, which this
    // schema does not declare. Checking them against every declared field still
    // catches the field that exists nowhere, which is the currency defect one level
    // deeper than the top-level check reaches.
    for (const [field, value] of Object.entries(arg)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const inner: any = (value as any).select ?? (value as any).include;
      if (!inner || typeof inner !== "object") continue;
      for (const key of Object.keys(inner)) {
        if ((inner as any)[key] === false) continue;
        if (!allFields.has(key)) {
          fail(`Unknown field \`${key}\` in the nested select under \`${field}\` on model \`${model}\`.`);
        }
      }
    }
  };

  /** One operator name, refused the way the contract says: a filter it cannot evaluate throws. */
  const assertOperator = (field: string, operator: string) => {
    if ((RELATION_OPERATORS as readonly string[]).includes(operator)) {
      fail(
        `the double does not implement the relation filter \`${operator}\` on \`${field}\`; ` +
          `relations are not resolved by this helper (see tests/helpers/README.md)`,
      );
    }
    if ((SCALAR_MODIFIERS as readonly string[]).includes(operator)) return;
    if (!(WHERE_OPERATORS as readonly string[]).includes(operator)) {
      fail(
        `the double does not implement the \`${operator}\` operator on \`${field}\`; ` +
          `it refuses a filter it cannot evaluate rather than matching every row`,
      );
    }
  };

  /**
   * Every key of a clause, including the keys inside a `not` operand.
   *
   * A field-level `not` takes a filter as well as a value, so its operand is a clause and gets the
   * same refusal a top-level one gets. Reading only the top-level keys let a `not` wrapping an
   * operator this double does not implement through as a negation of nothing, which matched every
   * row - the defect this helper exists to remove, one level down.
   */
  const assertOperators = (field: string, c: any) => {
    for (const operator of Object.keys(c)) {
      assertOperator(field, operator);
      if (operator !== "not") continue;
      const operand: any = c.not;
      if (Array.isArray(operand)) {
        fail(
          `the double does not implement a list operand for \`not\` on \`${field}\`: ` +
            `Prisma's field-level \`not\` takes a value or a filter, and a list of clauses is the \`NOT\` combinator`,
        );
      }
      if (operand && typeof operand === "object") assertOperators(field, operand);
    }
  };

  const matches = (row: Row, where: any): boolean => {
    if (!where || typeof where !== "object") return true;
    if (Array.isArray(where.AND) && !where.AND.every((w: any) => matches(row, w))) return false;
    if (Array.isArray(where.OR) && !where.OR.some((w: any) => matches(row, w))) return false;
    if (where.NOT !== undefined) {
      const nots = Array.isArray(where.NOT) ? where.NOT : [where.NOT];
      if (nots.some((one: any) => matches(row, one))) return false;
    }
    for (const [field, condition] of Object.entries(where)) {
      if (field === "AND" || field === "OR" || field === "NOT") continue;
      const value = row[field];
      // A relation filter (`user: { name: { contains } }`) is answered against the
      // relation as the row carries it, which is the shape a nested select returns. It
      // used to throw for every relation, and the alternative - ignoring it - is the
      // match-everything defect this helper exists to remove. When the row carries no
      // such object the double cannot answer, and it says so rather than guessing.
      if (condition && typeof condition === "object" && !Array.isArray(condition)) {
        const keys = Object.keys(condition as any);
        const isOperatorMap = keys.every(
          (key) =>
            (WHERE_OPERATORS as readonly string[]).includes(key) ||
            (RELATION_OPERATORS as readonly string[]).includes(key) ||
            (SCALAR_MODIFIERS as readonly string[]).includes(key),
        );
        if (!isOperatorMap && keys.length > 0) {
          if (value && typeof value === "object" && !Array.isArray(value)) {
            if (!matches(value as Row, condition)) return false;
            continue;
          }
          // A relation the row does not carry cannot be answered. A scalar still falls
          // through to the operator check below, which names the operator that is not
          // implemented instead of blaming the row.
          if (value === null || value === undefined) {
            fail(
              `the double cannot evaluate a filter on \`${field}\`: the row carries no related row. ` +
                `Seed the relation as an object, or filter on a scalar.`,
            );
          }
        }
        const c: any = condition;
        // Anything this double does not implement throws rather than matching. A
        // filter it silently ignored would match every row, which is the defect this
        // helper exists to remove wearing the opposite face: the old fake answered
        // whatever the test handed it, and this one would answer "yes" to a query it
        // never evaluated - worse, because it looks like Prisma.
        assertOperators(field, c);
        // A field the row never carried is absent, not null, and the client answers almost
        // nothing about it: measured against a fresh order carrying no refundStatus, `{ notIn: [...] }`
        // and `{ not: x }` matched 0 rows (packages/libs/mongo/unset.ts records the same), and
        // only `{ isSet: false }` matched. A double that let a comparison match an absent field
        // would make the unset() arm redundant in every case that asserts one - the case would
        // pass with the arm deleted, which is the regression the arm exists to catch.
        // Absence is a fact about the row, not about the value: reading a missing key and a key
        // holding `undefined` give the same answer, so the value cannot tell them apart and only
        // `in` can. A field the row never carried answers `{ isSet: false }` and nothing else -
        // measured on a fresh order carrying no refundStatus, `{ notIn: [...] }` and `{ not: x }`
        // both matched 0 rows (packages/libs/mongo/unset.ts records the rule). A double that let a
        // comparison match an absent field would make the unset() arm redundant in every case that
        // asserts one: the case would pass with the arm deleted.
        if (!(field in row)) {
          if (c.isSet === false) continue;
          return false;
        }
        const folded = c.mode === "insensitive" && typeof value === "string";
        const hay = folded ? value.toLowerCase() : value;
        const needleOf = (one: unknown) => (folded && typeof one === "string" ? one.toLowerCase() : one);
        if ("contains" in c && !(typeof hay === "string" && hay.includes(needleOf(c.contains) as string)))
          return false;
        if ("startsWith" in c && !(typeof hay === "string" && hay.startsWith(needleOf(c.startsWith) as string)))
          return false;
        if ("endsWith" in c && !(typeof hay === "string" && hay.endsWith(needleOf(c.endsWith) as string)))
          return false;
        if ("in" in c && !c.in.includes(value)) return false;
        if ("notIn" in c && c.notIn.includes(value)) return false;
        if ("isSet" in c) {
          // A field stored as an explicit null IS set on Mongo: the column is there and its value
          // is null, which is what `{ isSet: true }` asks about. The repo's own clauses depend on
          // it - seller-ledger-repair-filters.ts and case-sweep.job.ts both write
          // `{ isSet: true, not: null }` and say why: `isSet` alone matches the null rows too, and
          // a sweep that read them as reminded would skip the order it exists to remind. Reading
          // the value instead of the row's keys made those two filters the same filter here, so no
          // case could pin the difference.
          //
          // A key holding `undefined` reads as PRESENT here. That is the one place this double
          // answers a state the database cannot store - Prisma refuses to write undefined - so a
          // fixture that seeds one is asserting this helper rather than Mongo. Pinned below.
          const set = field in row;
          if (c.isSet !== set) return false;
        }
        if ("equals" in c && value !== c.equals) return false;
        if ("has" in c && !(Array.isArray(value) && value.includes(c.has))) return false;
        if ("hasSome" in c && !(Array.isArray(value) && (c.hasSome as any[]).some((one) => value.includes(one))))
          return false;
        if ("hasEvery" in c && !(Array.isArray(value) && (c.hasEvery as any[]).every((one) => value.includes(one))))
          return false;
        if ("isEmpty" in c && ((Array.isArray(value) ? value.length : 0) === 0) !== Boolean(c.isEmpty)) return false;
        if ("not" in c) {
          const operand: any = c.not;
          // Prisma's field-level `not` takes a filter as well as a value. This read
          // `value === c.not` - object identity, which is true for a scalar and never true for an
          // operator map, so `{ not: { gt: 0 } }` fell through and matched every row. A case
          // pinning a filter written that way was green whether or not the clause excluded
          // anything: the defect this helper exists to remove, wearing the operator's own name.
          //
          // The operand is evaluated as the one-field clause it is. The row's absence was already
          // refused above, so the negation never has to answer for a field the row does not
          // carry - which is the rule a naive `not` gets wrong by negating `undefined` and
          // matching the row the client leaves out.
          if (operand && typeof operand === "object" && !Array.isArray(operand)) {
            if (matches({ [field]: value } as Row, { [field]: operand })) return false;
          } else if (value === operand) return false;
        }
        if ("lt" in c && !(value < c.lt)) return false;
        if ("lte" in c && !(value <= c.lte)) return false;
        if ("gt" in c && !(value > c.gt)) return false;
        if ("gte" in c && !(value >= c.gte)) return false;
        continue;
      }
      if (value !== condition) return false;
    }
    return true;
  };
;

  const project = (row: Row, select: any) => {
    if (!select || typeof select !== "object") return clone(row);
    // A select projects: what it did not name is absent, not present-but-undefined.
    const out: Row = {};
    for (const [field, wanted] of Object.entries(select)) {
      if (wanted === false) continue;
      if (wanted && typeof wanted === "object") {
        const inner: any = (wanted as any).select;
        const held = row[field];
        // A select on a relation projects the related row too. Passing it through whole
        // answered with the buyer's email under a select that never asked for it, which
        // is the leak a seller-facing guard is about, handed back by the instrument.
        if (!inner || typeof inner !== "object" || held === null || held === undefined) {
          out[field] = held;
        } else if (Array.isArray(held)) {
          out[field] = held.map((one: any) => project(one, inner));
        } else {
          out[field] = project(held as Row, inner);
        }
      } else if (field in row) out[field] = row[field];
    }
    return out;
  };

  const applyData = (row: Row, data: any) => {
    for (const [field, value] of Object.entries(data ?? {})) {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const op = Object.keys(value).find((k) => (OPERATORS as readonly string[]).includes(k));
        if (!op) {
          row[field] = clone(value);
          continue;
        }
        const amount = (value as any)[op];
        const current = row[field];
        if (op === "increment") row[field] = Number(current ?? 0) + Number(amount);
        else if (op === "decrement") row[field] = Number(current ?? 0) - Number(amount);
        else if (op === "multiply") row[field] = Number(current ?? 0) * Number(amount);
        else if (op === "divide") row[field] = Number(current ?? 0) / Number(amount);
        else if (op === "set") row[field] = clone(amount);
        else if (op === "push") row[field] = [...(current ?? []), ...(Array.isArray(amount) ? amount : [amount])];
        else if (op === "unset") row[field] = null;
        continue;
      }
      row[field] = clone(value);
    }
  };

  const record = (op: string, model: string | undefined, on: "tx" | "root", args?: any) => {
    journal.push(model ? `${model}.${op}@${on}` : op);
    const entry: JournalEntry = { op, model, on, args };
    entries.push(entry);
  };

  const modelApi = (model: string, on: "tx" | "root") => {
    const table = () => (rows[model] = rows[model] ?? []);
    const entry = (op: string, args: any) => {
      record(op, model, on, args);
      // A queued failure is thrown before the work, so the rows are untouched and
      // the journal still shows the call the code made.
      const queued = failures.findIndex(
        (one) => one.model === model && one.op === op && (!one.when || one.when(args)),
      );
      if (queued >= 0) {
        const [failure] = failures.splice(queued, 1);
        throw failure.error;
      }
    };

    return {
      findUnique: async (args: any) => {
        checkFields(model, args?.where, "where");
        checkFields(model, args?.select, "select");
        entry("findUnique", args);
        const row = table().find((r) => matches(r, args?.where));
        return row ? project(row, args?.select) : null;
      },
      findFirst: async (args: any = {}) => {
        checkQueryArgs(args, "findFirst");
        checkFields(model, args?.where, "where");
        checkFields(model, args?.select, "select");
        entry("findFirst", args);
        const row = table().find((r) => matches(r, args?.where));
        return row ? project(row, args?.select) : null;
      },
      // The one aggregate this double answers: a sum and a row count over a `where`, which is the
      // shape the case read's hand-payout answer asks for (the figure beside the flag, 19 Dec row).
      // Everything else an aggregate can carry - `_avg`, `_min`, `_max`, an offset, an order - is
      // refused rather than ignored: answering without doing it would be a read the case never made,
      // which is this file's rule everywhere else.
      aggregate: async (args: any = {}) => {
        checkQueryArgs(args, "findMany");
        checkFields(model, args?.where, "where");
        const refused = ["_avg", "_min", "_max", "orderBy", "take", "skip"].filter((key) => args?.[key] !== undefined);
        if (refused.length > 0) {
          fail(`the double does not implement \`${refused.join("`, `")}\` on aggregate: only \`_sum\` and \`_count._all\` are answered`);
        }
        entry("aggregate", args);
        const found = table().filter((r) => matches(r, args?.where));
        const out: any = {};
        const summed: any = {};
        for (const [field, wanted] of Object.entries(args?._sum ?? {})) {
          if (!wanted) continue;
          summed[field] = found.reduce(
            (total, row) => total + (typeof (row as any)[field] === "number" ? (row as any)[field] : 0),
            0,
          );
        }
        if (Object.keys(summed).length > 0) out._sum = summed;
        if (args?._count?._all) out._count = { _all: found.length };
        return out;
      },
      findMany: async (args: any = {}) => {
        checkQueryArgs(args, "findMany");
        checkFields(model, args?.where, "where");
        checkFields(model, args?.select, "select");
        entry("findMany", args);
        let found = table().filter((r) => matches(r, args?.where));
        if (args?.orderBy) {
          const [field, direction] = Array.isArray(args.orderBy)
            ? Object.entries(args.orderBy[0])[0]
            : Object.entries(args.orderBy)[0];
          found = [...found].sort((a, b) => {
            const av = a[field as string];
            const bv = b[field as string];
            const cmp = av === bv ? 0 : av > bv ? 1 : -1;
            return direction === "desc" ? -cmp : cmp;
          });
        }
        // Prisma applies the offset before the limit, and this double pages in the same
        // order: the rows a real client would have skipped are the rows it skips. Without
        // this a page-3 case could only be written against a fake, which is where the
        // assertion that the page size is clamped stops being able to see the clamping.
        if (typeof args?.skip === "number" && args.skip > 0) found = found.slice(args.skip);
        if (typeof args?.take === "number") found = found.slice(0, args.take);
        return found.map((r) => project(r, args?.select));
      },
      // The raw path. A caller reads a two-typed column with `{ $in: [{ $oid }, string] }`,
      // which only a raw pipeline can express, so the double evaluates the pipeline the
      // caller built rather than answering whatever it is asked: the `$match` is applied to
      // the rows with the Extended JSON unwrapped, and the `$sort` orders them the way the
      // server would. A read that asks the wrong arm finds nothing here, as it finds nothing
      // in the database - which is the whole point of the reader this exists to test.
      aggregateRaw: async (args: any = {}) => {
        entry("aggregateRaw", args);
        const pipeline = Array.isArray(args?.pipeline) ? args.pipeline : [];
        let found = table();
        for (const stage of pipeline) {
          const [name] = Object.keys(stage ?? {});
          if (name === "$match") {
            const where = mongoMatchToWhere(unwrapExtendedJson(stage.$match));
            checkFields(model, where, "where");
            found = found.filter((r) => matches(r, where));
          } else if (name === "$sort") {
            const order = Object.entries(stage.$sort) as Array<[string, 1 | -1]>;
            found = [...found].sort((a, b) => {
              for (const [field, direction] of order) {
                const av = a[field];
                const bv = b[field];
                if (av === bv) continue;
                // A row with no value sorts last in either direction, which is what the
                // server does for a missing field; anything else here would order a null
                // decision ahead of a real one and read as a decided case.
                const missing = av === null || av === undefined || bv === null || bv === undefined;
                const cmp = av === null || av === undefined ? 1 : bv === null || bv === undefined ? -1 : av > bv ? 1 : -1;
                // A missing value sorts last in either direction, so the direction is applied
                // only to the comparison between two present values.
                return missing ? cmp : direction === -1 ? -cmp : cmp;
              }
              return 0;
            });
          } else if (name === "$project") {
            // The one projection a raw read here uses: `{ _id: 1 }`, which is how a caller asks
            // for the ids alone. `_id` IS the id column, and the rows this double holds are keyed
            // `id`, so the answer carries the row's id under `_id` - the shape the server returns.
            // Any other field is checked the way a select is, so a projection of a field the model
            // does not have fails here instead of answering `undefined`.
            //
            // One fidelity note, deliberately not fixed: Mongo's inclusion projection still returns
            // `_id` when the spec does not name it, and this double does not. No caller projects
            // without `_id` today, and where it would matter the double errs strict - a reader that
            // needed `_id` would fail in its own case rather than in production.
            const spec = (stage.$project ?? {}) as Record<string, any>;
            const { _id: idSpec, ...rest } = spec;
            checkFields(model, rest, "project");
            // `{ _id: 1 }` on its own is an inclusion projection in Mongo - only `_id` comes back -
            // so the id counts as an inclusion and the row is not passed through whole.
            const includes =
              idSpec === 1 || idSpec === true || Object.values(rest).some((want) => want === 1 || want === true);
            found = found.map((r: any) => {
              const row: Record<string, any> = includes ? {} : { ...r };
              if (includes) {
                for (const [field, want] of Object.entries(rest)) if (want) row[field] = r[field];
              }
              if (idSpec === 1 || idSpec === true) row._id = r.id ?? r._id;
              else if (idSpec === 0 || idSpec === false) delete row._id;
              else if (idSpec !== undefined) {
                fail(`the double does not model the projection \`_id: ${JSON.stringify(idSpec)}\``);
              }
              return row;
            });
          } else if (name) {
            fail(`the double does not implement the aggregate stage ${name}; add it before a read depends on it.`);
          }
        }
        return found.map((r) => clone(r));
      },
      count: async (args: any = {}) => {
        checkQueryArgs(args, "count");
        checkFields(model, args?.where, "where");
        entry("count", args);
        return table().filter((r) => matches(r, args?.where)).length;
      },
      updateMany: async (args: any) => {
        checkFields(model, args?.where, "where");
        checkFields(model, args?.data, "data");
        refuseRefusedOperators(args?.data);
        entry("updateMany", args);
        const hit = table().filter((r) => matches(r, args?.where));
        for (const row of hit) applyData(row, args?.data);
        // The count is the rows the where matched - the guarded-write invariant, answered
        // by the data rather than by whatever the test resolved the mock to.
        return { count: hit.length };
      },
      update: async (args: any) => {
        checkFields(model, args?.where, "where");
        checkFields(model, args?.data, "data");
        checkFields(model, args?.select, "select");
        refuseRefusedOperators(args?.data);
        entry("update", args);
        const row =
          table().find((r) => matches(r, args?.where)) ??
          fail(
            `An operation failed because it depends on one or more records that were required but not found. (${model}.update)`,
          );
        applyData(row, args?.data);
        // Prisma answers an update with the row the select asked for, not the whole
        // row: a case reading a column the select never named would see it here and
        // not in production.
        return project(row, args?.select);
      },
      create: async (args: any) => {
        checkFields(model, args?.data, "data");
        refuseRefusedOperators(args?.data);
        entry("create", args);
        const row = { ...clone(args?.data) };
        table().push(row);
        return clone(row);
      },
      createMany: async (args: any) => {
        const data = Array.isArray(args?.data) ? args.data : [args?.data];
        for (const one of data) checkFields(model, one, "data");
        for (const one of data) refuseRefusedOperators(one);
        entry("createMany", args);
        for (const one of data) table().push({ ...clone(one) });
        return { count: data.length };
      },
      upsert: async (args: any) => {
        checkFields(model, args?.where, "where");
        // Both arms are validated before either runs: the client checks the argument it was
        // handed, not the branch it takes.
        refuseRefusedOperators(args?.update);
        refuseRefusedOperators(args?.create);
        entry("upsert", args);
        const row = table().find((r) => matches(r, args?.where));
        if (row) {
          applyData(row, args?.update);
          return clone(row);
        }
        const created = { ...clone(args?.where), ...clone(args?.create) };
        table().push(created);
        return clone(created);
      },
      delete: async (args: any) => {
        checkFields(model, args?.where, "where");
        entry("delete", args);
        const index = table().findIndex((r) => matches(r, args?.where));
        if (index < 0) fail(`An operation failed because it depends on one or more records that were required but not found. (${model}.delete)`);
        return clone(table().splice(index, 1)[0]);
      },
      deleteMany: async (args: any = {}) => {
        checkFields(model, args?.where, "where");
        entry("deleteMany", args);
        const before = table().length;
        rows[model] = table().filter((r) => !matches(r, args?.where));
        return { count: before - rows[model].length };
      },
    };
  };

  const build = (on: "tx" | "root") => {
    const api: any = {};
    for (const model of Object.keys(schema)) api[model] = modelApi(model, on);
    return api;
  };

  const rootClient: any = build("root");
  const txClient: any = asTransactionHandle(build("tx"));

  // The version move is a raw command, because the expression that makes it total -
  // `$set stateVersion to $add [{ $ifNull: ["$stateVersion", 0] }, 1]` - cannot be written through
  // the typed client. Prisma's own `{ increment: 1 }` compiles to `$add` alone, and `$add` on a
  // missing or null field yields null, so a row with no version would come out of the write still
  // empty. This answers the command against the same row store, so a double shows the behaviour
  // the writer is being changed for rather than a canned reply: a versionless row comes out holding
  // one, and a suite that asserts the number sees the number.
  for (const handle of [rootClient, txClient]) {
    handle.$runCommandRaw = async (command: any) => {
      if (command?.findAndModify === "orders") {
        const id = command?.query?._id?.$oid;
        const row = (rows.orders ?? []).find((one: any) => String(one?.id ?? one?._id) === String(id));
        if (!row) return { value: null, ok: 1 };
        row.stateVersion = (typeof row.stateVersion === "number" ? row.stateVersion : 0) + 1;
        return { value: clone(row), ok: 1 };
      }
      // The stock release's pipeline update, and every read that answers a cursor.
      if (command?.updates) return { n: 1, nModified: 1, ok: 1 };
      return { cursor: { firstBatch: [] }, ok: 1 };
    };
  }

  if (withTransaction) {
    rootClient.$transaction = async (fnOrOps: any, ...rest: any[]) => {
      depth += 1;
      record("begin", undefined, "root");
      // A transaction that throws leaves the rows as it found them. Without this an
      // attempt that lost a race would keep the writes it made before the conflict, and a
      // retry case would be green on a fake: the retry would run on top of the failed
      // attempt's rows instead of on the rows the attempt found. The journal keeps every
      // call, because what was attempted is the record; only the rows roll back.
      const snapshot = depth === 1 ? clone(rows) : null;
      try {
        if (Array.isArray(fnOrOps)) return await Promise.all(fnOrOps);
        return await fnOrOps(txClient, ...rest);
      } catch (error) {
        if (snapshot) {
          for (const key of Object.keys(rows)) delete rows[key];
          Object.assign(rows, snapshot);
        }
        throw error;
      } finally {
        depth -= 1;
        record("end", undefined, "root");
      }
    };
  }

  return {
    client: rootClient,
    journal,
    entries,
    rows,
    rowsOf: <T extends Row = Row>(model: string) => rows[model] as T[],
    form: withTransaction ? "transaction" : "no-transaction",
    calls: entries,
    setRows: (model: string, next: Row[]) => {
      rows[model] = clone(next);
    },
    lastCall: (model: string) => [...entries].reverse().find((e) => e.model === model),
    failNext: (model: string, op: string, error?: Error, when?: (args: any) => boolean) => {
      failures.push({ model, op, error: error ?? new Error(`injected failure: ${model}.${op}`), when });
    },
  };
};

export default prismaDouble;
