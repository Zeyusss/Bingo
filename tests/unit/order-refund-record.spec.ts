// What an order records about its refund. The case decision caps itself at the
// order total minus refundedMinor, so a path that writes the status without the
// amount lets a later decision pay the buyer the whole order again.
// the module now also holds the one writer of refundedMinor, which needs the
// client; this spec only reads the pure helpers
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: { $transaction: jest.fn() } }));

import {
  orderTotalMinor,
  refundRecord,
  releaseRefundedMinor,
  settledMinorOf,
  settledRefundRecord,
} from "../../apps/order-service/src/utils/order-refund-record";
import { asTransactionClient, asTransactionHandle } from "../helpers/interactive-transaction-fixture";

/** The where as the list of conjuncts the write runs under. The release is routed through the one
 *  writer, which builds its claim as an `AND` of pins rather than one spread object - the same
 *  clauses, one level in - so a case that read the object would stop pinning them and go green on
 *  a write that lost its status clause. */
const clausesOf = (where: any): any[] => {
  if (!where || typeof where !== "object") return [];
  const { AND, ...rest } = where as any;
  const own = Object.keys(rest).length > 0 ? [rest] : [];
  return Array.isArray(AND) ? [...own, ...AND.flatMap((clause: any) => clausesOf(clause))] : [where];
};

describe("orderTotalMinor", () => {
  // An absent total is not a total of zero: `Number(null)` is 0, so this used to price a row that
  // carried no figure as "this order charged nothing" - a claim about money made from a read that
  // carried none. It answers NaN now, and so does the screen's helper (row 3446).
  it.each([
    [120, 120_00],
    [80.5, 80_50],
    [0.29, 29],
    [null, Number.NaN],
    [undefined, Number.NaN],
  ])("reads %p as %p minor units", (total, expected) => {
    expect(orderTotalMinor(total as any)).toBe(expected);
  });

  it("rounds rather than truncating a total with a third decimal", () => {
    // A total that came out of a percentage discount can carry one. Truncating
    // would leave a piastre the buyer is owed out of the cap.
    expect(orderTotalMinor(10.005)).toBe(1001);
  });
});

describe("refundRecord", () => {
  it("records a settled refund with its amount, and ends the reservation and the note", () => {
    // A row that a case or the queue had marked with a committed amount and a note
    // about why the refund was waiting must not keep either once the money is back:
    // the amount reads as still owed and the note is operator copy that can name a
    // provider error.
    expect(refundRecord(true, 120)).toEqual({
      refundStatus: "refunded",
      refundedMinor: 120_00,
      refundOwedMinor: null, refundSettledBaseMinor: null,
      refundNote: null,
    });
  });

  it("leaves a pending row's committed amount and note where they are", () => {
    // A pending row is still in the refund queue, where refundOwedMinor is the
    // amount a person pays and refundNote is why the row is there. Clearing them on
    // this arm would change what a settle click pays out.
    //
    // The amount is committed either way: the reconciliation job will finish it, and
    // a case must not decide it again on top.
    expect(refundRecord(false, 120)).toEqual({ refundStatus: "pending", refundedMinor: 120_00 });
    expect(refundRecord(false, 120)).not.toHaveProperty("refundOwedMinor");
    expect(refundRecord(false, 120)).not.toHaveProperty("refundNote");
  });
});

