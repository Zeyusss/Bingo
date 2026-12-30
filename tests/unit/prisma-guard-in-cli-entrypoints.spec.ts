// The three operator entrypoints under apps/order-service/src/jobs build their own Prisma client
// from `@prisma/client` instead of the shared one, so the schema guard the services call in their
// `main.ts` was never in their path. Coverage is a call, not an import: importing the shared lib
// would not have covered them either.
//
// What each case asserts is the order of two events - the guard ran, and it ran before a client
// existed. A case that only asserted "the guard is imported" would pass on the version that never
// called it, which is the whole defect.
const mockOrder: string[] = [];

jest.mock("@packages/libs/prisma/client-schema-stamp", () => ({
  __esModule: true,
  assertPrismaClientMatchesSchema: jest.fn(() => {
    mockOrder.push("guard");
    return { stamp: "test" };
  }),
}));

jest.mock("@prisma/client", () => ({
  __esModule: true,
  PrismaClient: class {
    constructor() {
      mockOrder.push("client");
    }
    async $disconnect() {}
  },
}));

// The work each entrypoint drives, so requiring the module cannot reach a database.
jest.mock("../../apps/order-service/src/utils/coupon-usage-reconcile", () => ({
  __esModule: true,
  reconcileCouponUsage: jest.fn(async () => ({ scanned: 0 })),
}));
jest.mock("../../apps/order-service/src/utils/stock-reconcile", () => ({
  __esModule: true,
  reconcileReservedStock: jest.fn(async () => ({ scanned: 0 })),
}));
jest.mock("../../apps/order-service/src/utils/settle-pending-refund", () => ({
  __esModule: true,
  settlePendingRefund: jest.fn(),
  PENDING_REFUND_SELECT: {},
  refundableFrom: jest.fn(),
}));
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  __esModule: true,
  processRefund: jest.fn(),
  refundAlreadyIssued: jest.fn(),
  refundAtProvider: jest.fn(),
}));

const flush = () => new Promise((resolve) => setImmediate(resolve));

const load = async (path: string) => {
  mockOrder.length = 0;
  jest.isolateModules(() => {
    require(path);
  });
  // Two of the three run `main()` on import; the client is built inside it.
  await flush();
};

afterEach(() => {
  mockOrder.length = 0;
});

describe("the schema guard reaches the operator entrypoints that build their own client", () => {
  it("runs before the coupon usage reconcile builds its client", async () => {
    await load("../../apps/order-service/src/jobs/coupon-usage-reconcile.cli");

    expect(mockOrder[0]).toBe("guard");
    expect(mockOrder).toContain("client");
    expect(mockOrder.indexOf("guard")).toBeLessThan(mockOrder.indexOf("client"));
  });

  it("runs before the stock reconcile builds its client", async () => {
    await load("../../apps/order-service/src/jobs/stock-reconcile.cli");

    expect(mockOrder[0]).toBe("guard");
    expect(mockOrder).toContain("client");
    expect(mockOrder.indexOf("guard")).toBeLessThan(mockOrder.indexOf("client"));
  });

  it("runs for the refund settle entrypoint, which builds its client only when it is the program run", async () => {
    // This one keeps `main()` behind `require.main === module`, so importing it builds no client and
    // the guard cannot be proved by the import alone. `main` is exported for that: the case drives
    // the entrypoint the way the program does, with one order id, and watches the order of the two
    // events. An import that ran the guard at module scope instead would make every spec that
    // imports this file depend on the local generated client carrying a matching stamp.
    mockOrder.length = 0;
    let main: () => Promise<void> = async () => {};
    jest.isolateModules(() => {
      main = require("../../apps/order-service/src/jobs/settle-pending-refund.cli").main;
    });
    expect(mockOrder).toEqual([]);
    const argv = process.argv;
    process.argv = ["node", "settle-pending-refund.cli", "order-1"];
    try {
      await main();
    } finally {
      process.argv = argv;
    }

    expect(mockOrder[0]).toBe("guard");
    expect(mockOrder).toContain("client");
    expect(mockOrder.indexOf("guard")).toBeLessThan(mockOrder.indexOf("client"));
  });
});
