// The cash arm selects a remitted order whatever its status, and the writer refuses unless the
// order is Paid and Delivered. So a remitted order that never moved is selected on every run,
// synced, written by nothing - and before this counter it was counted only inside `examined`,
// which also counts the healthy skips. Row 2262: counted as examined, never as itself.
//
// The sync already answers why it wrote nothing (`earningWhy`), and the arm threw that away.
// These pin that it no longer does, and that the counter is not simply "rows selected".
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  ORDER_LEDGER_SELECT: {},
  syncSellerLedgerForOrder: jest.fn(),
}));
jest.mock("@packages/libs/prisma", () => {
  const state: any = { cashArm: [] as any[], paymentMethod: "Cash on Delivery" };
  return {
    __esModule: true,
    default: {
      orders: {
        findMany: jest.fn(async (args: any) => {
          const where = args?.where ?? {};
          if (where?.cashRemittedAt?.isSet === true) {
            const after = where.id?.gt ? String(where.id.gt) : null;
            return state.cashArm
              .filter((order: any) => (after === null ? true : String(order.id) > after))
              .sort((a: any, b: any) => String(a.id).localeCompare(String(b.id)))
              .slice(0, args?.take ?? 200);
          }
          return [];
        }),
        findUnique: jest.fn(async () => ({ paymentMethod: state.paymentMethod })),
      },
      ledger_entries: {
        count: jest.fn(async () => 0),
        findMany: jest.fn(async () => []),
        findUnique: jest.fn(async () => null),
      },
      __state: state,
    },
  };
});

import prisma from "@packages/libs/prisma";
import { syncSellerLedgerForOrder } from "../../apps/order-service/src/utils/seller-ledger-write";
import { repairSellerLedger } from "../../apps/order-service/src/jobs/seller-ledger-repair.job";

const state = (prisma as any).__state;
const sync = syncSellerLedgerForOrder as unknown as jest.Mock;
const logger = jest.requireMock("@packages/libs/logs/structured-logger").createLogger();

const NOW = new Date("2026-12-12T10:00:00.000Z");
const ID = "64b7f0000000000000000bbb";

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
  jest.clearAllMocks();
  state.cashArm = [];
  state.paymentMethod = "Cash on Delivery";
  sync.mockResolvedValue({ written: [], skipped: "cannot-earn", earningWhy: "no-earning-to-write", refusals: [] });
});

afterEach(() => {
  jest.useRealTimers();
});

it("counts a remitted order the writer refused to earn, and names it once", async () => {
  state.cashArm = [{ id: ID }];
  const result = await repairSellerLedger();

  expect(result.cannotEarnCashOrders).toBe(1);
  const warnings = logger.warning.mock.calls
    .map((call: any[]) => String(call[0]))
    .filter((text: string) => text.includes("cannot earn yet"));
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("1 remitted cash order(s)");
  expect(warnings[0]).toContain(ID);
  expect(warnings[0]).toContain("not reached Paid and Delivered");
});

it("does not count a row whose sync wrote the earning, so the counter is not just 'selected'", async () => {
  state.cashArm = [{ id: ID }];
  sync.mockResolvedValue({ written: [`order:${ID}:earning`], skipped: "", earningWhy: null, refusals: [] });
  const result = await repairSellerLedger();

  expect(result.cannotEarnCashOrders).toBe(0);
  expect(result.earningRowsWritten).toBe(1);
  expect(logger.warning.mock.calls.map((call: any[]) => String(call[0])).some((text: string) => text.includes("cannot earn yet"))).toBe(false);
});

it("does not count an order that is not cash, which the arm skips before the sync", async () => {
  state.cashArm = [{ id: ID }];
  state.paymentMethod = "Credit Card";
  const result = await repairSellerLedger();

  expect(result.cannotEarnCashOrders).toBe(0);
  expect(sync).not.toHaveBeenCalled();
});
