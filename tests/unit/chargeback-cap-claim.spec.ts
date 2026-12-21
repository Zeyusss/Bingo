// Rows 1434 and 1437, the concurrency half.
//
// The debit is planned from what the wallet still holds for the order, so a plan read before
// the write is a read another pass can invalidate. Two `charge.dispute.created` deliveries for
// two disputes on one order, synced at the same time, each read nothing charged back and each
// debited the whole earning under its own per-dispute key: twice the seller's earning for one
// sale, with no refusal row to show it. The per-order key used to make the second write a
// duplicate by accident; the per-dispute keys are right and the accident went with them.
//
// What bounds it now is a conditional increment on one document per order, which Mongo applies
// as a single atomic write: the loser's filter no longer matches, and it records the shortfall
// instead of taking money that is not there. These cases drive the real writer against a fake
// whose counter applies the filter and the increment together, the way the database does.
jest.mock("@packages/libs/prisma", () => {
  const state: any = {
    rows: [],
    disputes: [],
    refusals: [],
    caps: new Map<string, { earningMinor: number; takenMinor: number }>(),
    disputeQueue: [] as any[],
    order: null,
    failCreateFor: null as string | null,
  };
  const api = {
    orders: { findUnique: async () => state.order, findMany: async () => [] },
    shops: { findUnique: async () => ({ sellers: { releaseDelayDays: null } }) },
    chargeback_disputes: {
      // One answer per pass, in call order, so two passes can carry one dispute each the way
      // two deliveries do.
      findMany: async () => {
        const next = state.disputeQueue.length > 0 ? state.disputeQueue.shift() : state.disputes;
        return next.map((d: any) => ({ ...d }));
      },
    },
    chargeback_caps: {
      upsert: async ({ where, create }: any) => {
        if (!state.caps.has(where.orderId)) state.caps.set(where.orderId, { ...create });
        return state.caps.get(where.orderId);
      },
      findUnique: async ({ where }: any) => {
        const row = state.caps.get(where.orderId);
        return row ? { ...row } : null;
      },
      // One atomic write: the filter and the increment are applied together, which is the
      // whole reason this collection exists.
      updateMany: async ({ where, data }: any) => {
        const row = state.caps.get(where.orderId);
        if (!row) return { count: 0 };
        const lte = where?.takenMinor?.lte;
        if (lte !== undefined && !(row.takenMinor <= lte)) return { count: 0 };
        const gte = where?.takenMinor?.gte;
        if (gte !== undefined && !(row.takenMinor >= gte)) return { count: 0 };
        if (typeof where?.takenMinor === "number" && row.takenMinor !== where.takenMinor) return { count: 0 };
        if (typeof data?.takenMinor === "number") row.takenMinor = data.takenMinor;
        if (data?.takenMinor?.increment !== undefined) row.takenMinor += data.takenMinor.increment;
        if (data?.takenMinor?.decrement !== undefined) row.takenMinor -= data.takenMinor.decrement;
        return { count: 1 };
      },
    },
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
      // The injected failure the create used to carry. It moves here with the write: the writer now
      // reaches the collection through this command, so a case that makes one movement's write throw
      // has to arm this call or it arms nothing.
      if (state.failCreateFor && key === state.failCreateFor) {
        state.failCreateFor = null;
        const error: any = new Error("mongo write failed");
        error.code = "P2010";
        throw error;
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
      findMany: async () => state.rows.map((r: any) => ({ ...r })),
      create: async ({ data }: any) => {
        if (state.failCreateFor && data.idempotencyKey === state.failCreateFor) {
          state.failCreateFor = null;
          const error: any = new Error("mongo write failed");
          error.code = "P2010";
          throw error;
        }
        if (state.rows.some((row: any) => row.idempotencyKey === data.idempotencyKey)) {
          const error: any = new Error("duplicate key");
          error.code = "P2002";
          throw error;
        }
        state.rows.push({ ...data, orderId: data.orderId ?? "o1" });
        return data;
      },
    },
    ledger_refusals: {
      // The unique index the service asserts at boot: (orderId, movementKey, reason). A fake
      // that appends every create cannot show a duplicate refusal, which is the failure this
      // collection is one index away from.
      create: async ({ data }: any) => {
        const duplicate = state.refusals.some(
          (row: any) =>
            row.orderId === data.orderId &&
            row.movementKey === data.movementKey &&
            row.reason === data.reason,
        );
        if (duplicate) {
          const error: any = new Error("duplicate key");
          error.code = "P2002";
          throw error;
        }
        state.refusals.push({ ...data });
        return data;
      },
    },
  };
  (globalThis as any).__capclaim = state;
  return { __esModule: true, default: api };
});

