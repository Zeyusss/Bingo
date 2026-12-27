import { asTransactionHandle } from "./interactive-transaction-fixture";

/**
 * One double for the class, not one more mock framework.
 *
 * The family this closes: a test double that reports on itself. Four members of it
 * cost us real work in one night, and the worst was a fake that understood
 * `{ increment }` and answered `nModified 0` to a `$set` - the suite stayed green
 * while the write under test was never modelled at all.
 *
 * What this helper can decide mechanically, without knowing anything about the
 * models:
 *
 *  1. ATTRIBUTION. A write that reaches the root client while a transaction is
 *     open is escaping the transaction. The helper hands the callback a `tx` that
 *     records what it did, and a `root` that throws the moment a write lands on it.
 *     A spec that never opened a transaction gets the plain client back, so nothing
 *     about its meaning changes.
 *
 *  2. THE CALLBACK RAN. Eight specs in this repo hand `$transaction` a callback and
 *     never invoke it, so the whole body under test never runs. The helper counts
 *     the runs and `assertTransactionRan()` fails when the count is zero.
 *
 *  3. WHAT THE DOUBLE WAS ASKED. Every write the `tx` receives is recorded with its
 *     arguments. `assertWritesModelled()` fails when a write's `data` names an
 *     update operator the spec never declared it models - which is the `$set` to a
 *     `$inc`-only fake, caught at the write instead of in the answer.
 *
 * It does not replace jest mocks: the caller passes its own client, with its own
 * jest.fn() methods, exactly as today. The helper only decides what counts as a
 * write, where it landed, and whether the spec said the double could model it.
 *
 * Migration is per suite and opt-in:
 *
 *   const double = transactionDouble(client, { models: { discount_codes: ["increment", "$set"] } });
 *   client.$transaction = double.$transaction;   // replaces `(fn) => fn(client)`
 *
 * A WALL WORTH KNOWING BEFORE YOU TRY TO REMOVE IT. A fixture a spec supplies arrives
 * at the callback as a proxy, so an identity assertion about the transaction has to be
 * written against `double.tx` and cannot be written against the fixture. Instrumenting
 * the fixture in place instead - so the callback receives the very object the spec holds
 * - was tried and reverted: it broke 48 assertions across the migrated suites, because a
 * suite that clears or re-answers its own mocks between cases and the helper cannot both
 * own the same handle. In-place instrumentation and per-case mock reconfiguration are
 * mutually exclusive. If identity assertions become common enough to matter, that is a
 * design decision about a second raw handle, not a flag.
 *
 * THREE FAILURE KINDS, AND WHAT EACH MODE DOES WITH THEM. There are three, not two,
 * and every one of them is governed by `mode`:
 *
 *   kind                | "strict" (default)   | "record"
 *   --------------------+----------------------+-------------------------------
 *   escaping write      | throws at the write  | recorded in `double.escapes`
 *   unmodelled write    | throws at the write  | recorded in `double.unmodelled`
 *   declared model the  | throws at            | recorded in `double.missingModels`
 *   fixture lacks       | construction         |
 *
 * Record mode throws for none of them, which is the whole of its promise: a suite
 * adopts the double in one commit and asserts in the next, so nothing about its
 * verdict can move before it has written an assertion. The three `assert*` methods
 * (`assertNoEscapes`, `assertWritesModelled`, `assertModelsPresent`) throw in both
 * modes by design, because a spec calls them deliberately to make a recorded fact
 * fail its own test.
 *
 * With no `models` entry for a model, every operator on it is unmodelled and
 * `assertWritesModelled()` fails.
 *
 *  4. THE MODELS IT WAS TOLD ABOUT ARE THERE. Every key in `models` is required to
 *     exist on the client, and on `options.tx` when a spec supplies one. Without
 *     this the failure belongs to the caller at the writer's first line - which is
 *     how sixteen specs each forgot `order_events` and each failed the same way.
 *     The list of what a writer needs lives in the exported MODELS bundles below,
 *     not in each spec.
 *
 *     Strict throws at construction, naming the model and the fixture that lacks it;
 *     record records the miss in `double.missingModels`, for `assertModelsPresent()`.
 *
 *     A DECISION, not a side effect of the loop: the model is required on the root
 *     client even when a spec supplies its own `tx` fixture, so a spec whose fixture
 *     carries a model the root does not has to add it to the root too - a model the
 *     callback never writes through. The reason is the one the proxy comment gives:
 *     the root is the client the product code reaches for anything outside the
 *     transaction, and a root that silently lacks a model is the same missing model
 *     one call later, in a place with no `tx` to blame. No adopter is in that shape
 *     today; the seven that call the helper either declare no models or carry theirs
 *     on both.
 *
 *     Known limit, stated rather than designed around: this watches writes and model
 *     presence, not reads, so a suite that never answers a findUnique gets undefined
 *     back and the helper will not notice.
 */

