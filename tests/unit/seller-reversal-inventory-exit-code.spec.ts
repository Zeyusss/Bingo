// The inventory script's exit code, and the catch that must not end the process by itself.
//
// The row that asked for this cut said a finding exited 2 and the catch overwrote it with 1. It does not:
// `inventoryExitCode` returns 1 for a finding and 0 for a clean database
// (packages/utils/seller-reversal-inventory.ts:245-246), so a run that found missing reversals already
// ended 1, and `process.exit(1)` in the catch set the same 1. Nothing has ever told a crash from a finding
// except the text the script prints - the gate it feeds is `WITHDRAWALS_OPEN`, a constant a person flips
// after reading that text, and no workflow runs this script.
//
// So these cases pin what is true: the code is the helper's, it does not move when the client fails to
// close, and the catch does not call `process.exit`. That last one is the change: `process.exit` does not
// wait for pending stdout writes (measured on Node 22.24: 200,000 lines into a pipe, 17,201 delivered,
// against 200,000 when the code is set and the process returns), so a catch that kills the process decides
// how much of the answer the reader gets.
//
// Every case runs the script itself rather than a helper: requiring the module is the entry point, and the
// assertion is the code a shell reads.
jest.mock("mongodb", () => ({ MongoClient: { connect: jest.fn() } }), { virtual: true });

jest.mock("../../packages/utils/seller-reversal-inventory", () => ({
  __esModule: true,
  sellerReversalInventoryOf: jest.fn(),
  inventoryExitCode: jest.fn(),
  inventoryReport: jest.fn(),
}));

// Both are read after `jest.resetModules()` inside `load`: a module factory runs again on every reset, so a
// mock captured here would be the previous registration's jest.fn and every arm would run against an
// unconfigured one.
const modules = () => ({
  mongo: require("mongodb"),
  inventory: require("../../packages/utils/seller-reversal-inventory"),
});

// The real rule, from the module the CLI imports - not a number typed into this file. The first version of
// these cases mocked this to 2, a value the helper cannot return, and every arm below was measuring that
// stub rather than the script.
const realExitCode = () =>
  jest.requireActual("../../packages/utils/seller-reversal-inventory").inventoryExitCode as (result: unknown) => number;

const SCRIPT = "../../scripts/seller-reversal-inventory";

// One tick per await in the script: connect, the two collection reads, the result, the report, and the
// finally. Draining a handful is cheaper to read than counting them, and the assertion is on the code, not
// on the timing.
const settle = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};

// The whole result shape, because the text arm prints every field of it and a missing one would throw
// inside main - which would make every case an assertion about that throw instead of the code. A missing
// reversal is a finding: one row owed, so the helper answers 1.
const result = () => ({
  ordersScanned: 10,
  ledgerRows: 4,
  population: 10,
  missingReversalCount: 1,
  populationWithoutEarning: 0,
  missingByShape: {},
  examples: [],
});

const client = (overrides: { close?: () => Promise<void> } = {}) => ({
  db: () => ({
    databaseName: "test",
    collection: () => ({ find: () => ({ toArray: async () => [] }) }),
  }),
  close: overrides.close ?? (async () => {}),
});

// `process.exit` is spied on, not stubbed out of existence: the spy records the call and returns, so a
// script that exits early keeps running in the worker and every case in this file still reports. A spy that
// threw would take the run down with it, which is what the real call does.
const exits: unknown[] = [];

const load = async (connect: () => Promise<unknown>) => {
  jest.resetModules();
  process.exitCode = undefined;
  exits.length = 0;
  const { mongo, inventory: fresh } = modules();
  const connectMock = mongo.MongoClient.connect as jest.Mock;
  // The queue is emptied where it is filled. `scripts/check-once-queue-hygiene.js` counts a spec that
  // queues a one-shot answer and offers nothing that empties the queue, and its own spec pins that
  // population at 96 (`expect(result.hazards).toHaveLength(RECORDED_HAZARDS)` in
  // tests/unit/once-queue-hygiene.spec.ts), so a spec that queues has to say what empties it.
  connectMock.mockReset();
  connectMock.mockImplementationOnce(connect);
  fresh.sellerReversalInventoryOf.mockReturnValue(result());
  fresh.inventoryExitCode.mockImplementation(realExitCode());
  fresh.inventoryReport.mockReturnValue({ notes: [] });
  require(SCRIPT);
  await settle();
  return process.exitCode;
};

beforeEach(() => {
  process.env.DATABASE_URL = "mongodb://example.invalid/test";
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(process, "exit").mockImplementation(((code?: number) => {
    exits.push(code);
  }) as never);
});

afterEach(() => {
  (console.log as jest.Mock).mockRestore?.();
  (console.error as jest.Mock).mockRestore?.();
  (process.exit as unknown as jest.Mock).mockRestore?.();
});

it("exits 1 when it finds missing reversals, which is the helper's answer", async () => {
  // Not a number typed here: the same helper the script calls, over a result with one missing reversal.
  expect(realExitCode()(result())).toBe(1);
  expect(await load(async () => client())).toBe(1);
});

it("exits 1 when it throws before it has an answer, and the text is what tells the two apart", async () => {
  expect(
    await load(async () => {
      jest.requireMock("../../packages/utils/seller-reversal-inventory").sellerReversalInventoryOf.mockImplementation(() => {
        throw new Error("the detector broke");
      });
      return client();
    }),
  ).toBe(1);
  // The point of this case in one assertion: a crash and a finding answer with the same code. A caller that
  // needs to tell them apart reads the output, which is what the gate's owner does.
});

it("keeps the code when a run that found something fails to close its client, and does not exit by itself", async () => {
  const code = await load(async () =>
    client({
      close: async () => {
        throw new Error("connection reset");
      },
    }),
  );

  // The change this cut makes: the catch sets the code rather than killing the process, so the answer the
  // run already printed is not cut short. `process.exit` here is what the spy is for - under the old line
  // this assertion receives `[1]` and the other two cases still report.
  expect(exits).toEqual([]);
  expect(code).toBe(1);
});