import { chargebackWonEntryForDispute } from "@packages/utils/seller-ledger";
import { syncSellerLedgerForOrder } from "../../apps/order-service/src/utils/seller-ledger-write";

const state = () => (globalThis as any).__capclaim;

/** A 500.00 card order the platform collected and delivered: the seller earned 45,000. */
const order = () => ({
  id: "o1",
  shopId: "shop-1",
  status: "Paid",
  isDeleted: false,
  paymentMethod: "card",
  total: 500,
  platformFeeMinor: 5000,
  platformFeeRecordedAt: new Date("2026-11-20T10:00:00Z"),
  refundedMinor: null,
  refundSettledMinor: null,
  refundStatus: null,
  refundUnattributedAt: null,
  fundsHeldBy: "platform",
  chargebackLostAt: null,
  chargebackLostMinor: null,
  deliveryStatus: "Delivered",
  deliveredAt: new Date("2026-11-25T10:00:00Z"),
  deliveryConfirmedAt: new Date("2026-11-25T10:00:00Z"),
  cashRemittedAt: null,
});

// `providerAmountMinor` rides along on the dispute rows the writer selects, and the
// shortfall it records is priced from it, so the fixture has to be able to state it.
const reset = (
  disputes: Array<{ disputeId: string; state: string; providerAmountMinor?: number | null }>,
  rows: any[] = [],
) => {
  const s = state();
  s.order = order();
  s.disputes = disputes;
  s.rows = [
    {
      entryType: "sale_earning",
      direction: "credit",
      amountMinor: 45_000,
      idempotencyKey: "order:o1:earning",
      availableAt: new Date("2026-12-02T10:00:00Z"),
      orderId: "o1",
    },
    ...rows,
  ];
  s.refusals = [];
  s.caps = new Map();
  s.disputeQueue = disputes.map((dispute) => [dispute]);
  s.failCreateFor = null;
};

const chargebackDebits = () =>
  state().rows.filter((row: any) => row.entryType === "chargeback_loss");
const debitedTotal = () =>
  chargebackDebits().reduce((sum: number, row: any) => sum + row.amountMinor, 0);

describe("a per-order debit with no dispute row behind it", () => {
  // The legacy shape: a chargeback the bank took, recorded as one per-order debit, with no
  // dispute row on the order and both loss markers cleared. Nothing on the row says whether
  // that money came back, and the case-reservation flow this arm was written for never stamps
  // "disputed" - so clear markers are not a win, they are silence.
  const legacy = (extra: Record<string, unknown> = {}) => {
    reset([]);
    const debit = {
      entryType: "chargeback_loss",
      direction: "debit",
      amountMinor: 45_000,
      idempotencyKey: "order:o1:chargeback",
      availableAt: new Date("2026-12-05T10:00:00Z"),
      orderId: "o1",
    };
    state().rows = [state().rows[0], debit];
    state().order = { ...order(), ...extra };
    return debit;
  };
  const reversals = () =>
    state().rows.filter((row: any) => row.entryType === "chargeback_reversal");

  it("keeps the debit and writes no credit on a sync", async () => {
    legacy();

    await syncSellerLedgerForOrder("o1");

    expect(chargebackDebits()).toHaveLength(1);
    expect(chargebackDebits()[0].idempotencyKey).toBe("order:o1:chargeback");
    expect(reversals()).toEqual([]);
    expect(state().rows.map((row: any) => row.idempotencyKey)).toEqual([
      "order:o1:earning",
      "order:o1:chargeback",
    ]);
  });

  it("still writes no credit when the loss marker is set", async () => {
    legacy({ chargebackLostAt: new Date("2026-12-05T10:00:00Z"), chargebackLostMinor: 45_000 });

    await syncSellerLedgerForOrder("o1");
    await syncSellerLedgerForOrder("o1");

    expect(chargebackDebits()).toHaveLength(1);
    expect(reversals()).toEqual([]);
  });
});

