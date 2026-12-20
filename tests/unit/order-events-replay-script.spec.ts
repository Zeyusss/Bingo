// The script an operator runs when they are asking about one order, and the sentence it prints
// when the answer is "nothing to compare".
//
// #2194 fixed a message that told an operator "No orders to replay." against a table that had
// rows, and the fix shipped with no case because the script built its client at import and read
// process.argv at module load - so nothing could drive it. The branch is the whole defect: a page
// that held rows and compared none of them is not an empty table, and an operator who reads
// "No orders to replay." concludes the table is empty.
//
// So these cases drive `main` with its arguments and a client handed in, and they read the
// sentence rather than the return code, because the return code is 0 on both answers.
// The client is never built by these cases - main takes it as an argument - but the script still
// imports the class at module scope, and this lane has no generated client. The mock keeps the
// import resolvable without pretending a database is there.
import path from "path";
import { spawnSync } from "child_process";

jest.mock("@prisma/client", () => ({ PrismaClient: class { $disconnect = jest.fn(); } }));

const findProjectionDrift = jest.fn();
jest.mock("../../apps/order-service/src/utils/order-events-replay", () => ({
  findProjectionDrift: (...args: any[]) => findProjectionDrift(...args),
}));

const { main } = require("../../scripts/order-events-replay");

const run = async (argv: string[], answer: any) => {
  findProjectionDrift.mockReset();
  findProjectionDrift.mockResolvedValue(answer);
  const lines: string[] = [];
  const spy = jest.spyOn(console, "log").mockImplementation((...args: any[]) => {
    lines.push(args.join(" "));
  });
  let code: number;
  try {
    code = await main(argv, { prisma: {} as any });
  } finally {
    spy.mockRestore();
  }
  return { out: lines.join("\n"), code };
};

const page = (over: any = {}) => ({ orders: 0, compared: 0, findings: [], excludedFixtures: 0, ...over });

it("says the page held only fixture-marked rows instead of saying there is nothing to replay", async () => {
  const { out, code } = await run([], page({ excludedFixtures: 4 }));
  expect(out).toContain(
    "Nothing to compare: the page held 4 order(s) and none of them had a bare-UUID session id, so none was compared.",
  );
  // The retired prefix marker is not the rule any more, and a sentence that still names it tells an
  // operator to look for a thing that does not exist.
  expect(out).not.toContain("mizan-");
  expect(out).not.toContain("No orders to replay.");
  // Its own exit code, because "compared nothing" is not "everything agreed": a shell that reads
  // only the code cannot tell those apart when both are 0.
  expect(code).toBe(3);
});

it("still says there is nothing to replay when the page held no rows at all", async () => {
  const { out, code } = await run([], page());
  expect(out).toBe("No orders to replay.");
  expect(code).toBe(0);
});

it("names the order it was asked about when that order does not exist", async () => {
  const { out, code } = await run(["--order", "ORD-9"], page());
  expect(out).toBe("No order ORD-9.");
  expect(code).toBe(0);
});

it("passes the arguments through to the replay rather than reading the process", async () => {
  await run(["--limit", "5000", "--order", "ORD-1"], page({ orders: 1, compared: 1 }));
  expect(findProjectionDrift).toHaveBeenCalledWith({}, { limit: 5000, orderId: "ORD-1" });
});

describe("the script as an operator runs it", () => {
  // The one line these cases cannot reach is `if (require.main === module)` at the bottom of the
  // script, and it is the whole difference between a working script and a silent exit 0: with that
  // line forced false the command below prints nothing and exits 0, which an operator reads as
  // "the columns agree". Every other case imports the module, and under jest the module is never
  // `require.main`, so nothing here executed it until this case.
  //
  // It runs the file as a process rather than through the import, with no DATABASE_URL, so the
  // client cannot read anything: the answer has to be the failure sentence and exit 2. The
  // invocation is the form that works today (`-r tsconfig-paths/register` for the `@packages/*`
  // imports, transpile-only because the root tsconfig has `files: []`); the header's bare
  // `npx ts-node scripts/...` form is a separate row and is not what this pins.
  it("prints the failure and exits 2 when it cannot read the database, rather than exiting 0 in silence", () => {
    const root = path.join(__dirname, "..", "..");
    const env: NodeJS.ProcessEnv = { ...process.env, TS_NODE_TRANSPILE_ONLY: "1" };
    delete env.DATABASE_URL;
    const result = spawnSync(
      process.execPath,
      [
        path.join(root, "node_modules", "ts-node", "dist", "bin.js"),
        "-r",
        "tsconfig-paths/register",
        path.join(root, "scripts", "order-events-replay.ts"),
      ],
      { cwd: root, env, encoding: "utf8", timeout: 120_000 },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Could not replay the order logs:");
  }, 150_000);
});

it("names the window when the exclusion was counted over the page rather than the table", async () => {
  // The sentence an operator reads. A bounded run that could not count over the table says so in the
  // same line: "3 of the first 500 read", not "3", which would read as a fact about the set.
  const { out } = await run(["--limit", "500"], {
    orders: 497,
    compared: 497,
    findings: [],
    heals: 0,
    excludedFixtures: 3,
    excludedOver: "page",
  });

  expect(out).toContain("3 of the first 500 read order(s) not compared");
});

it("says nothing about a window when the count is the table's", async () => {
  const { out } = await run([], {
    orders: 497,
    compared: 497,
    findings: [],
    heals: 0,
    excludedFixtures: 3,
    excludedOver: "table",
  });

  expect(out).toContain("3 order(s) not compared");
  expect(out).not.toContain("of the first");
});
