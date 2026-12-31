// The fee repair's exit code, and the catch that must not overwrite it.
//
// `main` sets 2 when it declined rows or wrote a fee whose earning is missing - "not a crash, look at
// this" - and the catch used to assign 1 unconditionally. The rule the cut applies is precedence: a code
// already set is not replaced by the catch, which supplies 1 only when there is none.
//
// The case below supplies the throw, because no path in this file produces one: a failed print does not
// throw (Node delivers it as an async `error` event on `process.stdout`), and each 2 is the last statement
// of its own arm rather than of main. The real 2-to-1 downgrade in this file is elsewhere - the trailing `finally` calls
// `prisma.$disconnect()`, whose rejection is outside every catch and ends the process with 1 whatever the
// code holds - and this cut does not fix it; that is its own row.
//
// The case runs the script, not a helper: requiring the module is the entry point, and the assertion is
// the code a shell reads. Its modules are stubbed because a unit spec does not need a database, a Stripe
// key, or the generated Prisma client to exist - the same shape tests/unit/settle-pending-refund-cli-ids
// uses.
jest.mock("@prisma/client", () => ({ PrismaClient: class { $disconnect = jest.fn(); } }), { virtual: true });
jest.mock("../../apps/order-service/src/utils/platform-fee-repair-write", () => ({
  __esModule: true,
  classifyFeeRepair: jest.fn(),
  repairFeeShare: jest.fn(),
}));
jest.mock("../../packages/utils/platform-fee", () => ({ __esModule: true, planFeeRepair: jest.fn() }));
jest.mock("../../packages/utils/payment-method", () => ({ __esModule: true, isCashOnDelivery: jest.fn() }));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({ __esModule: true, stripe: {} }));
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  __esModule: true,
  syncSellerLedgerForOrder: jest.fn(),
}));
jest.mock("../../apps/order-service/src/utils/platform-fee-repair-filters", () => ({
  __esModule: true,
  feeRepairSummaryLine: jest.fn(),
  feeUnknownWithoutIntentWhere: jest.fn(),
  unpricedPopulationLine: jest.fn(),
  unpricedRowsOf: jest.fn(),
  orphanedFeeWhere: jest.fn(),
  sessionSplitRowsWhere: jest.fn(),
  splitFeeRepairWrites: jest.fn(),
}));

const SCRIPT = "../../scripts/repair-orphaned-platform-fees";

const settle = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};

// Every module factory runs again on `jest.resetModules()`, so each arm configures the mocks AFTER the
// reset, through the fresh registration. A reference captured before it is the previous registration's
// jest.fn, and an arm configured through it runs against defaults - which is how the first version of
// these cases measured nothing.
const load = async (findMany: () => Promise<unknown>, configure?: () => void) => {
  jest.resetModules();
  process.exitCode = undefined;
  jest.requireMock("@prisma/client").PrismaClient = class {
    $disconnect = jest.fn();
    orders = { findMany };
  };
  configure?.();
  require(SCRIPT);
  await settle();
  return process.exitCode;
};

beforeEach(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  (console.log as jest.Mock).mockRestore?.();
  (console.error as jest.Mock).mockRestore?.();
});

it("exits 1 when the read throws, which is the crash a driver must see", async () => {
  expect(
    await load(async () => {
      throw new Error("the database is gone");
    }),
  ).toBe(1);
});

it("keeps the 2 when a later print throws, rather than overwriting it with 1", async () => {
  // The throw here is supplied by the case, not observed in the wild: this arm pins what the catch does
  // when a 2 is already set, and no path in the script produces that today. The mechanism it was written
  // for - an EPIPE from a print after the 2s - does not exist: Node delivers a failed stream write as an
  // async `error` event on `process.stdout`, so `main()` cannot reject from it, and a run piped into
  // `head -1` exits 2 with the catch never reached (measured on Node 22.24). The arm is kept because the
  // catch's behaviour is still worth pinning, and the comment says what it is.
  const previousArgv = process.argv;
  process.argv = ["node", "ts-node", "scripts/repair-orphaned-platform-fees.ts", "--apply"];
  (console.log as jest.Mock).mockImplementation((line?: unknown) => {
    if (String(line).startsWith("Declined rows keep their unknown fee")) {
      throw new Error("EPIPE: broken pipe, write");
    }
  });

  try {
    let reads = 0;
    const code = await load(
      async () => {
        reads += 1;
        return reads === 1
          ? [
              {
                id: "o1",
                sessionId: "cs_1",
                total: 500,
                discountAmount: 0,
                paymentMethod: "card",
                paymentIntentId: "pi_1",
                status: "Delivered",
                deliveryStatus: "delivered",
                deliveredAt: new Date("2026-01-01T00:00:00Z"),
              },
            ]
          : [];
      },
      () => {
        const filters = jest.requireMock("../../apps/order-service/src/utils/platform-fee-repair-filters");
        const plan = jest.requireMock("../../packages/utils/platform-fee");
        const write = jest.requireMock("../../apps/order-service/src/utils/platform-fee-repair-write");
        const rails = jest.requireMock("../../packages/utils/payment-method");
        const shared = jest.requireMock("../../apps/order-service/src/controllers/order/shared");

        rails.isCashOnDelivery.mockReturnValue(false);
        shared.stripe.paymentIntents = { retrieve: async () => ({ id: "pi_1" }) };
        plan.planFeeRepair.mockReturnValue({
          ok: true,
          feeMinor: 100,
          source: "application_fee_amount",
          fundsHeldBy: "platform",
          shares: [{ id: "o1", feeMinor: 100 }],
        });
        filters.splitFeeRepairWrites.mockReturnValue({
          writes: [{ id: "o1", feeMinor: 100 }],
          declined: [{ id: "o2", reason: "recording the fee would strand the seller's earning" }],
        });
        write.repairFeeShare.mockResolvedValue({ feeWritten: true, earning: { written: [] }, earningAlreadyHeld: false });
        write.classifyFeeRepair.mockReturnValue({ outcome: "missing", reason: "the ledger wrote nothing" });
        filters.unpricedRowsOf.mockReturnValue([]);
        filters.unpricedPopulationLine.mockReturnValue("unpriced rows: 0");
        filters.feeRepairSummaryLine.mockReturnValue("summary");
        filters.feeUnknownWithoutIntentWhere.mockReturnValue({});
        filters.orphanedFeeWhere.mockReturnValue({});
        filters.sessionSplitRowsWhere.mockReturnValue({});
      },
    );
    expect(code).toBe(2);
  } finally {
    process.argv = previousArgv;
  }
});