describe("the cap is claimed, not read", () => {
  it("debits one dispute's earning and leaves the counter at it", async () => {
    reset([{ disputeId: "dp_A", state: "lost" }]);

    await syncSellerLedgerForOrder("o1");

    expect(chargebackDebits()).toHaveLength(1);
    expect(chargebackDebits()[0].idempotencyKey).toBe("order:o1:chargeback:dp_A");
    expect(debitedTotal()).toBe(45_000);
    expect(state().caps.get("o1").takenMinor).toBe(45_000);
    expect(state().refusals).toEqual([]);
  });

  it("cannot debit the earning twice when two passes run at once for two disputes", async () => {
    // The interleaving the reviewer measured: both passes read the ledger before either
    // writes, so both plans say the whole earning is available. The claim is what decides.
    reset([
      { disputeId: "dp_A", state: "open" },
      { disputeId: "dp_B", state: "open" },
    ]);

    await Promise.all([syncSellerLedgerForOrder("o1"), syncSellerLedgerForOrder("o1")]);

    // One earning taken, in either order, and the other dispute recorded rather than
    // debited a second time.
    expect(debitedTotal()).toBe(45_000);
    expect(chargebackDebits()).toHaveLength(1);
    const refusals = state().refusals.filter(
      (row: any) => row.reason === "chargeback-exceeds-earning",
    );
    expect(refusals).toHaveLength(1);
    // The event carried no amount for the loser, so its row says the loss could not be
    // priced rather than stating the earning as if the bank had taken it.
    expect(refusals[0].amountUnknown).toBe(true);
    expect(refusals[0].movementKey).not.toBe(chargebackDebits()[0].idempotencyKey);
    expect(state().caps.get("o1").takenMinor).toBe(45_000);
  });

  it("gives the claim back when the debit it was made for was already written", async () => {
    // A redelivery: the debit is in the wallet under the dispute's key, so the plan asks for
    // nothing and nothing is claimed. A claim that did not become a debit must not sit on the
    // counter, or it would refuse a later dispute the wallet can still cover.
    reset([{ disputeId: "dp_A", state: "lost" }], [
      {
        entryType: "chargeback_loss",
        direction: "debit",
        amountMinor: 45_000,
        idempotencyKey: "order:o1:chargeback:dp_A",
        availableAt: null,
        orderId: "o1",
      },
    ]);

    await syncSellerLedgerForOrder("o1");
    await syncSellerLedgerForOrder("o1");

    expect(chargebackDebits()).toHaveLength(1);
    expect(state().refusals).toEqual([]);
    expect(state().caps.get("o1")?.takenMinor ?? 0).toBeLessThanOrEqual(45_000);
  });
});

describe("a per-order debit on an order that now carries two disputes", () => {
  const legacyDebitRow = (amountMinor: number) => ({
    entryType: "chargeback_loss",
    direction: "debit",
    amountMinor,
    idempotencyKey: "order:o1:chargeback",
    availableAt: null,
    orderId: "o1",
  });
  const bothDisputes = () => {
    state().disputeQueue = [
      [
        { disputeId: "dp_A", state: "lost" },
        { disputeId: "dp_B", state: "lost" },
      ],
    ];
  };

  it("counts the per-order loss as capacity, so the disputes only share what is left", async () => {
    // The counter is created carrying what the ledger already shows taken. Started at zero it
    // would hand out room the per-order row has already spent, which is the same money given
    // up twice - the thing this collection exists to stop.
    reset([{ disputeId: "dp_A", state: "lost" }], [legacyDebitRow(20_000)]);
    bothDisputes();

    await syncSellerLedgerForOrder("o1");

    // 20,000 the per-order row already took, then the 25,000 left for the first dispute; the
    // second dispute finds the earning gone and is refused rather than debited.
    expect(debitedTotal()).toBe(45_000);
    expect(state().caps.get("o1").takenMinor).toBe(45_000);
    // Two rows and two different things, under two different reasons: the per-order loss,
    // which belongs to no dispute and is money the wallet already paid, and the dispute the
    // wallet could not pay, whose loss nobody can price because the event carried no amount.
    expect(state().refusals).toHaveLength(2);
    const perOrder = state().refusals.find(
      (row: any) => row.movementKey === "order:o1:chargeback",
    );
    expect(perOrder?.amountMinor).toBe(20_000);
    expect(perOrder?.reason).toBe("chargeback-per-order-loss");
    const dispute = state().refusals.find(
      (row: any) => row.movementKey === "order:o1:chargeback:dp_B",
    );
    expect(dispute?.reason).toBe("chargeback-exceeds-earning");
    expect(dispute?.amountUnknown).toBe(true);
  });

});

