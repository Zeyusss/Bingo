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
 * With no `models` entry for a model, every operator on it is unmodelled and
 * `assertWritesModelled()` fails; `mode: "record"` downgrades both failures to
 * recorded facts (`double.escapes`, `double.writes`, `double.unmodelled`) so a
 * suite can migrate in one commit and start asserting in the next.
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
        else if (["increment", "decrement", "multiply", "divide", "set", "push", "pull", "unset"].includes(key)) {
          found.add(key);
        }
      }
    }
  }
  return [...found];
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
  /** How many times the callback ran. Zero is the defect in eight suites here. */
  runs: () => number;
  /** Forget everything recorded so far: call it in beforeEach, or the arrays grow. */
  reset: () => void;
  assertTransactionRan: () => void;
  assertNoEscapes: () => void;
  assertWritesModelled: () => void;
};

export const transactionDouble = (
  client: any,
  options: TransactionDoubleOptions = {},
): TransactionDouble => {
  const mode = options.mode ?? "strict";
  const models = options.models ?? {};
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

  const tx = wrap(options.tx ?? client, "tx");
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
    runs: () => runs,
    reset: () => {
      writes.length = 0;
      escapes.length = 0;
      unmodelled.length = 0;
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
