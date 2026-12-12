// What the sweep's card arm actually asks the database for, driven through the pass.
//
// The filter's own file pins the shape of a where clause it is handed a window for, but the
// sweep's narrowness lives at the call site: the pass is the thing that decides which window
// to ask for, and a spec that calls the filter directly cannot see that decision at all.
// An earlier version of this coverage took the window start from the filter and asserted
// that a date it built a day earlier was earlier than it - true for any window, including
// one ten times wider, which is the defect this file exists to catch coming back.
//
// So the pass is driven and the argument is read off the call the database would have
// received. Prisma is a stand-in (the box this runs on has no mongod), and the clock is
// frozen so the expected date is a literal rather than an arithmetic restatement of the
// function under test.
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  ORDER_LEDGER_SELECT: {},
  syncSellerLedgerForOrder: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
}));
jest.mock("@packages/libs/prisma", () => {
  const state: any = { orderWheres: [] };
  return {
    __esModule: true,
    default: {
      orders: {
        findMany: jest.fn(async (args: any) => {
          state.orderWheres.push(args?.where ?? {});
          return [];
        }),
        findUnique: jest.fn(async () => null),
      },
      ledger_entries: {
        // The pass counts money rows that carry no orderId once per pass; a fake without this
        // method cannot drive the pass at all.
        count: jest.fn(async () => 0),
        findMany: jest.fn(async () => []),
        findUnique: jest.fn(async () => null),
      },
      __state: state,
    },
  };
});

import prisma from "@packages/libs/prisma";
import { repairSellerLedger } from "../../apps/order-service/src/jobs/seller-ledger-repair.job";

const state = (prisma as any).__state;

// 2026-12-11 minus thirty days. Written out rather than computed, so the assertion does not
// move when the window does: a widened window has to redden this line.
const NOW = new Date("2026-12-11T00:00:00.000Z");
const THIRTY_DAYS_EARLIER = "2026-11-11T00:00:00.000Z";

const cardArmWhere = () => {
  const where = state.orderWheres.find((w: any) => w?.fundsHeldBy === "platform");
  expect(where).toBeDefined();
  return where as any;
};

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
  state.orderWheres = [];
});

afterEach(() => {
  jest.useRealTimers();
});

describe("the sweep's card arm", () => {
  it("asks for deliveries from exactly the last thirty days, not a window it widened", async () => {
    await repairSellerLedger();
    expect(cardArmWhere().deliveredAt.gte.toISOString()).toBe(THIRTY_DAYS_EARLIER);
  });

  it("still skips an order touched inside the last interval", async () => {
    await repairSellerLedger();
    const where = cardArmWhere();
    expect(where.updatedAt.lte.toISOString()).toBe("2026-12-10T23:30:00.000Z");
    // The arm's other bounds are the ones the writer itself uses for a card order.
    expect(where.fundsHeldBy).toBe("platform");
    expect(where.deliveryStatus).toBe("Delivered");
    expect(where.status).toBe("Paid");
  });
});
