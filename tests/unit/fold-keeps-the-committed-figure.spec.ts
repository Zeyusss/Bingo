// The fold dropped the figure its own event carries: `refund_committed` sets the pending word and
// nothing else, so a reader that wanted to say how much the shop had promised to give back had to
// ask the order's column. The events already state it - three of the four writers always do - so
// this is a fold that discards a fact it was handed, not a missing writer.
//
// Two facts, and the distinction is the reason this is a second field rather than a second meaning
// for `refundedMinor`: committed money is owed, moved money is back, and the column vocabulary
// already separates them (`refundedMinor` is the commitment, `refundSettledMinor` the movement).
// The fold's `refundedMinor` took the settled meaning under the commitment's name; that naming is
// its own row, and folding the commitment into it would make one field mean two things.
import { EMPTY_ORDER_STATE, applyOrderEvent, deriveOrderState } from "@packages/utils/order-state";

const event = (kind: string, data: Record<string, any> = {}) => ({ kind, data } as any);

const fold = (events: any[]) =>
  events.reduce((state, one) => applyOrderEvent(state, one), EMPTY_ORDER_STATE);

describe("the fold's committed figure", () => {
  it("keeps what the commitment stated, beside what has actually moved", () => {
    const state = fold([
      event("refund_committed", { amountMinor: 15_000, window: "pending" }),
      event("refund_settled", { amountMinor: 15_000, full: true }),
    ]);

    // Both figures, and they are different questions: 150.00 was promised, and all of it moved.
    expect(state.committedMinor).toBe(15_000);
    expect(state.refundedMinor).toBe(15_000);
  });

  it("stays null when the commitment carried no figure, rather than becoming zero", () => {
    // The cancel route writes `refund_committed` without an amount exactly where the total cannot
    // price a refund - a total of zero, below zero, or unpriceable - because a figure invented
    // there is money nobody was asked for. Absence is "no figure was priced"; a default here would
    // state the same invented figure in a second place, and the reader below is the one that would
    // believe it.
    const state = fold([event("refund_committed", { status: "pending" })]);

    expect(state.committedMinor).toBeNull();
    expect(state.committedMinor).not.toBe(0);
    // The state word is still written: the commitment happened, only its figure was not priced.
    expect(state.moneyState).toBe("refund_pending");
  });

  it("adds one commitment to the next, because the column is a running total too", () => {
    const state = fold([
      event("refund_committed", { amountMinor: 5_000 }),
      event("refund_committed", { amountMinor: 2_500 }),
    ]);

    expect(state.committedMinor).toBe(7_500);
  });

  it("does not touch the committed figure when money settles", () => {
    // Settling moves money; it does not un-promise it. The commitment stays as the record of what
    // the shop said it owed, and `refundedMinor` is the record of what came back.
    const state = fold([
      event("refund_committed", { amountMinor: 5_000 }),
      event("refund_settled", { amountMinor: 5_000, full: true }),
    ]);

    expect(state.committedMinor).toBe(5_000);
    expect(state.refundedMinor).toBe(5_000);
  });

  it("carries the figure through a whole log, so a reader of the projection sees it", () => {
    const derived = deriveOrderState([
      { seq: 1, kind: "placed", data: {} },
      { seq: 2, kind: "refund_committed", data: { amountMinor: 15_000 } },
    ] as any);

    expect(derived?.committedMinor).toBe(15_000);
  });
});
