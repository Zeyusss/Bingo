// The total label, decided in one place.
//
// The admin order page ran its own predicate - "is it still paid?" - and printed "Order total:" over a
// row whose own refund rows said money had gone back, while the seller page asked "was this order
// ever paid?" and printed "Total Paid:". Two screens, one order, two answers.
//
// The cut that fixes that is not the two labels agreeing today; it is that one function decides. This
// case is what keeps it that way: for every shape a row can carry, the seller summary's own label and
// the shared rule must be the same string. If either side gains an arm the other does not know about,
// this reds - which is the drift the two copies had.
import { orderPaymentSummary } from "../../apps/seller-ui/src/shared/utils/order-payment-summary";
import { orderTotalLabel } from "../../packages/utils/order-total-label";

const rows = [
  // Nothing has happened to the money.
  { status: "Paid", total: 500, refundedMinor: null, refundStatus: null, refundSettledMinor: null, refundUnattributedAt: null },
  { status: "Pending", total: 500, refundedMinor: null, refundStatus: null, refundSettledMinor: null, refundUnattributedAt: null },
  // A refund, in each of the shapes the row can carry it.
  { status: "Paid", total: 500, refundedMinor: 20000, refundStatus: "refunded", refundSettledMinor: 20000, refundUnattributedAt: null },
  { status: "Paid", total: 500, refundedMinor: 20000, refundStatus: "pending", refundSettledMinor: null, refundUnattributedAt: null },
  { status: "Paid", total: 500, refundedMinor: 20000, refundStatus: null, refundSettledMinor: 20000, refundUnattributedAt: null },
  { status: "Paid", total: 500, refundedMinor: null, refundStatus: null, refundSettledMinor: null, refundUnattributedAt: "2026-12-10T09:00:00Z" },
];

it.each(rows.map((row, index) => [index, row]))(
  "the seller summary and the shared rule name row %i the same way",
  (_index, row) => {
    const paid = row.status === "Paid";
    const summary = orderPaymentSummary(row as any, paid);
    expect(summary.totalLabel).toBe(orderTotalLabel(row as any, paid));
  },
);