type AnyFn = (...args: any[]) => any;
export type WriteKind =
  | "create"
  | "createMany"
  | "update"
  | "updateMany"
  | "upsert"
  | "delete"
  | "deleteMany"
  | "$runCommandRaw"
  | "$executeRaw"
  | "$executeRawUnsafe";

export type RecordedWrite = {
  where: "tx" | "root";
  model: string;
  kind: WriteKind;
  args: any[];
};

export type TransactionDoubleOptions = {
  /**
   * The update operators this double is allowed to be asked about, per model, as
   * the keys a `data` object can carry: "increment", "decrement", "set", "$set",
   * "push", ... A model with no entry models nothing, so any write to it that
   * carries a `data` is unmodelled and fails loudly.
   */
  models?: Record<string, string[]>;
  /**
   * "strict" (default) throws at the moment of the escape or the unmodelled write.
   * "record" only records, so a suite can adopt the helper without changing its
   * verdict and start asserting afterwards.
   */
  mode?: "strict" | "record";
  /**
   * The client the callback receives, when the spec already has one of its own - the
   * `tx` fixture every suite in this repo builds by hand. The root stays the client
   * passed as the first argument. Without this, the only client the helper can hand
   * over is a proxy over the root, and a suite that asserts on its own `tx` fixture
   * would stop seeing the calls it asserts on.
   */
  tx?: any;
};

const WRITE_KINDS: WriteKind[] = [
  "create",
  "createMany",
  "update",
  "updateMany",
  "upsert",
  "delete",
  "deleteMany",
  "$runCommandRaw",
  "$executeRaw",
  "$executeRawUnsafe",
];

const isWriteKind = (key: string): key is WriteKind => (WRITE_KINDS as string[]).includes(key);

/**
 * The operators a write's `data` names. `{ usedCount: { increment: 1 } }` names
 * "increment"; `{ usedCount: 1 }` names nothing - a plain assignment, which every
 * double that models a field at all models.
 */
const operatorsIn = (data: any): string[] => {
  if (!data || typeof data !== "object") return [];
  const found = new Set<string>();
  for (const value of Object.values(data)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const key of Object.keys(value)) {
        if (key.startsWith("$")) found.add(key);
        else if (["increment", "decrement", "multiply", "divide", "set", "push", "unset"].includes(key)) {
          found.add(key);
        }
      }
    }
  }
  return [...found];
};

/**
 * `pull` is not an argument this connector has: the client rejects it at validation, before it
 * sends a query, and names `push` as what it takes instead. Measured against @prisma/client
 * 6.10.1 on 2026-12-16 - the other operators in the list above all pass that validation, so this
 * is one operator and not a family.
 *
 * It is refused here rather than simply left out of the operator list, because a key that stops
 * being read as an operator becomes a plain value write this double accepts: the refusal is what
 * makes the difference between a write that can never run and a write the double answers anyway.
 */
const REFUSED_OPERATOR = "pull";
const REFUSED_OPERATOR_REFUSAL = "Unknown argument `pull`. Did you mean `push`?";

/** The refused operator a write's `data` names, if any. */
const refusedOperatorIn = (data: any): boolean => {
  if (!data || typeof data !== "object") return false;
  for (const value of Object.values(data)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    if (Object.prototype.hasOwnProperty.call(value, REFUSED_OPERATOR)) return true;
  }
  return false;
};

/** The command a raw call is: `{ update: "discount_codes" }` names a write to that model. */
const rawWrite = (command: any): { model: string; kind: WriteKind } | null => {
  if (!command || typeof command !== "object") return null;
  for (const [key, kind] of [
    ["insert", "create"],
    ["update", "updateMany"],
    ["delete", "deleteMany"],
    ["findAndModify", "update"],
  ] as const) {
    if (typeof command[key] === "string") return { model: command[key], kind };
  }
  return null;
};

/**
 * The models a double has to carry, named by the writer that needs them, so the list
 * lives in one place instead of in every spec that adopts the helper.
 *
 * Why this exists: sixteen specs each built a double without an `order_events` model
 * and each died at the writer's first line, one at a time, because the writer's own
 * error was good and still arrived sixteen times. A bundle is where a person writes
 * down "a double for this writer carries these models", and the presence check in
 * transactionDouble then refuses a fixture that does not carry them, at construction,
 * naming the model - before any test in the file runs.
 *
 * Adding one: when a writer starts touching a new table, add or extend the bundle it
 * belongs to here. The specs that adopt that bundle do not change.
 */
