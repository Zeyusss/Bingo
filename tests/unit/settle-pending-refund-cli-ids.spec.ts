// The CLI that drives the per-order refund step, and the catch that decides whether the next id
// runs. It is a test entry, so the thing worth pinning is the contract a driver reads: one JSON
// line per id, in the order given, with the ids after a throw still attempted.
// The CLI imports PrismaClient, and a unit spec should not need the generated client to exist:
// the same stub the order-events replay spec uses. Declared virtual because the client is generated
// rather than vendored, so this suite runs in a checkout where `prisma generate` has not been run.
jest.mock("@prisma/client", () => ({ PrismaClient: class { $disconnect = jest.fn(); } }), { virtual: true });

jest.mock("../../apps/order-service/src/utils/settle-pending-refund", () => ({
  __esModule: true,
  PENDING_REFUND_SELECT: { id: true, status: true, refundOwedMinor: true, refundSettledMinor: true },
  refundableFrom: () => ({ OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }] }),
  settlePendingRefund: jest.fn(),
}));

jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  __esModule: true,
  processRefund: jest.fn(),
  refundAlreadyIssued: jest.fn(),
  refundAtProvider: jest.fn(),
}));

import { runIds } from "../../apps/order-service/src/jobs/settle-pending-refund.cli";
import { settlePendingRefund } from "../../apps/order-service/src/utils/settle-pending-refund";

const settle = settlePendingRefund as unknown as jest.Mock;

const order = (id: string) => ({
  id,
  status: "Cancelled",
  refundStatus: "pending",
  refundOwedMinor: 500_00,
  refundSettledMinor: 0,
  total: 500_00,
});

const deps = (ids: string[]) => ({
  prisma: {
    orders: {
      findFirst: async (args: any) =>
        ids.includes(args?.where?.id) && !args.where.id.startsWith("gone") ? order(args.where.id) : null,
    },
    $disconnect: async () => {},
  },
  refundAlreadyIssued: jest.fn(),
  refundStateAtProvider: jest.fn(),
  processRefund: jest.fn(),
  logger: { info: () => {}, warning: () => {}, error: () => {} },
});

let printed: string[] = [];
beforeEach(() => {
  printed = [];
  jest.spyOn(console, "log").mockImplementation((line?: unknown) => {
    printed.push(String(line));
  });
  settle.mockReset();
});
afterEach(() => {
  (console.log as jest.Mock).mockRestore?.();
});

describe("the CLI's per-id loop", () => {
  it("prints one line per id and still attempts the ids after a throw", async () => {
    // The defect this pins: without a per-id catch, a throw ends the loop, so the ids after it are
    // never attempted and the stream simply stops - which a driver cannot tell from a short list.
    const ids = ["first", "throws", "last"];
    settle.mockImplementation(async (o: any) => {
      if (o.id === "throws") throw new Error("the refund_committed event could not be appended, so the retry's write was rolled back: the log is down");
      return { state: "pending" };
    });

    const result = await runIds(ids, deps(ids) as any);

    expect(printed.map((line) => JSON.parse(line).id)).toEqual(["first", "throws", "last"]);
    expect(JSON.parse(printed[0]).state).toBe("pending");
    expect(JSON.parse(printed[2]).state).toBe("pending");
    // The failed id carries its own line, the error's own message, and the count that sets the exit
    // code - a swallow that printed nothing would leave a driver with two lines for three ids.
    const failed = JSON.parse(printed[1]);
    expect(failed.state).toBe("failed");
    expect(failed.error).toContain("the refund_committed event could not be appended");
    expect(result.failures).toBe(1);
  });

  it("reports a row the sweep would not take as not-pending, and counts it as no failure", async () => {
    const ids = ["gone-order"];
    const result = await runIds(ids, deps(ids) as any);

    expect(JSON.parse(printed[0])).toEqual({ id: "gone-order", state: "not-pending" });
    expect(result.failures).toBe(0);
    expect(settle).not.toHaveBeenCalled();
  });

  it("counts a batch of clean ids as no failures", async () => {
    const ids = ["a", "b"];
    settle.mockResolvedValue({ state: "refunded" });

    const result = await runIds(ids, deps(ids) as any);

    expect(result.failures).toBe(0);
    expect(printed.map((line) => JSON.parse(line).state)).toEqual(["refunded", "refunded"]);
  });
});
