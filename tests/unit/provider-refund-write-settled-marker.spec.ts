// A provider-confirmed close has to move the settled marker, not only the committed figure.
//
// `refundedMinor` is what the record says went back; `refundSettledMinor` is what the
// provider has confirmed moved, and it is the column revenue subtracts. The reconciliation
// clear and the order-expiry close both write through providerRefundWrite, and it wrote the
// committed figure while leaving the marker alone. On a row with no marker the reader's own
// fallback hides that - a status of `refunded` reads the committed figure as the marker, so
// the two agree by construction and a green suite sits over it indefinitely. On a row that
// already carries a LOWER marker it does not hide it: the committed figure ends at the total,
// the marker stays at the earlier partial, and nothing raises it afterwards.
//
// So the cases that can prove the fix start from a row that already carries a marker. The
// markerless shape that would pass either way is the narrower one - markerless with a status of
// `refunded`, where the helper assigns the committed figure by construction and the reader's own
// fallback agrees with it. A markerless row whose status is not `refunded` is not that shape: the
// helper sets the marker from the amount that moved, and the code before this patch wrote no
// marker at all, so case 4 below fails without the fix. It is kept for that reason and is not a
// duplicate of case 1.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: { orders: {} } }));

import { providerRefundWrite as providerRefundWriteRaw } from "../../apps/order-service/src/utils/reconciliation-refund-write";

// The writer answers with a union: a write, or a refusal when the row already carries one of the
// refunds this write would count. Every case here that is not about the refusal wants the write,
// and wants a refusal to fail loudly rather than to be read as an absent field.
type LandedWrite = Extract<ReturnType<typeof providerRefundWriteRaw>, { recordsMoney: boolean }>;
const providerRefundWrite = (input: Parameters<typeof providerRefundWriteRaw>[0]): LandedWrite => {
  const write = providerRefundWriteRaw(input);
  if ("refused" in write) throw new Error(`expected a landed write, got a refusal (${write.refused})`);
  return write;
};
import { prismaDouble } from "../helpers/prisma-double";

const SCHEMA = {
  orders: [
    "id", "refundedMinor", "refundSettledMinor", "refundSettledAt", "refundSettledIds",
    "refundFailedIds", "refundStatus", "refundOwedMinor", "refundSettledBaseMinor", "updatedAt",
  ],
};

