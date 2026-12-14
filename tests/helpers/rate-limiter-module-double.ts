/**
 * A double for `apps/order-service/src/middleware/rateLimiter` that reads the module's own exports
 * instead of a hand-written list.
 *
 * The class this exists for, found while cutting the case-read limit: the routes file reads the
 * limiter constants at import time, so a spec that stubs the module has to hand it every constant
 * the routes file reads. When `CASE_BUYER_READ_LIMIT` was added the spec did not fail an assertion
 * - it failed to load, and the whole suite stopped running. Adding a constant had become a second,
 * undiscoverable declaration site, and its failure mode read as a broken build rather than a missing
 * mock.
 *
 * So: every non-function export is the module's own value, passed through by identity. A new
 * constant is therefore mocked because it exists, not because someone remembered it. Functions are
 * the part a spec has to decide about, because a limiter instance talks to Redis - the ones named
 * in `keepReal` are pure and stay real, factories are wrapped so they hand back a passthrough, and
 * everything else becomes a passthrough middleware. A function export this file has not been told
 * about still cannot break the import; it behaves as a middleware that does nothing, which is what
 * every limiter does in a spec that is not about limiting.
 */
export type LimiterModule = Record<string, unknown>;

export type RateLimiterDoubleOptions = {
  /**
   * Function exports that must be the module's own, because they are pure and their behaviour is
   * what a spec is measuring. `ADMIN_CASE_ADDRESS_KEY` builds a bucket key from the request and
   * touches nothing.
   */
  keepReal?: readonly string[];
  /** Function exports that build a middleware rather than being one. */
  factories?: readonly string[];
};

const PASSTHROUGH_KEEP_REAL = ["ADMIN_CASE_ADDRESS_KEY"] as const;
const PASSTHROUGH_FACTORIES = ["createRateLimiter"] as const;

export const rateLimiterModuleDouble = (
  actual: LimiterModule,
  options: RateLimiterDoubleOptions = {},
): LimiterModule => {
  const keepReal = new Set(options.keepReal ?? PASSTHROUGH_KEEP_REAL);
  const factories = new Set(options.factories ?? PASSTHROUGH_FACTORIES);
  const passthrough = (_req: unknown, _res: unknown, next: () => unknown) => next();

  const doubled: LimiterModule = {};
  for (const [name, value] of Object.entries(actual)) {
    if (typeof value !== "function") {
      // A constant: the module's own, by identity. This is the whole point of the file.
      doubled[name] = value;
      continue;
    }
    if (keepReal.has(name)) {
      doubled[name] = value;
      continue;
    }
    doubled[name] = factories.has(name) ? () => passthrough : passthrough;
  }
  return doubled;
};