describe("releaseRefundedMinor", () => {
  /**
   * A transaction whose row can differ between the site's read and the writer's.
   *
   * `releaseRefundedMinor` reads the row, prices the release from it, and hands the figure to the
   * one writer, which reads the row again. In production those two reads are one transaction and
   * one snapshot, so `rowAtWrite` exists only for the cases below - and it is the only way to see
   * that the claim the site passes is doing any work: with the row moved under it, the write must
   * match nothing and leave the row where it is, rather than land a figure priced from the stale
   * read. Without it every read answers `recorded` and every write answers `written`, which is
   * what the rest of this file wants.
   */
  const txWith = (
    recorded: number,
    written = 1,
    settled: number | null = null,
    rowAtWrite: { refundedMinor: number } | null = null,
  ) => {
    let reads = 0;
    return (
    // A transaction handle rather than a type cast: the release now appends the movement it made,
    // and the event writer refuses a client that is not an interactive transaction. The log model
    // and the version answer are what that append needs; `stateVersion: 0` is the row these
    // fixtures model, so the append computes 1 and the shared double answers 1.
    asTransactionClient(asTransactionHandle({
      orders: {
        // Row 2035: the release reads the status as well, because the clause it writes is built
        // from it. A reservation sits in a holding state, so that is the state these cases use.
        // It reads the settled marker too: the committed figure may not be released below money
        // that actually moved, and the marker is the record of that money.
        findUnique: jest.fn(async () => ({
          refundedMinor: rowAtWrite && reads++ > 0 ? rowAtWrite.refundedMinor : recorded,
          refundStatus: "manual_pending",
          refundSettledMinor: settled,
          stateVersion: 0,
          stateProjection: null,
          lastEventAt: null,
        })),
        updateMany: jest.fn(async (args: any) => {
          if (!rowAtWrite) return { count: written };
          // The claim the site passed, read the way the engine reads it: a conjunct naming the
          // figure has to match the row the write lands on, or the write matches nothing.
          const claim = Array.isArray(args?.where?.AND) ? args.where.AND : [args?.where];
          for (const clause of claim) {
            if (clause && typeof clause === "object" && "refundedMinor" in clause) {
              if (Number((clause as any).refundedMinor) !== Number(rowAtWrite.refundedMinor)) return { count: 0 };
            }
          }
          Object.assign(rowAtWrite, args?.data ?? {});
          return { count: 1 };
        }),
      },
      order_events: {
        create: jest.fn(async (args: any) => args?.data ?? {}),
        findUnique: jest.fn(async () => null),
        findMany: jest.fn(async () => []),
      },
      $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
    }))
    );
  };

  it("lands the release on the row it priced from, and the row is what says so", async () => {
    // The claim this site passes is the figure it priced from, and this is the case that proves
    // the claim is the one the row carries: a claim off by one piastre - `expectMinor: recorded - 1`
    // - makes the write match nothing, the release answer conflict, and the row stay at 50.00.
    // Asserting the return alone would not see it, because a refused release and a wrong claim
    // return the same sentence; the row is the witness.
    const rowAtWrite = { refundedMinor: 50_00 };
    const tx = txWith(50_00, 1, null, rowAtWrite);

    const result = await releaseRefundedMinor({ tx, orderId: "order-1", amountMinor: 5_00, discriminator: "case-decision:case-1:released", actorType: "admin" });

    expect(result).toEqual({ ok: true, refundedTotal: 45_00, movementMinor: -5_00 });
    expect(rowAtWrite.refundedMinor).toBe(45_00);
  });

  it("refuses when the row moved under the claim, and leaves it where it is", async () => {
    // The reviewer's drive: the site read 50.00, the row is at 40.00 when the writer reads it, and
    // the site asks for 5.00 back. With the claim in place the write matches nothing and the row
    // stays at 40.00. The weaker site the claim rules out is one claiming the figure it finds
    // rather than the one it priced from: `expectMinor: 40_00` writes 45.00 onto a row holding
    // 40.00, a raise dressed as a release. There is no opt-out to express it with any more - the
    // writer requires the claim - so the claim is only as good as the figure the site puts in it.
    const rowAtWrite = { refundedMinor: 40_00 };
    const tx = txWith(50_00, 1, null, rowAtWrite);

    const result = await releaseRefundedMinor({ tx, orderId: "order-1", amountMinor: 5_00, discriminator: "case-decision:case-1:released", actorType: "admin" });

    expect(result).toEqual({ ok: false, reason: "conflict", refundStatus: "manual_pending" });
    expect(rowAtWrite.refundedMinor).toBe(40_00);
  });

  it("takes the reservation back off the order", async () => {
    const tx = txWith(80_00);
    const result = await releaseRefundedMinor({ tx, orderId: "order-1", amountMinor: 30_00, discriminator: "case-decision:case-1:released", actorType: "admin" });
    // The movement travels with the answer because the log now records it: 30.00 came off, and a
    // caller that read only the resulting figure could not say what it had released.
    expect(result).toEqual({ ok: true, refundedTotal: 50_00, movementMinor: -30_00 });
    // The write moved from a decrement to an absolute figure when the floor landed: the result
    // is `max(recorded - amount, marker)`, and the where pins both figures it was priced from,
    // so a settle landing between the read and the write makes it match nothing.
    // Row 2035: the write is a compare-and-set on the state it read as well as the figures, so a
    // row the provider has refunded cannot be lowered. The claim is the writer's now, which builds
    // it as a list of conjuncts: the same clauses, read as the list rather than as one object.
    const call = tx.orders.updateMany.mock.calls
      .map(([arg]: any[]) => arg)
      .find((arg: any) => "refundedMinor" in (arg?.data ?? {}));
    expect(call.data).toEqual({ refundedMinor: 50_00, updatedAt: expect.any(Date) });
    expect(clausesOf(call.where)).toEqual(
      expect.arrayContaining([
        { id: "order-1" },
        { refundedMinor: 80_00 },
        { OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] },
        { refundStatus: { in: ["pending", "manual", "manual_pending", "unverified"] } },
      ]),
    );
  });

  it("does not release below money that already moved", async () => {
    // A marker-only row: the provider settled 100.00 while the committed figure stood at 80.00.
    // Releasing the 30.00 reservation would take the committed figure to 50.00, below the money
    // that actually went back; the floor holds it at the marker.
    const tx = txWith(80_00, 1, 100_00);
    const result = await releaseRefundedMinor({ tx, orderId: "order-1", amountMinor: 30_00, discriminator: "case-decision:case-1:released", actorType: "admin" });
    // The figure went UP, not down: the floor set it to the 100.00 marker, so the movement is the
    // 20.00 rise and the log records a commitment rather than a release. Signed, because a caller
    // that read only "how much came off" would have to guess the direction.
    expect(result).toEqual({ ok: true, refundedTotal: 100_00, movementMinor: 20_00 });
    const call = tx.orders.updateMany.mock.calls
      .map(([arg]: any[]) => arg)
      .find((arg: any) => "refundedMinor" in (arg?.data ?? {}));
    expect(call.data).toEqual({ refundedMinor: 100_00, updatedAt: expect.any(Date) });
    expect(clausesOf(call.where)).toEqual(
      expect.arrayContaining([
        { id: "order-1" },
        { refundedMinor: 80_00 },
        { refundSettledMinor: 100_00 },
        { refundStatus: { in: ["pending", "manual", "manual_pending", "unverified"] } },
      ]),
    );
  });

  it("does not take it twice", async () => {
    // A reopen, a cancelled payout and a retry of either can all land here. The
    // second release finds less than it was asked to take and reports that instead
    // of pushing the order's total below zero or off the books.
    const tx = txWith(50_00);
    const result = await releaseRefundedMinor({ tx, orderId: "order-1", amountMinor: 80_00, discriminator: "case-decision:case-1:released", actorType: "admin" });
    // The figure the order carried travels with the refusal: it is the only evidence of what the
    // row actually holds, and the caller's sentence is read by a person deciding whether there is
    // a hold to chase. Without it the caller can only say "nothing to release", which cannot be
    // told apart from a row that never held the amount.
    expect(result).toEqual({ ok: false, reason: "nothing_to_release", recordedMinor: 50_00 });
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
  });

  it("says the order is missing rather than that it records nothing", async () => {
    // A row that is not there is not a row that records zero, and the caller's sentence is shown to
    // a person deciding whether there is a hold to chase: "records 0" sends them looking for money
    // that is not on an order that is not there either.
    const tx = asTransactionClient(
      asTransactionHandle({ orders: { findUnique: jest.fn(async () => null), updateMany: jest.fn() } }),
    );
    const result = await releaseRefundedMinor({ tx, orderId: "order-1", amountMinor: 80_00, discriminator: "case-decision:case-1:released", actorType: "admin" });
    expect(result).toEqual({ ok: false, reason: "order_missing" });
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
  });

  it("reports a lost race so the caller can retry rather than assume it released", async () => {
    const tx = txWith(80_00, 0);
    const result = await releaseRefundedMinor({ tx, orderId: "order-1", amountMinor: 30_00, discriminator: "case-decision:case-1:released", actorType: "admin" });
    // The status the release read travels with the refusal, so the caller's sentence can
    // name what the row carries instead of the caller guessing at it.
    expect(result).toEqual({ ok: false, reason: "conflict", refundStatus: "manual_pending" });
  });
});