describe("a provider-confirmed refund write", () => {
  it("raises a lower marker to the figure it records, rather than leaving the partial behind", () => {
    const write = providerRefundWrite({
      recordedMinor: 5000,
      refundedMinor: 5000,
      currentSettledMinor: 2000,
      statusBefore: "refunded",
      now: new Date("2026-12-11T00:00:00Z"),
    });

    // The committed figure was already at the total, so this write records no new money...
    expect(write.recordsMoney).toBe(false);
    // ...and the marker still ends where the money ended: the helper increments an
    // existing marker by what is left between it and the figure this write records,
    // which is the same arithmetic every other settled write uses.
    expect(write.data.refundSettledMinor).toEqual({ increment: 3000 });
    expect(write.data.refundSettledAt).toBeInstanceOf(Date);
  });

  it("raises the marker in the arm that does record money", () => {
    const write = providerRefundWrite({
      recordedMinor: 3000,
      refundedMinor: 5000,
      currentSettledMinor: 1000,
      statusBefore: "pending",
      now: new Date("2026-12-11T00:00:00Z"),
    });

    expect(write.recordsMoney).toBe(true);
    expect(write.data.refundedMinor).toBe(5000);
    expect(write.data.refundSettledMinor).toEqual({ increment: 4000 });
  });

  it("never moves the marker backwards on a row whose marker is already at the figure", () => {
    const write = providerRefundWrite({
      recordedMinor: 5000,
      refundedMinor: 5000,
      currentSettledMinor: 5000,
      statusBefore: "refunded",
      now: new Date("2026-12-11T00:00:00Z"),
    });

    expect(write.data.refundSettledMinor).toEqual({ increment: 0 });
  });

  it("sets an absent marker on a row whose status does not say the money is back", () => {
    const write = providerRefundWrite({
      recordedMinor: 3000,
      refundedMinor: 5000,
      currentSettledMinor: null,
      statusBefore: "pending",
      now: new Date("2026-12-11T00:00:00Z"),
    });

    expect(write.data.refundSettledMinor).toBe(5000);
  });

  it("records the refunds the reading named, in the marker and in both where arms", () => {
    // The ids are what make a lowering possible: without them the marker counts money nothing
    // can name, and a refund the provider fails afterwards keeps counting as settled.
    const write = providerRefundWrite({
      recordedMinor: 0,
      refundedMinor: 5000,
      currentSettledMinor: 0,
      statusBefore: "pending",
      now: new Date("2026-12-11T00:00:00Z"),
      refundIds: ["re_1", "re_2"],
      refundFailedIds: [],
    });

    expect(write.data.refundSettledIds).toEqual({ push: ["re_1", "re_2"] });
    // The ids ride the data, never the where: Prisma's "does not contain" filter excludes a
    // document whose list field is absent, and an omitted String[] is absent in the document -
    // most rows - so a where-side claim refuses the rows it exists to let through. The refusal
    // is decided in code instead; see the two cases below.
    const where = JSON.stringify(write.where);
    expect(where).not.toContain("refundSettledIds");
    expect(where).not.toContain("refundFailedIds");
  });

  it("refuses an id the provider already reported failed, so a failed refund is never recorded again", () => {
    // The clause this case exists for is the failed list, not the settled one: a refund the
    // provider failed must not be counted by a later write, and dropping that clause leaves every
    // other case in this file green because none of them carries a tombstone. Removing it reds
    // this one and nothing else, which is what makes it the pin rather than a restatement.
    const write = providerRefundWriteRaw({
      recordedMinor: 0,
      refundedMinor: 5000,
      currentSettledMinor: 0,
      statusBefore: "pending",
      now: new Date("2026-12-11T00:00:00Z"),
      refundIds: ["re_1"],
      refundFailedIds: ["re_1"],
    });

    // A returned refusal, not a where clause: the guard moved into code when the where-side
    // version turned out to reject the documents it was written for.
    expect(write).toEqual({ refused: "id_already_failed" });
  });

  it("refuses a row that carries the failed id, and matches the same row without it", async () => {
    // The shape above says the clause is there. This says it works: the where is evaluated
    // against a row, so dropping the clause turns a refused write into a landed one and reds
    // this case for the reason it was written rather than because a string moved.
    // The writer decides from the row's failed list as the caller read it, so this case drives
    // the two callers' shapes rather than a where: the tombstoned row is refused outright, and
    // the same row without the tombstone produces a write that lands.
    const writeFor = (failedIds: string[]) =>
      providerRefundWriteRaw({
        recordedMinor: 20_000,
        refundedMinor: 25_000,
        currentSettledMinor: 20_000,
        statusBefore: "pending",
        now: new Date("2026-12-11T00:00:00Z"),
        refundIds: ["re_1"],
        refundFailedIds: failedIds,
      });
    const rowWith = (failedIds: string[]) =>
      prismaDouble(SCHEMA, {
        orders: [
          {
            id: "o1",
            // A row that already carries money, so a refused write is visible as a figure that
            // did not move rather than as a row that had nothing to move.
            refundedMinor: 20_000,
            refundSettledMinor: 20_000,
            refundSettledIds: ["re_0"],
            refundFailedIds: failedIds,
            refundStatus: "pending",
            updatedAt: new Date("2026-12-11T00:00:00Z"),
          },
        ],
      });

    const tombstoned = rowWith(["re_1"]);
    expect(writeFor(tombstoned.rows.orders[0].refundFailedIds)).toEqual({ refused: "id_already_failed" });
    expect(tombstoned.rows.orders[0].refundSettledMinor).toBe(20_000);
    expect(tombstoned.rows.orders[0].refundedMinor).toBe(20_000);

    const clean = rowWith([]);
    const write = writeFor(clean.rows.orders[0].refundFailedIds ?? []);
    expect("refused" in write).toBe(false);
    const landed = await clean.client.orders.updateMany({
      where: { id: "o1", ...((("refused" in write) ? null : write.where) ?? {}) },
      data: (write as any).data,
    });
    expect(landed.count).toBe(1);
    expect(clean.rows.orders[0].refundSettledMinor).toBe(25_000);
  });

  it("moves nothing on a second clear of the same row, so a queued row that already carries the id can still be cleared", () => {
    // The reachable sequence: a case refunds part of an order, the rest is refunded at the
    // provider by hand, and the row is cleared. The charge.refunded allocation had already
    // recorded that refund's money on the row, so the row carries the id while still sitting in
    // the queue. Refusing an already-counted id made that clear answer "reload" for ever.
    //
    // The property this rests on is the arithmetic, not the status: the write raises the marker
    // TO a figure, so a second clear of the same row adds nothing. If it ever became an
    // increment by the refund's amount, the second clear would take a 300.00 order to 600.00
    // settled, and this case reds on the figure rather than on a return code.
    const first = providerRefundWrite({
      recordedMinor: 0,
      refundedMinor: 30_000,
      currentSettledMinor: 0,
      statusBefore: "pending",
      now: new Date("2026-12-11T00:00:00Z"),
      refundIds: ["re_1"],
      refundFailedIds: [],
    });
    const markerAfterFirst = 0 + Number((first.data.refundSettledMinor as any).increment ?? 0);
    expect(markerAfterFirst).toBe(30_000);

    const second = providerRefundWrite({
      recordedMinor: 30_000,
      refundedMinor: 30_000,
      currentSettledMinor: markerAfterFirst,
      statusBefore: "pending",
      now: new Date("2026-12-11T00:00:00Z"),
      refundIds: ["re_1"],
      refundFailedIds: [],
    });
    const movedOnSecond = Number((second.data.refundSettledMinor as any).increment ?? 0);
    expect(movedOnSecond).toBe(0);
    expect(markerAfterFirst + movedOnSecond).toBe(markerAfterFirst);
    // And the row is not refused: the only refusal left is the failed list, which this row does
    // not carry.
    expect(JSON.stringify(second.where)).not.toContain("refundSettledIds");
  });

  it("names no refund on a write that moves nothing, so the row keeps the protection it had", () => {
    // The arm that records no money (refunded <= recorded) still returns data, and it used to
    // push its ids there with an increment of 0. That is not cosmetic: the lower subtracts the
    // refund's own amount from the marker, so an id named by a write that added nothing lets a
    // later failure take off money a different writer put there - and on a row whose marker came
    // from a hand payout, whose settled list is empty, it removes the one protection that row
    // has: an empty list reads as "money I cannot name", so a failure never lowers it.
    const row = {
      refundedMinor: 30_000,
      refundSettledMinor: 30_000,
      refundSettledIds: [] as string[],
      refundFailedIds: [] as string[],
      refundStatus: "pending",
    };
    const write = providerRefundWrite({
      recordedMinor: row.refundedMinor,
      refundedMinor: row.refundedMinor,
      currentSettledMinor: row.refundSettledMinor,
      statusBefore: row.refundStatus,
      now: new Date("2026-12-11T00:00:00Z"),
      refundIds: ["re_A", "re_B"],
      refundFailedIds: [],
      currentSettledIds: row.refundSettledIds,
    });

    expect(write.recordsMoney).toBe(false);
    expect(write.where).toBeNull();
    expect(Number((write.data.refundSettledMinor as any).increment ?? 0)).toBe(0);
    // Nothing entered the settled list, because this write added no money to name.
    expect(write.data.refundSettledIds).toBeUndefined();
  });

  it("names the refunds on a write that does move the marker, and only the ones the row lacks", () => {
    // The other direction, so the rule is "only when it moved" rather than "never": a write that
    // raises the marker by 100.00 names the refunds that arrived, minus the one already counted.
    const write = providerRefundWrite({
      recordedMinor: 20_000,
      refundedMinor: 30_000,
      currentSettledMinor: 20_000,
      statusBefore: "pending",
      now: new Date("2026-12-11T00:00:00Z"),
      refundIds: ["re_1", "re_2"],
      refundFailedIds: [],
      currentSettledIds: ["re_1"],
    });

    expect((write.data.refundSettledMinor as any).increment).toBe(10_000);
    expect(write.data.refundSettledIds).toEqual({ push: ["re_2"] });
  });

  it("clears a queued row that already carries the id: it matches, lands the figure, and duplicates nothing", async () => {
    // The measurement the refusal cost, in one case. A case refunded part of a 300.00 order and
    // the charge.refunded allocation recorded that refund's money, so the row carries re_1 while
    // it is still queued; the rest was refunded at the provider by hand, so the reading names
    // re_1 and re_2. Refusing an already-counted id made this clear match nothing and answer
    // "reload" to a reading that names the same ids again - a 409 with no way out. It matches
    // now, the marker lands on the figure, the id list gains the new id only, and the row leaves
    // the queue.
    const db = prismaDouble(SCHEMA, {
      orders: [
        {
          id: "o1",
          refundedMinor: 10_000,
          refundSettledMinor: 10_000,
          refundSettledIds: ["re_1"],
          refundFailedIds: [],
          refundStatus: "pending",
          refundOwedMinor: null,
          refundSettledBaseMinor: null,
          refundSettledAt: null,
          updatedAt: new Date("2026-12-11T00:00:00Z"),
        },
      ],
    });
    const write = providerRefundWrite({
      recordedMinor: 10_000,
      refundedMinor: 30_000,
      currentSettledMinor: 10_000,
      statusBefore: "pending",
      now: new Date("2026-12-11T00:00:00Z"),
      refundIds: ["re_1", "re_2"],
      refundFailedIds: [],
      currentSettledIds: ["re_1"],
    });
    const base = { id: "o1", refundStatus: { in: ["pending", "unverified"] } };

    const hit = await db.client.orders.updateMany({
      where: write.where ? { AND: [base, write.where] } : base,
      data: write.data,
    });

    expect(hit.count).toBe(1);
    expect(db.rows.orders[0].refundSettledMinor).toBe(30_000);
    // re_1 was already counted, so only re_2 is added: no duplicate, on this write or a replay.
    expect(db.rows.orders[0].refundSettledIds).toEqual(["re_1", "re_2"]);
    expect(db.rows.orders[0].refundStatus).toBe("refunded");
  });

  it("claims nothing when the caller has no reading to name the refunds from", () => {
    // The order-expiry decision folds from the row alone: no ids, no claim, and its write is
    // exactly what it was. A failure then cannot lower money this write could not name.
    const write = providerRefundWrite({
      recordedMinor: 0,
      refundedMinor: 5000,
      currentSettledMinor: 0,
      statusBefore: "pending",
      now: new Date("2026-12-11T00:00:00Z"),
    });

    expect(write.data).not.toHaveProperty("refundSettledIds");
    expect(JSON.stringify(write.where)).not.toContain("NOT");
  });
});
