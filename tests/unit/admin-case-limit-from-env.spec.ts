// Row 2049. The admin case ceiling was two literals: `ADMIN_CASE_LIMIT.max = 20` and a 60-second
// window, in the file, with no way to move either. Every other limiter on the platform reads its
// ceiling from the environment - `ADMIN_MFA_RATE_LIMIT_MAX`, `LOGIN_RATE_LIMIT_MAX`,
// `RATE_LIMIT_ORDER_PAYMENT_MAX`, the seller read ceilings - and an operator working a backlog is
// exactly the case a rate limit needs headroom for without a deploy.
//
// The half that matters more than the variable is the failure mode a configurable ceiling invites:
// a typo, an empty string or a zero read as "no limit" would remove the wall entirely, and a limit
// that can be removed by accident is worse than a literal. So the cases below pin both directions.
//
// The module is loaded through `jest.isolateModules` with the variable set before the require,
// because the value is read once at module load - the same shape every other limiter in the tree
// uses, and the reason setting it after an import would prove nothing.
const loadLimiter = (value?: string) => {
  const previous = process.env.RATE_LIMIT_ADMIN_CASE_MAX;
  if (value === undefined) delete process.env.RATE_LIMIT_ADMIN_CASE_MAX;
  else process.env.RATE_LIMIT_ADMIN_CASE_MAX = value;
  let limit: { prefix: string; windowMs: number; max: number; message: string } | undefined;
  jest.isolateModules(() => {
    limit = require("../../apps/order-service/src/middleware/rateLimiter").ADMIN_CASE_LIMIT;
  });
  if (previous === undefined) delete process.env.RATE_LIMIT_ADMIN_CASE_MAX;
  else process.env.RATE_LIMIT_ADMIN_CASE_MAX = previous;
  return limit!;
};

describe("the admin case ceiling", () => {
  it("is the production default when the variable is unset", () => {
    expect(loadLimiter(undefined).max).toBe(20);
  });

  it("moves when the environment names a ceiling", () => {
    expect(loadLimiter("5").max).toBe(5);
  });

  it("keeps the default for a value that is not a positive whole number", () => {
    // Each of these would remove the ceiling if it were read as a number: NaN, zero, a negative,
    // and an empty string that parses to nothing.
    for (const value of ["abc", "0", "-3", "", "  "]) {
      expect({ value, max: loadLimiter(value).max }).toEqual({ value, max: 20 });
    }
  });

  it("does not read an exponent as a much smaller ceiling", () => {
    // `parseInt("1e3")` is 1 - a positive whole number, so the guard above accepts it, and an
    // operator writing 1e3 for a thousand gets one case action a minute. That does not remove
    // the ceiling, so it is the lesser failure, but a ceiling that is silently a thousandth of
    // what was written is still a ceiling nobody meant: the value is not read at all, and the
    // default stands. The same applies to a decimal, which `parseInt` truncates.
    for (const value of ["1e3", "5.5", "0x10"]) {
      expect({ value, max: loadLimiter(value).max }).toEqual({ value, max: 20 });
    }
    // A stray space around a number the operator meant is trimmed rather than refused: the
    // value is unambiguous, and refusing it would send them looking for a syntax the variable
    // does not have.
    expect(loadLimiter(" 5 ").max).toBe(5);
  });

  it("keeps the window and the prefix the two limiters share", () => {
    // The row is about the ceiling. The window and the prefix are what make the case routes and
    // the refund queue spend one allowance, and a change to either splits it silently.
    const limit = loadLimiter("5");
    expect(limit.windowMs).toBe(60_000);
    expect(limit.prefix).toBe("order-case-admin");
  });
});
