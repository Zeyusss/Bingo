// seller-service newly depends on TRUST_PROXY: its four public shop reads are
// counted per client address, and the value that breaks that is "true", which
// trusts every hop so the address a limiter sees becomes whatever the caller
// wrote. The ladder refuses that value (packages/utils/trust-proxy.ts:30), and a
// refusal only protects anything if it reaches the process, so this spawns the
// entry point and asserts the exit rather than asserting the call is in the file.
//
// The child runs the real main.ts with the imports that would open a connection
// stubbed (tests/helpers/seller-boot-preload.js), so what executes is main.ts's
// own body: requireEnv, express(), and the module-scope ladder. The third case is
// the control - with a hop count the same entry point reaches listen and stays
// up - which is what makes the refusal specific to "true" rather than to any
// value at all.
//
// Two things to know before touching the timeouts. Without the app.set line this
// does not fail with a clean assertion: the child serves, hangs, and is killed at
// its timeout, so raising a timeout only makes that failure slower - it does not
// turn it into a pass, and a red run here is not a reason to raise one. And the
// control case asserts that its timeout fired, so its 6s has to be long enough
// for the real entry point to reach listen on a loaded box; if that ever proves
// short, raise the control's timeout and not the refusal cases'.
import { spawnSync } from "child_process";
import path from "path";

const ROOT = path.join(__dirname, "../..");
const ENTRY = path.join(ROOT, "apps/seller-service/src/main.ts");
const PRELOAD = path.join(__dirname, "../helpers/seller-boot-preload.js");

const boot = (trustProxy: string | undefined, timeoutMs = 20000) => {
  // A plain env record, not NodeJS.ProcessEnv: Next's global augmentation makes NODE_ENV
  // required, and this child is deliberately started without one. The options type still
  // says ProcessEnv, so the cast is at the call rather than in the literal.
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    PORT: "0",
    DATABASE_URL: "mongodb://127.0.0.1:27017/seller-boot-test",
    ACCESS_TOKEN_SECRET: "boot-test",
    REFRESH_TOKEN_SECRET: "boot-test",
    INTERNAL_SERVICE_TOKEN: "boot-test",
    // Row 4348: the entry now asks for the ImageKit three as well, because the controllers it mounts
    // build that client at import. They are supplied here so the boot reaches the ladder this case is
    // about - without them the child dies on the first missing ImageKit name and the refusal asserted
    // below would be the wrong one, which is how this case caught the cut on main.
    IMAGEKIT_PUBLIC_KEY: "boot-test",
    IMAGEKIT_SECRET_KEY: "boot-test",
    IMAGEKIT_URL_ENDPOINT: "boot-test",
  };
  if (trustProxy !== undefined) env.TRUST_PROXY = trustProxy;
  return spawnSync(process.execPath, ["-r", "@swc-node/register", "-r", PRELOAD, ENTRY], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: timeoutMs,
    env: env as NodeJS.ProcessEnv,
  });
};

describe("seller-service refuses TRUST_PROXY=true at boot", () => {
  it("exits non-zero with the ladder's own message, and never listens", () => {
    const result = boot("true");

    // A timeout would mean it hung instead of dying, which is the failure this
    // test exists for: spawnSync reports that as an error on the result.
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("trusts every hop");
    expect(result.stderr).toContain("TRUST_PROXY=10.0.0.0/8");
    expect(result.stdout).not.toContain("Seller service listening");
  });

  it("refuses TRUE as well, since the ladder reads the value case-insensitively", () => {
    const result = boot("TRUE");

    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("trusts every hop");
  });

  it("reaches listen with a hop count, so the refusal is specific to true", () => {
    const result = boot("1", 6000);

    // Still alive when the timeout took it, which is the point: it got past the
    // ladder and bound a port. spawnSync reports a timeout as ETIMEDOUT on the
    // result rather than as a signal.
    const timedOut = result.error as NodeJS.ErrnoException | undefined;
    expect(timedOut?.code).toBe("ETIMEDOUT");
    expect(result.stdout).toContain("Seller service listening");
    expect(result.stderr).not.toContain("trusts every hop");
  });
});