describe("the per-order row's figure", () => {
  it("states the per-order loss, not everything the order's wallet ever gave up", async () => {
    // 20,000 was given up under the per-order key; 25,000 was given up under dp_A's key and is
    // a debit in the wallet, not a loss the platform carried. The row that names the per-order
    // loss has to be 20,000, and its sentence has to say 20,000: ledger_refusals is append-only
    // with a unique key, so a wrong figure written once is the figure kept.
    reset(
      [
        { disputeId: "dp_A", state: "lost" },
        { disputeId: "dp_B", state: "lost" },
      ],
      [
        {
          entryType: "chargeback_loss",
          direction: "debit",
          amountMinor: 20_000,
          idempotencyKey: "order:o1:chargeback",
          availableAt: null,
          orderId: "o1",
        },
        {
          entryType: "chargeback_loss",
          direction: "debit",
          amountMinor: 25_000,
          idempotencyKey: "order:o1:chargeback:dp_A",
          availableAt: null,
          orderId: "o1",
        },
      ],
    );
    state().disputeQueue = [
      [
        { disputeId: "dp_A", state: "lost" },
        { disputeId: "dp_B", state: "lost" },
      ],
    ];

    await syncSellerLedgerForOrder("o1");

    const perOrder = state().refusals.find(
      (row: any) => row.movementKey === "order:o1:chargeback",
    );
    expect(perOrder?.amountMinor).toBe(20_000);
    expect(perOrder?.detail).toContain("given up 20000 of its 45000");
  });

  it("writes that row once across three passes", async () => {
    reset([{ disputeId: "dp_A", state: "lost" }], [
      {
        entryType: "chargeback_loss",
        direction: "debit",
        amountMinor: 20_000,
        idempotencyKey: "order:o1:chargeback",
        availableAt: null,
        orderId: "o1",
      },
    ]);
    state().disputeQueue = [
      [{ disputeId: "dp_A", state: "lost" }],
      [{ disputeId: "dp_B", state: "lost" }],
      [
        { disputeId: "dp_A", state: "lost" },
        { disputeId: "dp_B", state: "lost" },
      ],
    ];

    await syncSellerLedgerForOrder("o1");
    await syncSellerLedgerForOrder("o1");
    await syncSellerLedgerForOrder("o1");

    expect(
      state().refusals.filter((row: any) => row.movementKey === "order:o1:chargeback"),
    ).toHaveLength(1);
  });
});

describe("the shortfall is what the bank took, not what this service assumed", () => {
  it("prices the second dispute's loss at its own amount", async () => {
    // The first dispute's bank figure is 50,000 against a 45,000 earning, so it takes the
    // wallet's whole earning; the second took 30,000 the wallet could not cover, and 30,000 is
    // what a person has to see. The old figure was min(earning, taken) - the earning, whatever
    // the bank actually wanted.
    //
    // The first figure was 30,000 here until the debit was sized from the bank's own amount:
    // a 30,000 dispute on a 45,000 earning now leaves 15,000 of capacity rather than emptying
    // the wallet, so the second dispute would take that remainder and be refused only 15,000.
    // The fixture states a figure that does empty the wallet, which is the case this asserts.
    reset([{ disputeId: "dp_A", state: "lost" }], []);
    state().disputeQueue = [
      [
        { disputeId: "dp_A", state: "lost", providerAmountMinor: 50_000 },
        { disputeId: "dp_B", state: "lost", providerAmountMinor: 30_000 },
      ],
    ];

    await syncSellerLedgerForOrder("o1");

    const refusals = state().refusals.filter(
      (row: any) => row.reason === "chargeback-exceeds-earning",
    );
    expect(refusals).toHaveLength(1);
    expect(refusals[0].amountMinor).toBe(30_000);
    expect(refusals[0].amountUnknown).toBeUndefined();
    expect(refusals[0].movementKey).toBe("order:o1:chargeback:dp_B");
  });
});

