// The `direction` column is a String in the schema and `string` in the generated client,
// so nothing below the writer constrains it. Two readers disagree about a third value:
// walletBalanceOf reads everything that is not "debit" as a credit, so the seller can
// withdraw the row, while the order totals read an exact "debit" and count the same row
// as never reversed. This file drives the real sync with a plan the planner would never
// produce - the shape a typo at one of the plan builders would have - and asserts the
// writer refuses it before any row is written. Then it reads the five write sites and
// fails if any of them spells the value by hand again.
import fs from "fs";
import path from "path";

jest.mock("@packages/libs/prisma", () => {
  const state: any = { rows: [], creates: 0 };
  const api = {
    orders: {
      findUnique: async () => state.order ?? null,
      findMany: async () => [],
    },
    shops: { findUnique: async () => ({ sellers: { releaseDelayDays: null } }) },
    ledger_entries: {
      findFirst: async () => null,
      findMany: async () => state.rows.map((r: any) => ({
        entryType: r.entryType,
        direction: r.direction,
        amountMinor: r.amountMinor,
        orderId: r.orderId ?? "o1",
      })),
      create: async ({ data }: any) => {
        state.creates += 1;
        state.rows.push({ ...data });
        return data;
      },
    },
  };
  (globalThis as any).__ledger = state;
  return { __esModule: true, default: api };
});

jest.mock("@packages/utils/seller-ledger", () => {
  const actual = jest.requireActual("@packages/utils/seller-ledger");
  return {
    ...actual,
    // The planner always produces one of the two values, so the only way to hand the
    // writer a third is to replace what it returns. `armed` keeps the control case
    // honest: without it the first test would be driving the override too.
    earningEntryFor: (order: any) => {
      const plan = actual.earningEntryFor(order);
      const state = (globalThis as any).__ledger;
      return plan && state.armed ? { ...plan, direction: state.poison } : plan;
    },
  };
});

const probe = () => (globalThis as any).__ledger;

/** A 500.00 card order the platform collected and delivered, so the seller earns 45,000. */
const order = () => ({
  id: "o1",
  shopId: "shop-1",
  status: "Paid",
  isDeleted: false,
  paymentMethod: "card",
  total: 500,
  platformFeeMinor: 5000,
  refundedMinor: null,
  refundStatus: null,
  refundUnattributedAt: null,
  fundsHeldBy: "platform",
  deliveryStatus: "Delivered",
  deliveredAt: new Date("2026-11-25T10:00:00Z"),
  deliveryConfirmedAt: null,
  cashRemittedAt: null,
});

let syncSellerLedgerForOrder: (orderId: string) => Promise<{ written: string[] }>;

beforeAll(() => {
  syncSellerLedgerForOrder = require("../../apps/order-service/src/utils/seller-ledger-write")
    .syncSellerLedgerForOrder;
});

beforeEach(() => {
  const state = probe();
  state.rows = [];
  state.creates = 0;
  state.order = order();
  state.armed = false;
  state.poison = "credit";
});

describe("the writer refuses a direction that is neither value", () => {
  it("writes the earning when the plan carries a real direction", async () => {
    const result = await syncSellerLedgerForOrder("o1");
    expect(result.written).toEqual(["order:o1:earning"]);
    expect(probe().rows).toHaveLength(1);
    expect(probe().rows[0].entryType).toBe("sale_earning");
    expect(probe().rows[0].direction).toBe("credit");
  });

  it("throws on a misspelled direction and writes nothing", async () => {
    probe().armed = true;
    probe().poison = "Debit";
    await expect(syncSellerLedgerForOrder("o1")).rejects.toThrow(
      'direction must be "credit" or "debit", got "Debit"',
    );
    // The row would have been money the seller can withdraw and a reversal nobody
    // recorded, so the failure that matters is that it never reached the collection.
    expect(probe().creates).toBe(0);
    expect(probe().rows).toHaveLength(0);
  });

  it("throws when the plan carries no direction at all", async () => {
    probe().armed = true;
    probe().poison = undefined;
    await expect(syncSellerLedgerForOrder("o1")).rejects.toThrow(
      "direction must be \"credit\" or \"debit\", got undefined",
    );
    expect(probe().creates).toBe(0);
  });

  it("does not take the duplicate-key path for a refused direction", async () => {
    // A create that answers "already written" would hide a refusal behind the
    // idempotency arm, so the refusal has to happen before the write is attempted.
    probe().armed = true;
    probe().poison = " credit";
    await expect(syncSellerLedgerForOrder("o1")).rejects.toThrow(/must be "credit" or "debit"/);
    expect(probe().creates).toBe(0);
  });
});

describe("ledgerDirectionOf", () => {
  const { ledgerDirectionOf, LEDGER_DIRECTION } = require("@packages/utils/seller-ledger");

  it("returns the two values unchanged", () => {
    expect(ledgerDirectionOf("credit")).toBe("credit");
    expect(ledgerDirectionOf("debit")).toBe("debit");
    expect(ledgerDirectionOf(LEDGER_DIRECTION.debit)).toBe("debit");
  });

  it.each([
    ["Credit"],
    ["DEBIT"],
    ["debits"],
    [" debit"],
    [""],
    [null],
    [undefined],
    [1],
    [true],
    [["credit"]],
  ])("refuses %p", (value) => {
    expect(() => ledgerDirectionOf(value)).toThrow(/must be "credit" or "debit"/);
  });

  it("names the value it refused, so the log says which typo it was", () => {
    expect(() => ledgerDirectionOf("Debit")).toThrow('got "Debit"');
  });
});

describe("every write site spells the direction from the constant", () => {
  const ROOT = path.resolve(__dirname, "../..");

  // The four creates below the funnel are raw Prisma writes, so the type reaches none
  // of them: a literal there compiles whatever it says. The planner's own builders are
  // left out on purpose - they return PlannedEntry, whose direction is the two-value
  // type, so a typo in that file is already a compile error.
  const WRITE_SITES = [
    "apps/order-service/src/utils/seller-ledger-write.ts",
    "apps/order-service/src/utils/withdrawal-decide.ts",
    "apps/order-service/src/utils/case-decision.ts",
    "apps/order-service/src/controllers/order/orders.ts",
  ];

  const stripComments = (source: string) =>
    source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  it.each(WRITE_SITES)("%s", (file) => {
    const source = stripComments(fs.readFileSync(path.join(ROOT, file), "utf8"));
    expect(source).not.toMatch(/direction:\s*["'`](credit|debit)["'`]/);
  });

  it("goes through the constant at the four direct creates", () => {
    const creates = [
      "apps/order-service/src/utils/withdrawal-decide.ts",
      "apps/order-service/src/utils/case-decision.ts",
      "apps/order-service/src/controllers/order/orders.ts",
    ];
    for (const file of creates) {
      const source = stripComments(fs.readFileSync(path.join(ROOT, file), "utf8"));
      expect(source).toMatch(/direction:\s*LEDGER_DIRECTION\.debit/);
      expect(source).toMatch(/import \{[^}]*LEDGER_DIRECTION[^}]*\} from "@packages\/utils\/seller-ledger"/);
    }
  });

  it("checks the plan's direction in the funnel", () => {
    const source = stripComments(
      fs.readFileSync(path.join(ROOT, "apps/order-service/src/utils/seller-ledger-write.ts"), "utf8"),
    );
    expect(source).toMatch(/ledgerDirectionOf\(plan\.direction\)/);
    expect(source).toMatch(/^\s*direction,$/m);
  });
});
