/**
 * A double for `@packages/libs/redis` that behaves like the store, for the specs that drive a route
 * reaching Redis indirectly.
 *
 * The class this exists for: `reopenCase` made no cache call at all until it started clearing the
 * decided marker, so no spec that drove it had a Redis double - and the ones that lacked one did not
 * fail an assertion. They reached the real client, got `ECONNREFUSED`, answered through the route's
 * own catch, and ioredis kept the handle open, so the suite hung instead of failing. A spec that
 * talks to a real server is worse than a failing one: it can stall the whole run, and it did.
 *
 * So a spec that drives a route reaching Redis mocks the module with this, and the route's cache
 * calls land on a Map. It models the comparison-and-release scripts its consumers reach today, and
 * throws on anything else - which is the contract rather than a gap. The presence-lease and
 * account-limiter scripts (CHANGE, REAP, COUNT_FAILURE_SCRIPT, the two limiter scripts) make no
 * comparison at all and return arrays or counts, so a spec that reaches one through this helper gets
 * a loud failure instead of an answer, and whoever needs it teaches this file rather than trusting a
 * default. An inline mock in a spec would enumerate its own surface and go stale the same way an
 * enumerated module factory does.
 *
 * The throw is a guarantee about this double, not about the route. It only reaches a caller that does
 * not swallow it, and the decision path does wrap its cache writes in try/catch blocks that log and
 * carry on - the marker write is best effort by design, because the case row is the authority. So an
 * unmodelled script there would throw inside this file, be swallowed by the route, and the decision
 * would still answer 200 with the spec green: the same shape as everything else this row closed, one
 * layer below the helper. What holds those paths is the store assertions in the specs, which check the
 * key rather than trusting the call. Do not read the throw as covering a route whose caller catches.
 *
 * `eval` models the scripts the tree has - the lease's compare on `ARGV[1]`, and the reopen's compare
 * on a literal written into the script - and performs the `del` or `pexpire` each of them performs,
 * against the store and the expiry this double records. **A script it does not model throws**, naming
 * the script. That direction is deliberate: a double that answers a script it does not understand is
 * a double whose default makes the caller pass, and a green from an unmodelled comparison is worse
 * than a red, because nobody goes looking for it. The next person to add a Lua script gets a failure
 * that names what to teach this file.
 */
export type RedisModuleDouble = {
  __esModule: true;
  default: {
    __store: Map<string, string>;
    get: (key: string) => Promise<string | null>;
    set: (key: string, value: string, ...rest: unknown[]) => Promise<"OK" | null>;
    del: (key: string) => Promise<number>;
    eval: (script: string, keys: number, key: string, ...args: unknown[]) => Promise<number>;
    pexpire: (key: string, ms: number) => Promise<number>;
    expire: (key: string, seconds: number) => Promise<number>;
    sadd: () => Promise<number>;
    srem: () => Promise<number>;
    scard: () => Promise<number>;
    incr: (key: string) => Promise<number>;
    publish: () => Promise<number>;
  };
};

/** The comparisons this double knows how to evaluate. Anything else throws. */
const COMPARES_WITH_ARGV = /==\s*ARGV\[1\]/;
const COMPARES_WITH_LITERAL = /==\s*"([^"]*)"/;

export const redisModuleDouble = (): RedisModuleDouble => {
  const store = new Map<string, string>();
  const expiresAt = new Map<string, number>();

  const live = (key: string): string | null => {
    const at = expiresAt.get(key);
    if (at !== undefined && at <= Date.now()) {
      store.delete(key);
      expiresAt.delete(key);
      return null;
    }
    return store.get(key) ?? null;
  };

  const evaluate = async (script: string, key: string, args: unknown[]): Promise<number> => {
    const src = String(script);
    const literal = COMPARES_WITH_LITERAL.exec(src);
    if (literal) {
      if (live(key) !== literal[1]) return 0;
    } else if (COMPARES_WITH_ARGV.test(src)) {
      if (live(key) !== String(args[0])) return 0;
    } else {
      throw new Error(
        `redis-module-double: this double does not model the script it was given, so it cannot answer for it. Teach tests/helpers/redis-module-double.ts the comparison it makes (it knows ARGV[1] and a written-in literal) before using it here. The script was: ${src.trim().slice(0, 200)}`,
      );
    }
    if (/redis\.call\("del"/.test(src)) return store.delete(key) ? 1 : 0;
    if (/redis\.call\("pexpire"/.test(src)) {
      const ms = Number(args[1] ?? args[0]);
      if (!store.has(key)) return 0;
      expiresAt.set(key, Date.now() + ms);
      return 1;
    }
    // A set-under-our-token: the value and the TTL are ARGV[2] and ARGV[3] (PX, milliseconds), and
    // the expiry is recorded rather than assumed - a caller asking for a TTL expects one.
    if (/redis\.call\("set"/.test(src)) {
      store.set(key, String(args[1]));
      expiresAt.set(key, Date.now() + Number(args[2]));
      return 1;
    }
    // A script that compares and then only answers (VERIFY_IF_OURS) - the compare above already
    // decided it, so "ours" is the answer and no write is owed.
    if (/return\s+1/.test(src)) return 1;
    throw new Error(
      `redis-module-double: the script compares and then does something this double does not model. Teach it the effect rather than letting it answer for one it does not perform. The script was: ${src.trim().slice(0, 200)}`,
    );
  };

  return {
    __esModule: true,
    default: {
      __store: store,
      get: async (key: string) => live(key),
      set: async (key: string, value: string, ...rest: unknown[]) => {
        const nx = rest.some((arg) => String(arg).toUpperCase() === "NX");
        if (nx && live(key) !== null) return null;
        store.set(key, String(value));
        const exIndex = rest.findIndex((arg) => String(arg).toUpperCase() === "EX");
        const pxIndex = rest.findIndex((arg) => String(arg).toUpperCase() === "PX");
        if (exIndex >= 0) expiresAt.set(key, Date.now() + Number(rest[exIndex + 1]) * 1000);
        else if (pxIndex >= 0) expiresAt.set(key, Date.now() + Number(rest[pxIndex + 1]));
        else expiresAt.delete(key);
        return "OK" as const;
      },
      del: async (key: string) => {
        const had = live(key) !== null;
        store.delete(key);
        expiresAt.delete(key);
        return had ? 1 : 0;
      },
      eval: async (script: string, _keys: number, key: string, ...args: unknown[]) =>
        evaluate(script, key, args),
      pexpire: async (key: string, ms: number) => {
        if (live(key) === null) return 0;
        expiresAt.set(key, Date.now() + ms);
        return 1;
      },
      expire: async (key: string, seconds: number) => {
        if (live(key) === null) return 0;
        expiresAt.set(key, Date.now() + seconds * 1000);
        return 1;
      },
      sadd: async () => 1,
      srem: async () => 1,
      scard: async () => 0,
      incr: async (key: string) => {
        const next = Number(live(key) ?? 0) + 1;
        store.set(key, String(next));
        return next;
      },
      publish: async () => 1,
    },
  };
};