export const MODELS: Record<string, Record<string, string[]>> = {
  /**
   * The order-events writer: it reads the order's last sequence number, then appends
   * one event row. `create` writes plain fields, so order_events declares no operator.
   * `orders` is read, and its claim writes one: the heal arm sets `stateVersion`
   * absolutely (`{ set: seq }`, because the number comes from the log rather than from
   * the row), so `set` is declared. The version is otherwise raised by a raw
   * `findAndModify` pipeline, which no typed operator describes - that is why the entry
   * said `[]`, and `[]` was wrong in the direction that bites: the double refused the
   * heal arm's write in strict mode, so a spec that drove the heal with this bundle threw
   * a refusal about a write the real writer makes. A declaration that is missing an
   * operator does not merely read stale, it makes the double lie about production.
   */
  orderEvents: { order_events: [], orders: ["set"] },
};

export type TransactionDouble = {
  /**
   * Pass this to the spec's `$transaction` slot. Callback form hands the callback
   * `tx`; the batch form (`$transaction([op, op])`) executes the operations.
   */
  $transaction: (fn: AnyFn | PromiseLike<any>[], ...rest: any[]) => any;
  /** The client the callback receives. Records its writes. */
  tx: any;
  /** The client everything outside the transaction uses. Throws on a write. */
  root: any;
  /** Every write seen, whichever side of the transaction it landed on. */
  writes: RecordedWrite[];
  /** The writes that reached the root client while a transaction was open. */
  escapes: RecordedWrite[];
  /** The writes whose `data` named an operator no model declared. */
  unmodelled: RecordedWrite[];
  /**
   * The declared models a fixture does not carry: `{ model, carrier }` per miss. In
   * "strict" a miss throws at construction instead; in "record" it lands here.
   */
  missingModels: Array<{ model: string; carrier: string }>;
  /** How many times the callback ran. Zero is the defect in eight suites here. */
  runs: () => number;
  /** Forget everything recorded so far: call it in beforeEach, or the arrays grow. */
  reset: () => void;
  assertTransactionRan: () => void;
  assertNoEscapes: () => void;
  assertWritesModelled: () => void;
  assertModelsPresent: () => void;
};