describe("a counter that reads higher than the ledger", () => {
  it("is corrected down, so a dispute the wallet can still cover is debited", async () => {
    // A claim that never became a row - a thrown write, a crash between the two - leaves the
    // counter above the ledger. Trusting it would refuse this dispute, and the refusal's
    // unique key would swallow every later attempt to record the same thing, so the seller
    // would never be debited and the platform-loss queue would carry a loss it never had.
    reset([{ disputeId: "dp_A", state: "lost", providerAmountMinor: 45_000 }], []);
    state().caps.set("o1", { earningMinor: 45_000, takenMinor: 45_000 });

    await syncSellerLedgerForOrder("o1");

    expect(debitedTotal()).toBe(45_000);
    expect(chargebackDebits()[0].idempotencyKey).toBe("order:o1:chargeback:dp_A");
    expect(state().refusals).toEqual([]);
    expect(state().caps.get("o1").takenMinor).toBe(45_000);
  });
});

describe("a debit whose write throws", () => {
  it("gives the claim back in the same pass", async () => {
    // writePlanned rethrows anything that is not a duplicate key. Without a release on that
    // path the counter keeps a figure with no row behind it, and every later pass reads it as
    // capacity already spent.
    reset([{ disputeId: "dp_A", state: "lost", providerAmountMinor: 45_000 }], []);
    // Only the debit's own write fails: the writer re-attempts the earning row first and a
    // failure there would stop the pass before the arm under test.
    state().failCreateFor = "order:o1:chargeback:dp_A";

    await expect(syncSellerLedgerForOrder("o1")).rejects.toThrow();

    expect(chargebackDebits()).toHaveLength(0);
    expect(state().caps.get("o1").takenMinor).toBe(0);
  });
});

describe("a debit written before the identity is given back by one win", () => {
  it("credits the legacy debit when its dispute is won", async () => {
    // The only code that gives a pre-identity debit back. Nothing else pins it, and a
    // refactor of the credit arm would delete it silently.
    reset([{ disputeId: "dp_A", state: "won" }], [
      {
        entryType: "chargeback_loss",
        direction: "debit",
        amountMinor: 45_000,
        idempotencyKey: "order:o1:chargeback",
        availableAt: null,
        orderId: "o1",
      },
    ]);

    await syncSellerLedgerForOrder("o1");

    const credits = state().rows.filter((row: any) => row.entryType === "chargeback_won");
    expect(credits).toHaveLength(1);
    expect(credits[0].idempotencyKey).toBe("order:o1:chargeback:won");
    expect(credits[0].amountMinor).toBe(45_000);
  });

  it("gives that debit back once, not once per won dispute", async () => {
    const debitMinor = 45_000;
    reset(
      [
        { disputeId: "dp_A", state: "won" },
        { disputeId: "dp_B", state: "won" },
      ],
      [
        {
          entryType: "chargeback_loss",
          direction: "debit",
          amountMinor: debitMinor,
          idempotencyKey: "order:o1:chargeback",
          availableAt: null,
          orderId: "o1",
        },
      ],
    );
    // Both wins have to reach the same pass, or the pass sees one dispute and "once, not
    // once per won dispute" is not the thing being tested. reset() queues one answer per
    // findMany so the concurrency cases above can hand each pass its own dispute; emptying
    // the queue makes every read return the whole set, which is the pass this case is about.
    state().disputeQueue = [];

    await syncSellerLedgerForOrder("o1");

    const credits = state().rows.filter((row: any) => row.entryType === "chargeback_won");
    expect(credits).toHaveLength(1);
    // The figure is asked of the function that sizes the credit rather than restated here,
    // so this case follows the money: one won dispute gives back one debit, and a second
    // credit for the second win doubles this total. The absolute amount is pinned by the
    // case above, which reads the credit's own amountMinor.
    const planned = chargebackWonEntryForDispute(
      { id: "o1", refundStatus: null, chargebackLostAt: null, chargebackLostMinor: 0 } as any,
      { idempotencyKey: "order:o1:chargeback:won", debitMinor },
    );
    expect(planned).not.toBeNull();
    expect(credits.reduce((sum: number, row: any) => sum + row.amountMinor, 0)).toBe(planned!.amountMinor);
  });
});
