/**
 * The floor under the cap a cancellation queues.
 *
 * `refundCapThisCancelQueues` prices the cap as `Math.max(0, total - refundedMinor)`. Dropping the
 * `Math.max` left all 69 cases in `cancel-order.spec.ts` green, so the floor had nothing under it:
 * the extraction that gave the expression a name (and a caller in the undo's pin) is what makes a
 * case cheap now.
 *
 * `refundedMinor` above the total is a live shape rather than a defensive one. `recordRefundedMinor`
 * computes `overTotal = alreadyRefunded + committedMinor > orderTotalMinor` and returns it as a fact
 * rather than refusing on it, and the `amount_above_total` refusal above it is guarded by
 * `if (!input.moneyMoved)` - so a refund whose money actually moved is written as an increment past
 * the total, and the column can hold more than the order was worth.
 */
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {}, prisma: {} }));

import { refundCapThisCancelQueues } from "../../apps/order-service/src/utils/order-cancel";

describe("the cap a cancellation queues", () => {
  it("floors at zero when the order has already refunded more than it was worth", () => {
    const cap = refundCapThisCancelQueues({
      total: 1_000,
      refundedMinor: 150_000,
      refundSettledMinor: 0,
    });

    // Not -50000: a negative cap would flow into refundOwedMinor and every reader that prices a
    // refund from it.
    expect(cap.owedMinor).toBe(0);
    expect(cap.baseMinor).toBe(0);
  });

  // A commitment counts against the cap only while something is still going to pay it. These three
  // are the rule: live provider refund, live hand payout, and a commitment nothing carries.
  it("leaves a live provider refund out of the cap, because the job is going to send it", () => {
    const cap = refundCapThisCancelQueues({
      total: 300,
      refundedMinor: 25_000,
      refundSettledMinor: 0,
      refundStatus: "pending",
    });

    // 50.00, not 300.00: the 250 is on its way by its own path, and pricing it into the cap would
    // queue the same refund a second time.
    expect(cap.owedMinor).toBe(5_000);
    expect(cap.baseMinor).toBe(0);
  });

  it("leaves a live hand payout out of the cap, for the same reason", () => {
    const cap = refundCapThisCancelQueues({
      total: 300,
      refundedMinor: 25_000,
      refundSettledMinor: 0,
      refundStatus: "manual_pending",
    });

    expect(cap.owedMinor).toBe(5_000);
    expect(cap.baseMinor).toBe(0);
  });

  it("covers a commitment nothing carries, because it is owed money again", () => {
    // The row the defect was found on: 250.00 committed, nothing settled, and no refund status on
    // the row, so no job and no person is going to send it. The cap has to carry it or the buyer is
    // never paid the 250.
    const cap = refundCapThisCancelQueues({
      total: 300,
      refundedMinor: 25_000,
      refundSettledMinor: 0,
      refundStatus: null,
    });

    expect(cap.owedMinor).toBe(30_000);
    expect(cap.baseMinor).toBe(0);
  });

  it("does not re-queue money that already settled, on the same row shape", () => {
    // The same classification on a row where 100.00 of the commitment did move: the cap covers the
    // order less what moved, and the base is that figure, so the settle sends only the difference.
    const cap = refundCapThisCancelQueues({
      total: 300,
      refundedMinor: 25_000,
      refundSettledMinor: 10_000,
      refundStatus: null,
    });

    expect(cap.owedMinor).toBe(20_000);
    expect(cap.baseMinor).toBe(10_000);
  });

  it("keeps the commitment as the basis when the caller did not read a status at all", () => {
    // "Not told" is not "none": a site that does not read the column prices exactly as it did.
    const cap = refundCapThisCancelQueues({
      total: 300,
      refundedMinor: 25_000,
      refundSettledMinor: 0,
    });

    expect(cap.owedMinor).toBe(5_000);
    expect(cap.baseMinor).toBe(0);
  });

  it("still prices the remainder on a row that is short of its total", () => {
    // The case above must not pass by the function answering zero for everything.
    const cap = refundCapThisCancelQueues({
      total: 1_000,
      refundedMinor: 40_000,
      refundSettledMinor: 25_000,
    });

    expect(cap.owedMinor).toBe(60_000);
    expect(cap.baseMinor).toBe(25_000);
  });
});
