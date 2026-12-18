// The total label, decided in one place.
//
// The admin order page ran its own predicate - "is it still paid?" - and printed "Order total:" over a
// row whose own refund rows said money had gone back, while the seller page asked "was this order
// ever paid?" and printed "Total Paid:". Two screens, one order, two answers.
//
// The cut that fixes that is not the two labels agreeing today; it is that one function decides. This
// case is what keeps it that way: for every shape a row can carry, the seller summary's own label and
// the shared rule must be the same string.
//
// WHAT THIS TABLE NEEDS, because the first version of it proved nothing. Every row that carried a
// refund fact also carried status "Paid", so `paid` was true on all of them and a restatement of the
// rule returned "Total Paid:" exactly where the shared function did. The two implementations differ
// only on a row with a refund fact AND a status that is not Paid - the shape the admin page used to
// get wrong, and the one shape the table did not hold. Mutating the seller summary back to a
// restatement left it green; adding the row { status: "Pending", refundCaseStatus: "manual_settled" }
// made the same mutation red.
//
// So: one row per refund fact, each with a status that is not Paid, including the case-status-only
// shape the admin payload sends. The number of rows is the number of facts `refundIsOnRecord` reads -
// seven - and the table is built from that function's list rather than from the facts that came to
// mind first: the first pass had five, and the two it missed (an owed refund, a lost chargeback) were
// exactly the ones nobody had thought of. A fact added to the predicate is a row added here, or this
// case goes back to comparing two copies of the same answer.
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

  // The rows that make the comparison a comparison: a refund fact on a row whose status is NOT Paid.
  // A restatement of the rule - `paid ? "Total Paid:" : "Order total:"` - answers "Order total:"
  // here, so it cannot pass these. Each refund fact gets its own, because each is a separate way for
  // the row to say money moved.
  { status: "Pending", total: 500, refundedMinor: 20000, refundStatus: null, refundSettledMinor: null, refundUnattributedAt: null },
  { status: "Pending", total: 500, refundedMinor: null, refundStatus: null, refundSettledMinor: 20000, refundUnattributedAt: null },
  { status: "Pending", total: 500, refundedMinor: null, refundStatus: "refunded", refundSettledMinor: null, refundUnattributedAt: null },
  { status: "Pending", total: 500, refundedMinor: null, refundStatus: null, refundSettledMinor: null, refundUnattributedAt: "2026-12-10T09:00:00Z" },
  // The shape the admin payload sends when a case decided and wrote no order status at all.
  { status: "Pending", total: 500, refundedMinor: null, refundStatus: null, refundSettledMinor: null, refundUnattributedAt: null, refundCaseStatus: "manual_settled" },
  // The two facts the first pass of this table missed, because they were the ones I did not think
  // of rather than the ones the predicate does not read. A refund requested and not sent is a refund
  // fact; so is a lost chargeback, which is money gone with no refund behind it.
  { status: "Pending", total: 500, refundedMinor: null, refundStatus: null, refundSettledMinor: null, refundUnattributedAt: null, refundOwedMinor: 30000 },
  { status: "Pending", total: 500, refundedMinor: null, refundStatus: null, refundSettledMinor: null, refundUnattributedAt: null, chargebackLostAt: "2026-12-10T09:00:00Z" },
];

it.each(rows.map((row, index) => [index, row]))(
  "the seller summary and the shared rule name row %i the same way",
  (_index, row) => {
    const paid = row.status === "Paid";
    const summary = orderPaymentSummary(row as any, paid);
    expect(summary.totalLabel).toBe(orderTotalLabel(row as any, paid));
  },
);