export const transactionDouble = (
  client: any,
  options: TransactionDoubleOptions = {},
): TransactionDouble => {
  const mode = options.mode ?? "strict";
  const models = options.models ?? {};

  // A model the double was told about but the fixture does not carry is the defect
  // this check exists for: without it the failure surfaces in the caller, at the first
  // line the writer touches, and says nothing about what the double should have
  // carried. Both carriers are checked, because the callback writes through the tx
  // fixture when a spec supplies one and through the client otherwise.
  const carriers: Array<[string, any]> = [
    ["the root client", client],
    ...(options.tx ? [["the tx fixture", options.tx] as [string, any]] : []),
  ];
  const missingModels: Array<{ model: string; carrier: string }> = [];
  for (const model of Object.keys(models)) {
    for (const [label, carrier] of carriers) {
      if (!carrier || typeof carrier[model] !== "object" || carrier[model] === null) {
        const message =
          `the double was told it models ${model}, but ${label} it was given has no ${model}. ` +
          `Add the model to the fixture instead of dropping it from models: a double that does not ` +
          `carry a model the writer uses fails at the writer's first line, one spec at a time, ` +
          `which is how sixteen specs each failed the same way.`;
        // Record mode records, exactly as it does for a write: a spec adopting the
        // helper has to be able to construct the double before it fixes its fixture.
        if (mode === "strict") throw new Error(message);
        missingModels.push({ model, carrier: label });
      }
    }
  }
  const writes: RecordedWrite[] = [];
  const escapes: RecordedWrite[] = [];
  const unmodelled: RecordedWrite[] = [];
  let runs = 0;
  let inTransaction = false;

  const fail = (message: string) => {
    if (mode === "strict") throw new Error(message);
  };

  const note = (where: "tx" | "root", model: string, kind: WriteKind, args: any[]) => {
    const record: RecordedWrite = { where, model, kind, args };
    writes.push(record);
    // Only a write that lands on the root client WHILE a transaction is open is an
    // escape. Prisma's batch form builds its operations on the root client before
    // `$transaction([...])` runs them, so construction is not an escape; the batch
    // form is executed by the double below.
    if (where === "root" && inTransaction) {
      escapes.push(record);
      fail(
        `a write escaped the transaction: ${model}.${kind}(${JSON.stringify(args[0] ?? {}).slice(0, 200)}) ` +
          `reached the root client while a transaction was open. A double that runs the callback against ` +
          `the root client cannot see this, which is why it is refused here.`,
      );
    }
    const data = kind === "$runCommandRaw" ? null : args[0]?.data;
    if (data) {
      // Ahead of the operator check: a refused operator must not be read as an operator, and must
      // not fall through to a plain value write either.
      if (refusedOperatorIn(data)) fail(REFUSED_OPERATOR_REFUSAL);
      const declared = models[model] ?? [];
      const named = operatorsIn(data).filter((op) => !declared.includes(op) && !declared.includes(op.replace("$", "")));
      if (named.length > 0) {
        unmodelled.push(record);
        fail(
          `the double was asked to model a write it was never told about: ${model}.${kind} uses ` +
            `${named.join(", ")}, and models.${model} declares [${declared.join(", ")}]. A fake that ` +
            `answers a write it does not model is the defect this helper exists to stop.`,
        );
      }
    }
  };

  const wrap = (target: any, where: "tx" | "root") =>
    new Proxy(target, {
      get(obj, prop: string) {
        const value = obj[prop];
        if (value && typeof value === "object" && !isWriteKind(prop)) {
          return new Proxy(value, {
            get(inner, method: string) {
              const fn = inner[method];
              if (typeof fn !== "function") return fn;
              // Not bound: a spec still calls .mockResolvedValue and reads .mock.calls
              // on these, and bind() would hide both.
              if (!isWriteKind(method)) return fn;
              const wrapped = (...args: any[]) => {
                const command = method === "$runCommandRaw" ? rawWrite(args[0]) : null;
                if (method === "$runCommandRaw" && !command) return fn.apply(inner, args);
                note(where, command ? command.model : String(prop), command ? command.kind : method, args);
                return fn.apply(inner, args);
              };
              // The spec still configures and inspects this handle through the proxy:
              // db.products.updateMany.mockResolvedValue(...) has to keep working, so
              // the mock's own properties come along with the wrapper.
              return Object.assign(wrapped, fn);
            },
          });
        }
        if (typeof value === "function" && isWriteKind(prop)) {
          return (...args: any[]) => {
            const command = prop === "$runCommandRaw" ? rawWrite(args[0]) : null;
            if (prop === "$runCommandRaw" && !command) return value.apply(obj, args);
            note(where, command ? command.model : "raw", command ? command.kind : prop, args);
            return value.apply(obj, args);
          };
        }
        return value;
      },
    });

  const tx = asTransactionHandle(wrap(options.tx ?? client, "tx"));
  const root = wrap(client, "root");

  return {
    $transaction: async (fn: AnyFn | PromiseLike<any>[], ...rest: any[]) => {
      runs += 1;
      inTransaction = true;
      try {
        // The batch form: Prisma's array of operations, built on the root client and
        // executed here. Running them is what the real $transaction does; a double
        // that returns [] instead leaves every one of them unexecuted.
        if (Array.isArray(fn)) return await Promise.all(fn);
        return await (fn as AnyFn)(tx, ...rest);
      } finally {
        inTransaction = false;
      }
    },
    tx,
    root,
    writes,
    escapes,
    unmodelled,
    missingModels,
    runs: () => runs,
    reset: () => {
      writes.length = 0;
      escapes.length = 0;
      unmodelled.length = 0;
      // A missing model is a fact about the fixture, not about a case, so reset does
      // not clear it: clearing it would let the first beforeEach hide the miss.
      runs = 0;
    },
    assertTransactionRan: () => {
      if (runs === 0) {
        throw new Error(
          "the transaction callback never ran, so nothing inside it was tested. A double that records the " +
            "callback and returns without invoking it makes every assertion after it vacuous.",
        );
      }
    },
    assertNoEscapes: () => {
      if (escapes.length > 0) {
        const first = escapes[0];
        throw new Error(
          `${escapes.length} write(s) escaped the transaction; the first was ${first.model}.${first.kind}. ` +
            `Writes belong on the client the callback was handed.`,
        );
      }
    },
    assertModelsPresent: () => {
      if (missingModels.length > 0) {
        const first = missingModels[0];
        throw new Error(
          `${missingModels.length} declared model(s) are missing from the fixture; the first is ` +
            `${first.model}, absent from ${first.carrier}.`,
        );
      }
    },
    assertWritesModelled: () => {
      if (unmodelled.length > 0) {
        const first = unmodelled[0];
        throw new Error(
          `${unmodelled.length} write(s) used an operator the double does not model; the first was ` +
            `${first.model}.${first.kind}(${JSON.stringify(first.args[0] ?? {}).slice(0, 200)}).`,
        );
      }
    },
  };
};

export default transactionDouble;
