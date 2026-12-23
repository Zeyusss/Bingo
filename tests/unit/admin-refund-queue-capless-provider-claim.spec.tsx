// Row 2786: a capless refund row told the operator the provider had already paid it.
//
// The row, measured on a live drive of /dashboard/refunds: refundStatus manual_pending,
// refundedMinor 25000, refundSettledMinor 0, no refundOwedMinor, openCaseId null, and a case on
// the order at manual_pending + decided. That case is what puts the row here
// (`settleThroughCase`, orders.ts:6583), and the cell read it as "Paid by the provider" with the
// body "The payment provider already sent this refund..." - on a row where nothing had been sent.
//
// The arm the screen already has for an unknown amount is the true one, and four rows down on the
// same screen it is what a capless row prints: "No amount recorded", with "A hand refund was
// started on this order and the amount it was for is not recorded here. Open the order and read
// what has happened on the case before paying anything." So this is the wrong branch, not a
// missing state, and no new copy is written here.
//
// The claim itself is kept where it is true: a row whose order reads refunded, with a figure, and
// a case still waiting, still says the provider sent it.
//
// The caveat that travels with the row and must not harden: the order was hand-built in the shape
// the backfill exists to repair (a cap missing from a row the queue holds). Whether a current
// writer produces it is a separate question, and this case does not answer it - it pins what the
// screen says when such a row is in front of a person.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import RefundsTable from "../../apps/admin-ui/src/app/dashboard/refunds/RefundsTable";
import { refundReason } from "../../apps/admin-ui/src/utils/refund-queue";

const UNKNOWN_AMOUNT_SENTENCE =
  "A hand refund was started on this order and the amount it was for is not recorded here. Open the order and read what has happened on the case before paying anything.";

const base = {
  id: "66f1a2b3c4d5e6f708091234",
  orderNumber: "ORD-1044",
  status: "Cancelled",
  total: 500,
  paymentMethod: "card",
  canSettle: false,
  refundAttempts: 0,
  refundLastAttemptAt: null,
  user: { id: "u1", name: "Nour", email: "nour@example.com" },
  shop: { id: "s1", name: "Cairo Crafts" },
};

// The row from the drive, exactly as it read there.
const capless = {
  ...base,
  refundStatus: "manual_pending",
  refundedMinor: 25000,
  refundSettledMinor: 0,
  refundOwedMinor: null,
  openCaseId: null,
  settleThroughCase: true,
};

// The same order with the figure the row was missing: a case still waiting, and the money that
// went back already recorded.
const providerPaid = {
  ...base,
  refundStatus: "refunded",
  refundedMinor: 50000,
  refundSettledMinor: 50000,
  refundOwedMinor: 50000,
  openCaseId: null,
  settleThroughCase: true,
};

// The two priced rows the queue shows above it, kept in the frame so the change is visibly local.
const priced = [
  // A cap of 500.00 with 150.00 already settled: 350.00 still owed.
  { ...base, id: "66f1a2b3c4d5e6f708091235", orderNumber: "ORD-1201", refundStatus: "manual", paymentMethod: "cash", refundOwedMinor: 50000, refundSettledMinor: 15000, canSettle: true, settleKind: "pay_by_hand" as const },
  // The same cap with 400.00 settled: 100.00 still owed.
  { ...base, id: "66f1a2b3c4d5e6f708091236", orderNumber: "ORD-1202", refundStatus: "manual", paymentMethod: "cash", refundOwedMinor: 50000, refundSettledMinor: 40000, canSettle: true, settleKind: "pay_by_hand" as const },
];

const render = (rows: any[]) =>
  renderToStaticMarkup(React.createElement(RefundsTable, { rows, onSettle: () => {} }));

const rowHtml = (html: string, orderNumber: string) => {
  const start = html.indexOf(orderNumber);
  const next = html.indexOf("data-refund", start + 1);
  return html.slice(start, next === -1 ? undefined : next);
};

