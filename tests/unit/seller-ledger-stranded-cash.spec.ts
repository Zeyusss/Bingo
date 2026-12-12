// What the repair pass reports about the orders the receipt auto-confirm now holds.
//
// The hold is only honest if the orders it strands are visible: a COD order past the confirm
// window with no cash recorded has no earning row, so the pass's cash arm - which pages over
// earning rows - cannot see it, and without its own arm it would sit there with nothing
// reporting it. This spec drives the pass and reads the where clause it asked for, the count
// it returned, and the line it logged, in the style the card-arm window spec uses: prisma is a
// stand-in and the clock is frozen, so the cutoff is a literal rather than an arithmetic
// restatement of the function under test.
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  ORDER_LEDGER_SELECT: {},
  syncSellerLedgerForOrder: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
}));
jest.mock("@packages/libs/prisma", () => {
  const state: any = { orderWheres: [] as any[], stranded: [] as any[] };
  return {
    __esModule: true,
    default: {
      orders: {
        findMany: jest.fn(async (args: any) => {
          const where = args?.where ?? {};
          state.orderWheres.push(where);
          // The stranded arm is the only one that asks for a payment method and a status; the
          // other order arm (card deliveries) asks by fundsHeldBy. Answering by shape keeps the
          // fake honest about which arm it is feeding.
          if (where.paymentMethod === "Cash on Delivery" && where.status === "Pending") {
            // Honour take and the cursor the way the database would: a fake that returns the whole
            // backlog on every page makes the pass loop forever, which is a hang rather than a
            // failing assertion.
            const after = where.id?.gt ? String(where.id.gt) : null;
            const rows = state.stranded
              .filter((order: any) => (after === null ? true : String(order.id) > after))
              .sort((a: any, b: any) => String(a.id).localeCompare(String(b.id)));
            return rows.slice(0, args?.take ?? rows.length);
          }
          return [];
        }),
        findUnique: jest.fn(async () => null),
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
import { repairSellerLedger } from "../../apps/order-service/src/jobs/seller-ledger-repair.job";

const state = (prisma as any).__state;
const logger = jest.requireMock("@packages/libs/logs/structured-logger").createLogger();

// 2026-12-12 minus seven days, written out rather than computed so a widened window has to
// redden this line rather than move with it.
const NOW = new Date("2026-12-12T10:00:00.000Z");
const SEVEN_DAYS_EARLIER = "2026-12-05T10:00:00.000Z";

const strandedWhere = () =>
  state.orderWheres.find((w: any) => w?.paymentMethod === "Cash on Delivery" && w?.status === "Pending");

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
  state.orderWheres = [];
  state.stranded = [];
  logger.warning.mockClear();
  logger.info.mockClear();
});

afterEach(() => {
  jest.useRealTimers();
});

describe("the stranded-cash arm", () => {
  it("asks for delivered cash orders past the confirm window whose cash was never recorded", async () => {
    await repairSellerLedger();
    const where = strandedWhere();
    expect(where).toBeDefined();
    expect(where.deliveryStatus).toBe("Delivered");
    expect(where.deliveredAt.lte.toISOString()).toBe(SEVEN_DAYS_EARLIER);
    // Both optional columns go through unset(), so an absent field matches as well as a null.
    const flat = JSON.stringify(where.AND);
    expect(flat).toContain('"cashRemittedAt":null');
    expect(flat).toContain('"cashRemittedAt":{"isSet":false}');
    expect(flat).toContain('"deliveryDisputedAt":{"isSet":false}');
    // The sent stamp is what makes an order held rather than early: without it the order falls
    // through to the reminder arm and is still being asked, so it is not stranded.
    expect(flat).toContain('"deliveryConfirmReminderSentAt":{"isSet":true,"not":null}');
  });

  it("counts a stranded order and names it in one warning", async () => {
    state.stranded = [{ id: "64b7f0000000000000000aaa", deliveredAt: new Date("2026-12-02T10:00:00.000Z") }];
    const result = await repairSellerLedger();
    expect(result.strandedCashOrders).toBe(1);
    const warnings = logger.warning.mock.calls.map((call: any[]) => String(call[0])).filter((text: string) =>
      text.includes("STRANDED"),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("64b7f0000000000000000aaa (10d)");
    expect(warnings[0]).toContain("no cash recorded");
  });

  it("warns once for a backlog rather than once per order, and puts the whole list on the detail line", async () => {
    // This pass runs every thirty minutes. A line per stranded order on a real backlog is
    // hundreds of lines an hour and nobody reads any of them, which is the same as no warning.
    state.stranded = Array.from({ length: 12 }, (_, index) => ({
      id: `64b7f0000000000000000${String(index).padStart(3, "0")}`,
      deliveredAt: new Date("2026-12-02T10:00:00.000Z"),
    }));
    const result = await repairSellerLedger();
    expect(result.strandedCashOrders).toBe(12);
    // The arm walks orders without going through eachOrder, so its rows have to reach the run
    // record: `examined` is the only figure monitoring has for what this pass costs.
    expect(result.examined).toBe(12);
    const warnings = logger.warning.mock.calls.map((call: any[]) => String(call[0])).filter((text: string) =>
      text.includes("STRANDED"),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("12 delivered cash order(s)");
    expect(warnings[0]).toContain("and 2 more - the run-detail line lists up to 200 ids and counts the rest");
    const detail = logger.info.mock.calls.map((call: any[]) => String(call[0])).find((text: string) =>
      text.includes("stranded cash orders:"),
    );
    expect(detail).toBeDefined();
    // The detail line carries every id, including the two the warning elided.
    expect(String(detail)).toContain("64b7f0000000000000000011:10d");
  });

  it("caps the detail line above two hundred and still counts the whole backlog", async () => {
    // The bound has to hold at both ends, and a bound no case can detect is the thing this cut
    // exists to remove: with nothing above the cap, replacing the cap check with `true` left every
    // case green.
    state.stranded = Array.from({ length: 250 }, (_, index) => ({
      id: `64b7f0000000000000${String(index).padStart(4, "0")}`,
      deliveredAt: new Date("2026-12-02T10:00:00.000Z"),
    }));
    const result = await repairSellerLedger();
    expect(result.strandedCashOrders).toBe(250);
    expect(result.examined).toBe(250);
    const warnings = logger.warning.mock.calls.map((call: any[]) => String(call[0])).filter((text: string) =>
      text.includes("STRANDED"),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("250 delivered cash order(s)");
    expect(warnings[0]).toContain("and 240 more");
    // The phrase names what the detail line actually carries rather than promising it all.
    expect(warnings[0]).toContain("lists up to 200 ids and counts the rest");
    const detail = logger.info.mock.calls.map((call: any[]) => String(call[0])).find((text: string) =>
      text.includes("stranded cash orders:"),
    );
    expect(detail).toBeDefined();
    expect(String(detail)).toContain("and 50 more not listed (detail capped at 200)");
  });

  it("reports nothing when no order is stranded", async () => {
    const result = await repairSellerLedger();
    expect(result.strandedCashOrders).toBe(0);
    const stranded = logger.warning.mock.calls.filter((call: any[]) => String(call[0]).includes("STRANDED"));
    expect(stranded).toHaveLength(0);
  });
});
