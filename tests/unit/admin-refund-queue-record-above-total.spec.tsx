// A row whose refunded record is larger than its order, on the queue that shows it.
//
// `refundOutstanding` prices what is left as the order less the money back, clamped at zero, so a row
// carrying `refundedMinor` above its `total` reads as fully refunded and the row printed "Nothing
// left to refund" with the excess nowhere on it. That is the one state the refunded-minor instrument
// exists to catch - the record claiming more went back than the order was worth - shown to the person
// who could price it as nothing to see.
//
// The refund question keeps its answer, because nothing more is refundable; the row gains a line that
// names the excess and its figure. These cases pin both halves, and pin that an ordinary row gains
// nothing.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import RefundsTable from "../../apps/admin-ui/src/app/dashboard/refunds/RefundsTable";
import { refundRecordAboveTotal } from "../../apps/admin-ui/src/utils/refund-queue";

const base = {
  id: "66f1a2b3c4d5e6f708091234",
  orderNumber: "ORD-2002",
  status: "Cancelled",
  total: 500,
  paymentMethod: "cash",
  canSettle: false,
  settleKind: "pay_by_hand" as const,
  refundAttempts: 0,
  refundLastAttemptAt: null,
  user: { id: "u1", name: "Nour", email: "nour@example.com" },
  shop: { id: "s1", name: "Cairo Crafts" },
};

const render = (rows: any[]) =>
  renderToStaticMarkup(React.createElement(RefundsTable, { rows, onSettle: () => {} }));

const rowHtml = (html: string) => {
  const start = html.indexOf("ORD-2002");
  // The row's own list item, not the next `data-refund` prefix: the line this cut adds is itself a
  // `data-` attribute on the row, and a slice keyed on the shared prefix cut the row before the
  // figure it was looking for.
  const next = html.indexOf('data-refund="true"', start + 1);
  return html.slice(start, next === -1 ? undefined : next);
};

it("names the excess when the record is larger than the order, and keeps the refund answer", () => {
  // 620.00 recorded against an order worth 500.00: the row is fully refunded and 120.00 of the record
  // has no order value behind it.
  const row = { ...base, refundedMinor: 62000 };
  const html = rowHtml(render([row]));

  expect(refundRecordAboveTotal(row)).toBe(120);
  expect(html).toContain("Nothing left to refund");
  // React splits the sentence around the figure with comment separators in static markup, so the
  // figure and the claim are asserted separately rather than as one string.
  expect(html).toContain("120.00 EGP");
  expect(html).toContain("more went back than this order was worth");
  // The attribution is the whole argument for the sentence: the queue knows what its record holds,
  // not what happened at the provider, so "The record says" is what keeps the line from asserting the
  // event. Without this assertion, deleting those three words leaves the suite green.
  expect(html).toContain("The record says");
});

it("says nothing extra on a row that is at or under its total", () => {
  for (const refundedMinor of [0, 50000]) {
    const row = { ...base, refundedMinor };
    const html = rowHtml(render([row]));

    expect(refundRecordAboveTotal(row)).toBe(0);
    expect(html).not.toContain("more went back than this order was worth");
  }
});

it("does not state an excess against an order worth nothing", () => {
  // A missing or zero total has no value to be over, and a line claiming one would be a figure with
  // no denominator. The queue already treats a zero total as no cap rather than a cap of zero.
  const row = { ...base, total: 0, refundedMinor: 62000 };
  expect(refundRecordAboveTotal(row)).toBe(0);
});