describe("a capless row a case is waiting on", () => {
  it("says the amount is not recorded instead of telling the operator the provider paid it", () => {
    const html = render([capless]);
    const row = rowHtml(html, "ORD-1044");

    expect(row).toContain("No amount recorded");
    expect(row).not.toContain("Paid by the provider");
    expect(row).toContain(UNKNOWN_AMOUNT_SENTENCE);
    expect(row).not.toContain("already sent this refund");
  });

  it("still gives the operator a control that reaches the case", () => {
    const row = rowHtml(render([capless]), "ORD-1044");

    expect(row).toContain("Open the case");
    expect(row).toContain(`/order/${capless.id}`);
  });

  // The reason is the sentence under the row and the caption is the cell beside it, and they are
  // two readers of one state. Asking the helper directly pins the half a caption change could
  // leave behind.
  it("answers the reason with the unknown-amount sentence, not the provider one", () => {
    expect(refundReason(capless)).toBe(UNKNOWN_AMOUNT_SENTENCE);
  });
});

describe("a row the provider really did pay", () => {
  it("still says so, because its figure is on the record", () => {
    const row = rowHtml(render([providerPaid]), "ORD-1044");

    expect(row).toContain("Paid by the provider");
    expect(row).toContain("Open the case");
    expect(row).not.toContain("No amount recorded");
  });

  it("answers the reason with the provider sentence", () => {
    expect(refundReason(providerPaid)).toBe(
      "The payment provider already sent this refund, and a case on this order was decided and is waiting for the hand payout to be recorded. Open the case and settle it to close it.",
    );
  });
});

// The half the first cut left behind: a cap on the record with nothing sent. The refund route
// writes `refundOwedMinor` with `refundOwedSource: "cap"` when an attempt leaves the buyer owed
// money, and a failed or still-parked attempt settles nothing - so the cap is there and no money
// moved. A case at manual_pending + decided puts the row here with `settleThroughCase` (row 2790),
// and the old gate on `owed !== null` read that cap as the provider's word.
const capped = {
  ...base,
  refundStatus: "manual_pending",
  refundedMinor: 25000,
  refundSettledMinor: 0,
  refundOwedMinor: 40000,
  openCaseId: null,
  settleThroughCase: true,
};

const STILL_OWED_SENTENCE =
  "A hand refund was started and has not been finished. Finish it, or record where the money went.";

describe("a capped row a case is waiting on, with nothing sent", () => {
  it("says what is still owed instead of claiming the provider paid it", () => {
    const row = rowHtml(render([capped]), "ORD-1044");

    expect(row).not.toContain("Paid by the provider");
    expect(row).toContain("400.00");
    expect(row).toContain(STILL_OWED_SENTENCE);
    expect(row).toContain("Open the case");
  });

  it("answers the reason with the still-owed sentence", () => {
    expect(refundReason(capped)).toBe(STILL_OWED_SENTENCE);
  });
});

// The other half: the money that moved without the order reading refunded. A settled figure above
// zero is enough on its own, which is what a gate on the order's status alone would lose.
const settledOnTheRecord = {
  ...base,
  refundStatus: "manual_pending",
  refundedMinor: 25000,
  refundSettledMinor: 40000,
  refundOwedMinor: 40000,
  openCaseId: null,
  settleThroughCase: true,
};

describe("a row whose money moved, on the settled figure alone", () => {
  it("still says the provider paid it", () => {
    const row = rowHtml(render([settledOnTheRecord]), "ORD-1044");

    expect(row).toContain("Paid by the provider");
    expect(row).not.toContain("No amount recorded");
    expect(refundReason(settledOnTheRecord)).toBe(
      "The payment provider already sent this refund, and a case on this order was decided and is waiting for the hand payout to be recorded. Open the case and settle it to close it.",
    );
  });
});

describe("the priced rows above it", () => {
  it("are unchanged: 350.00 of 500.00 and 100.00 of 500.00", () => {
    const html = render([...priced, capless]);

    const first = rowHtml(html, "ORD-1201");
    const second = rowHtml(html, "ORD-1202");
    expect(first).toContain("350.00");
    expect(first).toContain("of 500.00");
    expect(second).toContain("100.00");
    expect(second).toContain("of 500.00");
    expect(first).toContain("Record a hand payout");
    expect(second).toContain("Record a hand payout");
  });
});
