/**
 * The deploy step that puts the order-number guard and its counter in place, executed
 * rather than read.
 *
 * #3093 added a call from `verify` to `recoverSequence` and left that function declared
 * inside `create`'s body, so the call could not resolve: every run of the script seeded
 * the counter and then exited 1 with "MISSING ... (recoverSequence is not defined)", on a
 * clean database and on a populated one. Both e2e workflows run this script and then
 * `--verify` as their own steps, so master was red on them. #3093's own cases could not
 * have caught it: they assert that the script's source mentions the decision and that the
 * verify path compares the counter, and neither runs the script.
 *
 * So this case runs it, twice, the way the workflows do, and asserts the exit code - the
 * one fact the source assertions could not reach. It needs a real MongoDB because the
 * script creates an index and seeds a counter, which is why it lives here rather than in
 * the unit suite.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";

const { assertTestDatabase } = require("../support/test-database");

const root = path.join(__dirname, "../..");
const script = path.join(root, "scripts/create-order-number-index.mjs");

// The guard every sibling here calls before it touches a database. The script reads
// DATABASE_URL, and this spec hands it MONGO_TEST_URL, so an unset URL would otherwise reach
// the script as "no database named" rather than as "this suite was pointed at nothing". It
// refuses by name instead, the same route the rest of tests/integration takes.
assertTestDatabase(process.env.MONGO_TEST_URL, "tests/integration/order-number-index-script.spec.ts");

const run = (args: string[] = []): { status: number; output: string } => {
  try {
    const output = execFileSync(process.execPath, [script, ...args], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, DATABASE_URL: process.env.MONGO_TEST_URL },
    });
    return { status: 0, output };
  } catch (error: any) {
    return { status: Number(error?.status ?? 1), output: `${error?.stdout ?? ""}${error?.stderr ?? ""}` };
  }
};

describe("the order-number index script, run the way the workflows run it", () => {
  it("exits 0 on the plain run, which creates the index and seeds the counter", () => {
    const first = run();
    expect(first.output).not.toContain("MISSING");
    expect(first.output).toContain("order number guard in place");
    expect(first.status).toBe(0);
  });

  it("exits 0 on --verify against the database the first run just set up", () => {
    const verified = run(["--verify"]);
    // The failure this case exists for printed MISSING and exited 1 after doing the work,
    // so both halves are asserted: the code and the absence of the refusal line.
    expect(verified.output).not.toContain("MISSING");
    expect(verified.output).toContain("order number guard in place");
    expect(verified.status).toBe(0);
  });
});
