/**
 * Two syncs racing on the same order, with the database stubbed.
 *
 * The integration case cannot bite here: both racers read the same order, so the
 * loser's owed amount equals the winner's and dropping it changes nothing. This
 * file makes the two racers disagree on purpose - a different refundedMinor per
 * sync - and holds their first read until both have arrived, so both compute the
 * same sequence number and one of them has to lose the insert.
 *
 * No replica set: the unique index is stubbed by the create mock, which throws the
 * same duplicate-key error the driver does.
 */
jest.mock("@packages/libs/prisma", () => {
  const state: any = { rows: [], findManyCalls: 0, waiters: [], snapshots: [], race: false };
  const api = {
    // One snapshot per sync, in call order: the two racers deliberately disagree
    // about how much has been refunded, which is what makes a dropped debit visible.
    orders: {
      findUnique: async () => state.snapshots.shift() ?? null,
      // The coupon read asks by id; the unattributed read asks for the shop's paid
      // orders. Answering the wrong one made the zero-total case pass for nothing.
      findMany: async (args: any) =>
        args?.where?.id ? (state.earningOrders ?? []) : (state.paidOrders ?? []),
      // Both readers go to the raw path, so the double answers the pipeline it is handed: the
      // unattributed read is the one that matches `status: "Paid"`, and the coupon read wants the
      // orders that carry an earning row - which the server decides in the pipeline, so this
      // answers them with one attached.
      aggregateRaw: async ({ pipeline }: any) => {
        const wantsPaid = JSON.stringify(pipeline).includes('"status":"Paid"');
        const rows = wantsPaid ? (state.paidOrders ?? []) : (state.earningOrders ?? []);
        return rows.map((row: any) => ({
          _id: row.id,
          ...row,
          ...(wantsPaid ? {} : { earningRows: [{ _id: "row-1" }] }),
        }));
      },
    },
    // Declared, not defaulted: see the note in seller-ledger-malformed-row.spec.ts. No payment in
    // this file carries a drift, so the answer is the empty set.
    payment_drifts: { findMany: async () => [] },
    shops: { findUnique: async () => ({ sellers: { releaseDelayDays: null } }) },
    // The ledger writer plans a chargeback per dispute and reads this record before it
    // picks an arm (rows 1434, 1437). No order in this file carries a dispute - these are
    // card refunds racing and a coupon claim - so empty is the answer, and the chargeback
    // arms are pinned in chargeback-per-dispute.spec.ts and seller-ledger-direction.spec.ts.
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
      // The unattributed read asks for the shop's oldest row first.
      findFirst: async () => (state.rows.length > 0 ? { createdAt: new Date("2026-11-01T00:00:00Z") } : null),
      // The same read through the raw path: the ledger's first row, or nothing when the shop has
      // no rows at all - which is the case the guard is about.
      aggregateRaw: async () =>
        state.rows.length > 0 ? [{ createdAt: new Date("2026-11-01T00:00:00Z") }] : [],
      findMany: async (args: any) => {
        // The coupon read asks for orders by id; the ledger reads ask for rows.
        if (args?.where?.id) return state.earningOrders ?? [];
        state.findManyCalls += 1;
        // The barrier: hold each racer's read until both have arrived, so both see
        // the same rows and compute the same next sequence number. Without it the
        // syncs do not overlap and the case tests nothing.
        if (state.race && state.findManyCalls <= 2) {
          await new Promise<void>((resolve) => {
            state.waiters.push(resolve);
            if (state.waiters.length === 2) state.waiters.forEach((r: any) => r());
          });
        }
        return state.rows.map((r: any) => ({
          entryType: r.entryType,
          direction: r.direction,
          amountMinor: r.amountMinor,
          orderId: r.orderId ?? "o1",
        }));
      },
      create: async ({ data }: any) => {
        if (state.rows.some((r: any) => r.idempotencyKey === data.idempotencyKey)) {
          const error: any = new Error("E11000 duplicate key");
          error.code = "P2002";
          throw error;
        }
        state.rows.push({ ...data });
        return data;
      },
    },
  };
  (globalThis as any).__probe = state;
  return { __esModule: true, default: api };
});

const probe = () => (globalThis as any).__probe;

/** A 500.00 card order the platform collected, delivered, so the seller earns 45,000. */
const order = (refundedMinor: number | null, refundStatus: string | null) => ({
  id: "o1",
  shopId: "shop-1",
  status: "Paid",
  isDeleted: false,
  paymentMethod: "card",
  total: 500,
  platformFeeMinor: 5000,
  refundedMinor,
  refundStatus,
  refundUnattributedAt: null,
  fundsHeldBy: "platform",
  deliveryStatus: "Delivered",
  // The sale, where the release clock starts. Two days before the delivery, so the sale clock runs out
  // long before the delivery floor and the floor is what dates the earning in this fixture.
  createdAt: new Date("2026-11-20T10:00:00Z"),
  deliveredAt: new Date("2026-11-25T10:00:00Z"),
  deliveryConfirmedAt: null,
  cashRemittedAt: null,
});

let syncSellerLedgerForOrder: (
  orderId: string,
  options?: { refundEventId?: string; refundSettled?: boolean },
) => Promise<{ written: string[] }>;

beforeAll(() => {
  syncSellerLedgerForOrder = require("../../apps/order-service/src/utils/seller-ledger-write")
    .syncSellerLedgerForOrder;
});

const reset = () => {
  const state = probe();
  state.rows = [];
  state.snapshots = [];
  state.findManyCalls = 0;
  state.waiters = [];
  state.race = false;
};

