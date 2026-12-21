// The cap a queue row's money is measured against is not always the order's total.
//
// `RefundsTable` decided whether to print "of <cap>" by comparing `Number(row.total ?? 0)` against
// what is still owed, and printed the total as the cap. Two shapes fell out of that:
//
// - a row that recorded a cap of its own (`refundOwedMinor`) showed the order's total instead, so
//   the number beside "still owed" was a different figure from the one the payout is measured
//   against;
// - a row with a null or zero total read as having no cap at all, because `?? 0` made the
//   comparison false - permissive in the money direction on exactly the rows a repair or a legacy
//   write leaves behind.
//
// `refundCapOf` answers the question once, in the reader the screen already asks for its figures.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import RefundsTable from "../../apps/admin-ui/src/app/dashboard/refunds/RefundsTable";
import { refundCapOf } from "../../apps/admin-ui/src/utils/refund-queue";

const base = {
  id: "66f1a2b3c4d5e6f708091234",
  orderNumber: "ORD-2001",
  status: "Cancelled",
  total: 500,
  paymentMethod: "cash",
  canSettle: true,
  settleKind: "pay_by_hand" as const,
  refundAttempts: 0,
  refundLastAttemptAt: null,
  user: { id: "u1", name: "Nour", email: "nour@example.com" },
  shop: { id: "s1", name: "Cairo Crafts" },
};

const render = (rows: any[]) =>
  renderToStaticMarkup(React.createElement(RefundsTable, { rows, onSettle: () => {} }));

const rowHtml = (html: string, orderNumber: string) => {
  const start = html.indexOf(orderNumber);
  const next = html.indexOf("data-refund", start + 1);
  return html.slice(start, next === -1 ? undefined : next);
};

describe("the cap a queue row is measured against", () => {
  it("names the row's own envelope, not the order's total, when they differ", () => {
    // 200.00 recorded against a 500.00 order with nothing settled: "still owed 200.00 of 200.00"
    // would be a puzzle, and "of 500.00" promises 300.00 the settle route will never send, because
    // it pays the cap less the money back. The envelope is the cap, and here they agree.
    const row = { ...base, total: 500, refundStatus: "manual", refundOwedMinor: 20000, refundedMinor: 0 };

    const html = rowHtml(render([row]), "ORD-2001");

    expect(html).toContain("still owed");
    expect(html).not.toContain("of 500.00");
  });

  it("names the envelope when money has settled since and the figure is below it", () => {
    const row = { ...base, total: 500, refundStatus: "manual", refundOwedMinor: 20000, refundSettledMinor: 5000, refundSettledBaseMinor: 0 };

    const html = rowHtml(render([row]), "ORD-2001");

    expect(html).toContain("of 200.00");
    expect(html).not.toContain("of 500.00");
  });

  it("shows the recorded cap on a row whose total is missing", () => {
    // The row a repair leaves behind: a cap on record and no total. `?? 0` made the comparison
    // false and the cap vanished, which reads as "no cap" on a row that has one.
    const row = { ...base, total: null, refundStatus: "manual", refundOwedMinor: 80000, refundSettledMinor: 20000, refundSettledBaseMinor: 0 };

    const html = rowHtml(render([row]), "ORD-2001");

    expect(html).toContain("still owed");
    expect(html).toContain("of 800.00");
  });

  it("says nothing about a cap when the row has neither a recorded one nor a total", () => {
    // The other direction: no figure anywhere means no cap line, rather than a cap of zero.
    const row = { ...base, total: null, refundStatus: "manual", refundOwedMinor: null, refundSettledMinor: 0 };

    expect(refundCapOf(row as any)).toBeNull();
  });

  it("answers null for a row with neither a total nor a recorded cap", () => {
    const row = { ...base, total: 0, refundOwedMinor: 0 };

    expect(refundCapOf(row as any)).toBeNull();
  });
});
