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
    // The writer plans both chargeback arms from the dispute record, so a fake without
    // this collection is a fake the real writer cannot run against. Empty is the honest
    // default here: this spec is about the direction column, on an order with no dispute.
    chargeback_disputes: { findMany: async () => [] },
    // The writer inserts with findAndModify on the idempotency key, so the call reports which arm it
    // took instead of leaving the caller to infer it from the row. The double answers the query it was
    // handed: the key comes from `query`, a call carrying no key throws, a row already under the key
    // answers updatedExisting: true, and a new row is written and answers false. The raw command is a
    // member of the client, not of a collection, because that is how the writer calls it.
    $runCommandRaw: async (command: any) => {
      if (command?.findAndModify !== "ledger_entries") {
        throw new Error(`the ledger double does not answer ${JSON.stringify(Object.keys(command ?? {}))}`);
      }
      const key = command?.query?.idempotencyKey;
      if (typeof key !== "string" || !key) {
        throw new Error("ledger_entries.findAndModify was called without a query on idempotencyKey");
      }
      const existing = state.rows.find((row: any) => row.idempotencyKey === key);
      if (existing) return { value: existing, lastErrorObject: { updatedExisting: true, n: 1 }, ok: 1 };
      // The raw command carries ids in Mongo's `{ $oid }` form; the rest of the double, and the
      // writer's own reads, compare them as strings. Storing them as they arrive would make every row
      // this double writes invisible to the reads that follow it.
      const set = command.update.$setOnInsert;
      // Fail closed on the document, not open: a bare Date where the writer sends `{ $date }` is a
      // string by the time the server sees it, and every later read of that column fails on it. A double
      // that accepted both shapes would let the regression back in with every unit case green, which is
      // the one thing this arm exists to prevent.
      if (set?.availableAt !== null && set?.availableAt !== undefined && typeof set.availableAt?.$date !== "string") {
        throw new Error(
          `ledger_entries.findAndModify sent availableAt as ${JSON.stringify(set.availableAt)}; a real write sends { $date: <iso> } because the raw command serialises a Date to a string`,
        );
      }
            if (typeof set?.createdAt?.$date !== "string") {
        throw new Error(`ledger_entries.findAndModify sent createdAt as ${JSON.stringify(set?.createdAt)}; the model defaults it, so a raw insert has to write { $date: <iso> }`);
      }
      if (typeof set?.currency !== "string") {
        throw new Error(`ledger_entries.findAndModify sent currency as ${JSON.stringify(set?.currency)}; the model defaults it to "EGP" and a raw insert has to write it`);
      }
if (set?.orderId !== undefined && typeof set.orderId?.$oid !== "string") {
        throw new Error(`ledger_entries.findAndModify sent orderId as ${JSON.stringify(set.orderId)}; a real write sends { $oid: <id> }`);
      }
      const row = {
        ...set,
        orderId: set?.orderId?.$oid ?? set?.orderId,
        // The raw command carries dates as extended JSON; the rest of the double, and the
        // writer's own reads, want a Date. A string here is a column Prisma cannot convert back.
        availableAt: set?.availableAt?.$date ? new Date(set.availableAt.$date) : set?.availableAt,
        shopId: set?.shopId?.$oid ?? set?.shopId,
        _id: `le_${state.rows.length + 1}`,
      };
      state.rows.push(row);
      return { value: row, lastErrorObject: { updatedExisting: false, upserted: row._id, n: 1 }, ok: 1 };
    },

    ledger_entries: {

      // matched instead of inserted, so no duplicate-key error is left to abort the caller's
      // transaction. It answers the query it was handed, not just the payload - the key comes from
      // `where`, and a call whose where names no key throws rather than writing something
      // plausible. The row it would have created is the row this double's own create writes.
      upsert: async function (this: any, args: any) {
        const key = args?.where?.idempotencyKey;
        if (typeof key !== "string" || !key) {
          throw new Error("ledger_entries.upsert was called without a where on idempotencyKey");
        }
        const existing = state.rows.find((row: any) => row.idempotencyKey === key);
        if (existing) return existing;
        return this.create({ data: args.create });
      },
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
  // The sale, where the release clock starts.
  createdAt: new Date("2026-11-20T10:00:00Z"),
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

describe("every direct create spells the direction from the constant", () => {
  const ROOT = path.resolve(__dirname, "../..");
  // The funnel writes the shorthand `direction,` from a value it computed, so it is not a
  // direct create and has its own case below. Everything else that creates a ledger row is
  // discovered by scanning the tree, not listed here: a site added in a new file is exactly
  // the case a hardcoded list would miss, and this test exists for the site nobody remembers.
  const FUNNEL = "apps/order-service/src/utils/seller-ledger-write.ts";
  const SCAN_ROOTS = ["apps", "packages"];
  // The value inside one create's data, captured per create rather than per file: a file
  // with three creates was covered once by a per-file match, so changing one of the three
  // was silent. It also catches a value that is neither constant, which a negative match on
  // the two correct spellings never did - `"Debit"` is not the shape it forbade.
  const CREATE = /ledger_entries\.create\(\{[\s\S]{0,400}?direction:\s*([^,\n]+)/g;

  const tsFiles = (dir: string, out: string[] = []): string[] => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) tsFiles(full, out);
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".spec.ts")) out.push(full);
    }
    return out;
  };

  const createsOutsideFunnel = () => {
    const found: { file: string; value: string }[] = [];
    for (const root of SCAN_ROOTS) {
      for (const file of tsFiles(path.join(ROOT, root))) {
        const relative = path.relative(ROOT, file);
        if (relative === FUNNEL) continue;
        const source = fs.readFileSync(file, "utf8");
        const createCount = (source.match(/ledger_entries\.create\(/g) || []).length;
        if (!createCount) continue;
        const matches = [...source.matchAll(CREATE)];
        // A create whose data does not carry a direction would drop out of the loop and be
        // checked by nothing, so the capture has to account for every create in the file.
        expect({ file: relative, captured: matches.length }).toEqual({
          file: relative,
          captured: createCount,
        });
        for (const match of matches) found.push({ file: relative, value: match[1].trim() });
      }
    }
    return found;
  };

  it("checks every direct create in the tree, including one in a file added later", () => {
    const sites = createsOutsideFunnel();
    // Five today: three in case-decision.ts, one in withdrawal-decide.ts, one in orders.ts.
    // The count and the file list are asserted so a sixth site is a deliberate change to
    // this case rather than a site that quietly passes.
    expect(sites.length).toBe(5);
    expect([...new Set(sites.map((site) => site.file))].sort()).toEqual([
      "apps/order-service/src/controllers/order/orders.ts",
      "apps/order-service/src/utils/case-decision.ts",
      "apps/order-service/src/utils/withdrawal-decide.ts",
    ]);
    for (const site of sites) {
      // The file and the value in one assertion, so a failure says which create moved.
      expect(`${site.file}: ${site.value}`).toMatch(/^[^:]+: LEDGER_DIRECTION\.(credit|debit)$/);
    }
  });

  it("goes through the constant at the funnel, which passes the checked value", () => {
    const source = fs
      .readFileSync(path.join(ROOT, FUNNEL), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(source).toMatch(/const direction = ledgerDirectionOf\(plan\.direction\);/);
    expect(source).toMatch(/^\s*direction,$/m);
  });
});