const reversals = () =>
  probe()
    .rows.filter((row: any) => row.entryType === "sale_reversal")
    .map((row: any) => row.amountMinor)
    .sort((a: number, b: number) => a - b);

describe("two syncs racing on one order", () => {
  it("keeps both debits when the two racers read different refund totals", async () => {
    reset();
    // The earning first, on its own, so the order starts with a credit to reverse.
    probe().snapshots = [order(null, null)];
    await syncSellerLedgerForOrder("o1");
    expect(reversals()).toEqual([]);

    // Now two racers that disagree: 100.00 refunded in one, 400.00 in the other.
    probe().race = true;
    probe().findManyCalls = 0;
    probe().snapshots = [order(10000, "refunded"), order(40000, "refunded")];
    await Promise.all([syncSellerLedgerForOrder("o1"), syncSellerLedgerForOrder("o1")]);

    // 45,000 earned; 100.00 back leaves 36,000, 400.00 back leaves 9,000. Both
    // debits must be on the ledger, at two different keys.
    expect(reversals()).toEqual([9000, 27000]);
    expect(reversals().reduce((sum: number, amount: number) => sum + amount, 0)).toBe(36000);
    const keys = probe().rows.filter((row: any) => row.entryType === "sale_reversal").map((row: any) => row.idempotencyKey);
    expect(keys.sort()).toEqual(["order:o1:reversal:1", "order:o1:reversal:2"]);
  });

  it("writes one debit when the two racers read the same total", async () => {
    // This one cannot bite: equal amounts make a dropped loser indistinguishable
    // from a winner that already wrote the money. It is here to pin the ordinary
    // case, and the case above is the one that catches a lost debit.
    reset();
    probe().snapshots = [order(null, null)];
    await syncSellerLedgerForOrder("o1");

    probe().race = true;
    probe().findManyCalls = 0;
    probe().snapshots = [order(10000, "refunded"), order(10000, "refunded")];
    await Promise.all([syncSellerLedgerForOrder("o1"), syncSellerLedgerForOrder("o1")]);

    expect(reversals()).toEqual([9000]);
  });
});

describe("the unattributed guard", () => {
  it("reports nothing when the shop has no ledger row, instead of reading every order", async () => {
    // Without this guard the read is unbounded over every Paid order the shop ever
    // had, which is exactly the day-one case: the wallet starts empty and the shop
    // may have years of orders behind it. Deleting the guard must fail here, not
    // only in the integration run that needs a mongod.
    reset();
    probe().paidOrders = [
      { ...order(null, null), id: "o9", fundsHeldBy: null, total: 500, platformFeeMinor: 5000 },
    ];
    const { unattributedMinorForShop } = require("../../apps/order-service/src/utils/seller-ledger-write");
    expect(await unattributedMinorForShop("shop-1")).toEqual({ minor: 0, count: 0, orderIds: [] });
  });
});

describe("the coupon line on an order worth nothing", () => {
  it("contributes nothing and does not throw", async () => {
    reset();
    // A zero-total order with a discount above zero is the branch that used to read
    // a fraction defined below it. It earns the seller nothing, so it costs them
    // nothing on the coupon line either.
    probe().rows = [
      { entryType: "sale_earning", direction: "credit", amountMinor: 0, idempotencyKey: "order:o0:earning", orderId: "o0" },
    ];
    probe().earningOrders = [{ id: "o0", discountAmount: 25, total: 0, refundedMinor: 0 }];
    const { discountMinorForShop } = require("../../apps/order-service/src/utils/seller-ledger-write");
    expect(await discountMinorForShop("shop-1")).toBe(0);
  });
});

// The settled view is the function that makes a partial refund reverse anything at
// all, and until now only one integration case measured it. These three pin it
// where a unit run sees it: the same order, the same rows, and the option as the
// only difference between a reversal and nothing.
describe("the settled view a caller earns by watching the refund settle", () => {
  const earning = () => ({
    entryType: "sale_earning",
    direction: "credit",
    amountMinor: 45000,
    idempotencyKey: "order:o1:earning",
    orderId: "o1",
  });
  const reversals = () => probe().rows.filter((row: any) => row.entryType === "sale_reversal");

  beforeEach(() => {
    const state = probe();
    state.rows = [];
    state.findManyCalls = 0;
    state.waiters = [];
    state.snapshots = [];
    state.race = false;
  });

  it("reverses the refunded share when the caller says it watched the refund settle", async () => {
    probe().rows = [earning()];
    probe().snapshots = [order(10000, null)];

    await syncSellerLedgerForOrder("o1", { refundEventId: "re_1", refundSettled: true });

    expect(reversals()).toHaveLength(1);
    expect(reversals()[0].amountMinor).toBe(9000);
    expect(reversals()[0].idempotencyKey).toBe("order:o1:reversal:re_1");
  });

  it("writes nothing without it, because the order still says it was not refunded", async () => {
    probe().rows = [earning()];
    probe().snapshots = [order(10000, null)];

    await syncSellerLedgerForOrder("o1", { refundEventId: "re_1" });

    expect(reversals()).toHaveLength(0);
  });

  it("writes no second row when the same settled refund is synced again", async () => {
    probe().rows = [earning()];
    probe().snapshots = [order(10000, null), order(10000, null)];

    await syncSellerLedgerForOrder("o1", { refundEventId: "re_1", refundSettled: true });
    await syncSellerLedgerForOrder("o1", { refundEventId: "re_1", refundSettled: true });

    expect(reversals()).toHaveLength(1);
  });
});
