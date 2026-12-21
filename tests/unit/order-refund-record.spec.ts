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
  const txWith = (recorded: number, written = 1, settled: number | null = null) =>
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
          refundedMinor: recorded,
          refundStatus: "manual_pending",
          refundSettledMinor: settled,
          stateVersion: 0,
          stateProjection: null,
          lastEventAt: null,
        })),
        updateMany: jest.fn(async () => ({ count: written })),
      },
      order_events: {
        create: jest.fn(async (args: any) => args?.data ?? {}),
        findUnique: jest.fn(async () => null),
        findMany: jest.fn(async () => []),
      },
      $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
    }));

  it("takes the reservation back off the order", async () => {
    const tx = txWith(80_00);
    const result = await releaseRefundedMinor({ tx, orderId: "order-1", amountMinor: 30_00, discriminator: "case-decision:case-1:released", actorType: "admin" });
    // The movement travels with the answer because the log now records it: 30.00 came off, and a
    // caller that read only the resulting figure could not say what it had released.
    expect(result).toEqual({ ok: true, refundedTotal: 50_00, movementMinor: -30_00 });
    // The write moved from a decrement to an absolute figure when the floor landed: the result
    // is `max(recorded - amount, marker)`, and the where pins both figures it was priced from,
    // so a settle landing between the read and the write makes it match nothing.
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      // Row 2035: the write is a compare-and-set on the state it read as well as the figures,
      // so a row the provider has refunded cannot be lowered.
      where: {
        id: "order-1",
        refundedMinor: 80_00,
        OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }],
        refundStatus: { in: ["pending", "manual", "manual_pending", "unverified"] },
      },
      data: { refundedMinor: 50_00, updatedAt: expect.any(Date) },
    });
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
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: {
        id: "order-1",
        refundedMinor: 80_00,
        refundSettledMinor: 100_00,
        refundStatus: { in: ["pending", "manual", "manual_pending", "unverified"] },
      },
      data: { refundedMinor: 100_00, updatedAt: expect.any(Date) },
    });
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