describe("settledMinorOf", () => {
  it("answers with the marker whenever the row has one", () => {
    // The marker is the answer even when the status disagrees: a row can be
    // `manual_pending` with money already arrived, and that is what the column is for.
    expect(settledMinorOf({ refundSettledMinor: 5000, refundStatus: "manual_pending", refundedMinor: 20000 })).toBe(5000);
    // Zero is a marker, not an absence.
    expect(settledMinorOf({ refundSettledMinor: 0, refundStatus: "refunded", refundedMinor: 20000 })).toBe(0);
  });

  it("reads a markerless row by the status the writer already reads", () => {
    // A row written before the column existed: `refunded` is the status that meant the
    // refund settled, and it is the same rule `settledMarkerFor` writes a first marker
    // with, so the reader cannot say "unknown" where the writer would say "all of it".
    expect(settledMinorOf({ refundSettledMinor: null, refundStatus: "refunded", refundedMinor: 20000 })).toBe(20000);
    // Any other status means none of the committed money is proven to have moved.
    expect(settledMinorOf({ refundSettledMinor: null, refundStatus: "manual_pending", refundedMinor: 20000 })).toBe(0);
    expect(settledMinorOf({ refundSettledMinor: null, refundStatus: null, refundedMinor: 20000 })).toBe(0);
  });

  it("never answers a negative figure", () => {
    expect(settledMinorOf({ refundSettledMinor: -500, refundStatus: "refunded", refundedMinor: 20000 })).toBe(0);
    expect(settledMinorOf({ refundSettledMinor: null, refundStatus: "refunded", refundedMinor: null })).toBe(0);
  });
});

