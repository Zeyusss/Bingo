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