describe("walletBalanceOf on a direction it cannot read", () => {
  const { walletBalanceOf } = require("@packages/utils/seller-ledger");
  const PAST = new Date("2026-12-01T00:00:00.000Z");
  const NOW = new Date("2026-12-10T12:00:00.000Z");
  // Stated zeros: this fixture has no hold, no pending request and no reserved refund, and the
  // balance refuses to price itself without them (packages/utils/seller-ledger.ts walletBalanceOf).
  const options = { now: NOW, heldMinor: 0, pendingRequestMinor: 0, refundReservedMinor: 0 };

  // The shape the live stack produced: a 500.00 credit, a 100.00 debit, and a row whose
  // direction is a third value. The classified rows alone are 400.00.
  const credit = { entryType: "sale_earning", direction: "credit", amountMinor: 500_00, availableAt: PAST, orderId: "o1" };
  const debit = { entryType: "sale_reversal", direction: "debit", amountMinor: 100_00, availableAt: PAST, orderId: "o1" };
  const unreadable = { entryType: "sale_earning", direction: "transfer", amountMinor: 200_00, availableAt: PAST, orderId: "o2" };

  it("counts it in neither total", () => {
    // Not a credit, so it is not spending power; not a debit, so it is not money the shop
    // owes. It is a row this reader cannot classify, and the only safe reading of that is
    // to leave it out of both figures rather than pick the direction that pays money out.
    const balance = walletBalanceOf([credit, debit, unreadable], options);

    // gross earned is credits less reversals and chargebacks, so the 100.00 reversal comes
    // off both figures; available takes it off a second time only in the sense that the
    // debit is subtracted there and not here.
    expect(balance.grossEarnedMinor).toBe(400_00);
    expect(balance.availableMinor).toBe(400_00);
  });

  it("leaves every figure equal to the classified rows alone", () => {
    // The whole object, not two fields: an unreadable row must not move a figure through a
    // side door either - pending release, the owed shortfall, or the withdrawn total.
    expect(walletBalanceOf([credit, debit, unreadable], options)).toEqual(
      walletBalanceOf([credit, debit], options),
    );
  });

  it("counts a row written before the column existed as a credit", () => {
    // The control that keeps this from being a different rule: an ABSENT direction is a row
    // from before the column, and every row before it was a credit. Only a value that is
    // there and unreadable is excluded.
    const before = { entryType: "sale_earning", amountMinor: 200_00, availableAt: PAST, orderId: "o2" };

    const balance = walletBalanceOf([credit, debit, before], options);

    expect(balance.grossEarnedMinor).toBe(600_00);
    expect(balance.availableMinor).toBe(600_00);
  });
});