describe("settledRefundRecord", () => {
  const NOW = new Date("2026-12-10T12:00:00.000Z");

  it("writes the figure the row needs to be priced at all", () => {
    // The four provider-close sites wrote refundRecord(true, total): the outcome and the
    // committed figure, no marker. caseHandRefundPrice refuses that shape as unprovable,
    // so a hand payout on those orders was refused rather than priced. The marker lands
    // at the order's total, which is the condition the buyer's page reads as settled.
    expect(settledRefundRecord({ total: 120 }, NOW)).toEqual({
      refundStatus: "refunded",
      refundedMinor: 120_00,
      refundOwedMinor: null,
      refundSettledBaseMinor: 0,
      refundNote: null,
      refundSettledMinor: 120_00,
      refundSettledAt: NOW,
    });
  });

  it("adds what is left rather than re-stating the total", () => {
    // A row that already settled part of its money must not end up with the total on
    // top of it: the increment is what this write moved, and the marker stops at the
    // order.
    expect(settledRefundRecord({ total: 120, refundSettledMinor: 50_00 }, NOW)).toMatchObject({
      refundSettledMinor: { increment: 70_00 },
      refundSettledAt: NOW,
    });
  });

  it("adds nothing to a row that had already settled all of it", () => {
    expect(settledRefundRecord({ total: 120, refundSettledMinor: 120_00 }, NOW)).toMatchObject({
      refundSettledMinor: { increment: 0 },
    });
  });

  it("starts a markerless row at the total even when its status already said settled", () => {
    // The rule settledMarkerFor already writes with: a row whose status says the refund
    // settled has moved everything committed on it, and this write is the one that makes
    // that true of a row with no marker at all.
    expect(settledRefundRecord({ total: 120, refundStatus: "refunded" }, NOW)).toMatchObject({
      refundSettledMinor: 120_00,
    });
  });
});
