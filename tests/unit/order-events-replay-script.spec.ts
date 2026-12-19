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
  expect(code).toBe(0);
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
