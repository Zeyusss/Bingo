// `refundSettledAt` says when the settled figure last moved, and a write that moved nothing must
// leave it alone.
//
// The column is read by people and jobs answering "when did this refund settle", so a zero
// increment that restates the date answers later than the fact - a wrong date on a money column.
// Two readings of the column are self-consistent and the schema settles neither, which is why
// this file exists: an assertion on the figure alone passes under both, and only an assertion
// that the date did not move separates them.
//
// Each case's mutation is named beside it. The stamp is decided in `settledMarkerFor` rather than
// at each writer, so one mutation there reds the cases rather than nine.

jest.mock("@packages/libs/prisma", () => {
  const client: any = {};
  return { __esModule: true, default: client, prisma: client };
});

import { settledMarkerFor, settledRefundRecord } from "../../apps/order-service/src/utils/order-refund-record";

const NOW = new Date("2026-12-11T09:30:00Z");

describe("the stamp on the settled marker", () => {
  it("stamps a write that moved the figure, and leaves the stamp off one that moved nothing", () => {
    // The two readings of the column are told apart by this second assertion, not by the figure:
    // both readings write the same increment of zero.
    const moved = settledMarkerFor({
      currentMarker: 10_000,
      statusBefore: "pending",
      amountMovedMinor: 5_000,
      committedTotalAfterMinor: 15_000,
      now: NOW,
    });
    expect(moved.moved).toBe(true);
    expect(moved.data).toMatchObject({ refundSettledMinor: { increment: 5_000 }, refundSettledAt: NOW });

    // Mutation: making `moved` true unconditionally, or dropping the conditional from the stamp,
    // reds here - the payload carries a date for a write that changed nothing.
    const still = settledMarkerFor({
      currentMarker: 15_000,
      statusBefore: "refunded",
      amountMovedMinor: 0,
      committedTotalAfterMinor: 15_000,
      now: NOW,
    });
    expect(still.moved).toBe(false);
    expect(still.data).toHaveProperty("refundSettledMinor", { increment: 0 });
    expect(still.data).not.toHaveProperty("refundSettledAt");
  });

  it("stamps the absolute set that starts a markerless column", () => {
    // A marker going from absent to a value above zero is the figure moving, and it is the only
    // date such a row will ever get. Mutation: stamping only on a positive increment leaves this
    // row undated, and this case reds.
    const started = settledMarkerFor({
      currentMarker: null,
      statusBefore: "pending",
      amountMovedMinor: 30_000,
      committedTotalAfterMinor: 30_000,
      now: NOW,
    });
    expect(started.moved).toBe(true);
    expect(started.data).toMatchObject({ refundSettledMinor: 30_000, refundSettledAt: NOW });

    // And the figure it starts the column at is the one the stamp is decided on, so a markerless
    // write that starts it at zero moves no money and gets no stamp. That is the same answer the
    // id claim gives it, which is the point of the two reading one expression rather than two.
    const startedAtZero = settledMarkerFor({
      currentMarker: undefined,
      statusBefore: "pending",
      amountMovedMinor: 0,
      committedTotalAfterMinor: 0,
      now: NOW,
    });
    expect(startedAtZero.moved).toBe(false);
    expect(startedAtZero.data).not.toHaveProperty("refundSettledAt");

    // A markerless row whose status already says the refund settled starts at the committed
    // total, so it moves the figure and stamps, whatever this write's own amount was.
    const alreadyRefunded = settledMarkerFor({
      currentMarker: null,
      statusBefore: "refunded",
      amountMovedMinor: 0,
      committedTotalAfterMinor: 30_000,
      now: NOW,
    });
    expect(alreadyRefunded.moved).toBe(true);
    expect(alreadyRefunded.data).toMatchObject({ refundSettledMinor: 30_000, refundSettledAt: NOW });
  });

  it("leaves the stamp off the record a settle writes on a row already fully settled", () => {
    // The writer that produced the question, through its own builder: a row whose marker already
    // equals the total settles with an increment of zero, and the data it sends carries no date.
    const record = settledRefundRecord({ total: 300, refundStatus: "pending", refundSettledMinor: 30_000 }, NOW);
    expect(record.refundSettledMinor).toEqual({ increment: 0 });
    expect(record).not.toHaveProperty("refundSettledAt");

    // And the same builder on a row with money left to settle still stamps it.
    const partial = settledRefundRecord({ total: 300, refundStatus: "pending", refundSettledMinor: 10_000 }, NOW);
    expect(partial.refundSettledMinor).toEqual({ increment: 20_000 });
    expect(partial.refundSettledAt).toEqual(NOW);
  });
});
