// The seller's money card asks `refundUnattributedOf` rather than the column.
//
// The mark has two homes and the card read one of them. The third argument of
// `orderPaymentSummary` is the fold, and the card already passes it for the headline - so the
// answer to "is this order holding money nobody could place" was in scope, one parameter away,
// while the test at the top of the function read `order.refundUnattributedAt` alone.
//
// What that costs when the fold holds the mark and the column does not: the card prices the row.
// `netRevenueOf` refuses to count the money (it reads the same column), so the figure under the
// refusal arm is the one number on the page the reader is told not to trust - and the arm that
// refuses to price never ran.
import { orderPaymentSummary } from "../../apps/seller-ui/src/shared/utils/order-payment-summary";
import { ORDER_HEADLINE_LABEL, deriveOrderState } from "../../packages/utils/order-state";

const placed = {
  orderId: "order-1",
  seq: 1,
  kind: "order_placed",
  actorType: "buyer",
  at: new Date("2026-12-01T09:00:00.000Z"),
  data: null,
};
const marked = {
  orderId: "order-1",
  seq: 2,
  kind: "refund_unattributed",
  actorType: "system",
  at: new Date("2026-12-05T10:30:00.000Z"),
  data: null,
};

/** A paid card order worth 500.00 EGP with no amount recorded against any refund. */
const row = (over: Record<string, unknown> = {}) => ({
  total: 500,
  refundStatus: null,
  refundedMinor: null,
  refundSettledMinor: null,
  refundUnattributedAt: null,
  ...over,
});

const UNATTRIBUTED_NOTE =
  "A refund was recorded on this order without an amount, so how much came back is not recorded here.";

describe("the seller's money card reads the mark from both homes", () => {
  it("takes the arm that refuses to price when only the fold carries the mark", () => {
    const state = deriveOrderState([placed, marked] as any);

    // The column is null on this row: the fold is the only home the mark has, which is the state
    // the webhook produces when the append commits and the stamp does not.
    expect(row().refundUnattributedAt).toBeNull();
    expect(state!.unattributedAt).not.toBeNull();

    const summary = orderPaymentSummary(row(), true, state);

    expect(summary.note).toBe(UNATTRIBUTED_NOTE);
    // The label is the fold's own headline, which is how this case can tell the third argument
    // was read at all: a card that ignored the state would print the column's word instead.
    expect(summary.statusText).toBe(`${ORDER_HEADLINE_LABEL[state!.headline]}, refund recorded`);
    expect(summary.statusText).toMatch(/, refund recorded$/);
    // No figure: this is the arm whose whole point is that a number here would be a guess.
    expect(summary.refunded).toBeUndefined();
  });

  it("still takes it when the column carries the mark, which is the arm that already worked", () => {
    const summary = orderPaymentSummary(
      row({ refundUnattributedAt: "2026-12-05T10:30:00.000Z" }),
      true,
      deriveOrderState([placed] as any),
    );

    expect(summary.note).toBe(UNATTRIBUTED_NOTE);
  });

  it("does not take it on a row with no mark in either home", () => {
    const summary = orderPaymentSummary(row(), true, deriveOrderState([placed] as any));

    expect(summary.note).not.toBe(UNATTRIBUTED_NOTE);
  });

  it("does not take it on a row whose log cleared the mark, even though the column was set before", () => {
    // Column wins in one direction only: a null column never clears, and a cleared fold never
    // takes a mark away. So the arm still runs - the stamp is the row's fact, and the fold is not
    // evidence that it was cleared. Pinned here because it is the direction a reader is most
    // likely to "fix" into the opposite.
    const summary = orderPaymentSummary(
      row({ refundUnattributedAt: "2026-12-05T10:30:00.000Z" }),
      true,
      deriveOrderState([
        placed,
        marked,
        {
          orderId: "order-1",
          seq: 3,
          kind: "refund_attributed",
          actorType: "admin",
          at: new Date("2026-12-06T11:00:00.000Z"),
          data: null,
        },
      ] as any),
    );

    expect(summary.note).toBe(UNATTRIBUTED_NOTE);
  });
});
