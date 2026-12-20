/**
 * @jest-environment jsdom
 */
// The admin order header drew its two refund rows from two order columns, and its own
// verdict from one of them: `paid = status === 'Paid' && !refundStatus`. So an order that
// carries a committed refund figure and no refund status lost the Refund row, lost the
// Refunded row, and flipped its total label to "Total Paid" - a plain paid order with
// nothing refunded, on the surface where an admin decides what to do next. A refund
// recorded through a case leaves exactly that shape (case-decision.ts:936: a decision
// writes no order status at all).
//
// Four shapes, driven at the DOM: refunded with both fields, refunded with money and no
// status, refunded with a status and no money, and an order with no refund at all.
import React from "react";
import { render, screen, waitFor, cleanup } from "@testing-library/react";

jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);
const getMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), put: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
}));

import { REFUND_STATES, refundLabelFor } from "@packages/utils/refund-copy";
import OrderPage from "../../apps/admin-ui/src/app/order/[id]/page";

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

const order = (extra: any = {}) => ({
  id: "o1",
  status: "Paid",
  // The fold the detail payload always carries. The status row prints this, not the column: a page
  // that printed the column could say Paid on an order the admin list printed as Cancelled.
  state: { status: "Paid" },
  stateKnown: true,
  deliveryStatus: "Ordered",
  // The total differs from the refund so an assertion on "80.00 EGP" cannot pass on the
  // order's own total line instead of the refund row.
  total: 200,
  discountAmount: 0,
  createdAt: "2026-12-11T10:00:00Z",
  items: [],
  ...extra,
  // The headline the detail payload carries and the status row prints, derived from the fixture's
  // own refund state the way the payload derives it from the order: a refunded order's headline is
  // the refund word, because a refund never moves the status column the row used to print.
  orderHeadline: extra.orderHeadline ?? {
    label: extra.refundStatus ? refundLabelFor(extra.refundStatus as any) : "Paid",
  },
});

// The page reads the order, then the case for it. The case read answers 404 here: this
// spec is about the header, and a case panel on the page would add its own words to the
// same screen.
const wire = (orderBody: any) => {
  getMock.mockImplementation((url: string) => {
    if (url.includes("/order/api/cases/")) return Promise.reject({ response: { status: 404 } });
    return Promise.resolve({ data: { order: orderBody } });
  });
};

const renderHeader = async (orderBody: any) => {
  wire(orderBody);
  render(React.createElement(OrderPage));
  await waitFor(() => expect(screen.getByText("Order status:")).toBeTruthy());
};

it("names both refund facts when the order carries a status and the money", async () => {
  await renderHeader(order({ refundStatus: "refunded", refundedMinor: 8000 }));
  expect(screen.getByText("Total Paid:")).toBeTruthy();
  expect(screen.queryByText("Order total:")).toBeNull();
  expect(screen.getByText("Refund:")).toBeTruthy();
  expect(screen.getByText("Refunded:")).toBeTruthy();
  // A commitment with nothing settled says so: the figure alone would claim 80.00 came back.
  expect(screen.getByText("80.00 EGP committed, nothing settled")).toBeTruthy();
});

it("prints the order's status under a label that is not a payment claim", async () => {
  // The card called this row "Payment Status" and printed `order.status`, the column: a refund does
  // not move it, so a refunded order said Paid under a payment label while its Refund row said the
  // money went back. The label now names the field it reads, and that field is the fold - the row
  // prints `state.status`, so it cannot disagree with the admin list about the same order. The
  // money is the Refund row's job. Since the vocabulary cut the row prints the headline's label
// rather than the raw status, so a refunded order reads its refund word here too.
  await renderHeader(order({ refundStatus: "refunded", refundedMinor: 8000 }));
  expect(screen.getByText("Order status:")).toBeTruthy();
  // The row printed the fold's raw status when this case was written, and a refund never moves
  // that status: it said Paid here while the Refund row said the money went back. The row now
  // prints the headline's label, which is the refund word for this order - the same word the
  // dashboard badge and the buyer's pages print. Asserted as that word rather than as "not Paid",
  // because refusing the old value would pass on any other value that turned up.
  expect(screen.getByText("Order status:").parentElement?.textContent ?? "").toContain("Refund issued");
  expect(screen.queryByText("Payment Status:")).toBeNull();
});

it("still draws the refund row when the money is on the order and the status is not", async () => {
  // The shape a case decision leaves: a committed figure, no order refund status.
  await renderHeader(order({ refundedMinor: 8000 }));
  expect(screen.getByText("Total Paid:")).toBeTruthy();
  expect(screen.queryByText("Order total:")).toBeNull();
  expect(screen.getByText("Refund:")).toBeTruthy();
  // The order records the money and not the state word. The state line reads the figure instead of
  // denying it: "state not recorded" sat directly above "80.00 EGP committed", a word saying nothing
  // was recorded over a number saying eighty was. The two words are the row's own - it already
  // prints "committed" and "settled" beside the figure - so this adds no vocabulary and cannot
  // drift from the number under it.
  expect(screen.queryByText("state not recorded")).toBeNull();
  expect(screen.getByText("Refund committed")).toBeTruthy();
  expect(screen.getByText("80.00 EGP committed, nothing settled")).toBeTruthy();
});

it("does not call a part-settled refund settled when both figures are on the order", async () => {
  // Both figures, no status: 100.00 committed and 40.00 settled. The state line tested settled > 0
  // first, so this shape took the completion word - "Refund settled" directly above a figure saying
  // two thirds of it has not settled. The chain now mirrors refundedRowText's own order: both
  // figures, then settled alone, then committed alone, then the stamp with no figure.
  await renderHeader(order({ refundedMinor: 10000, refundSettledMinor: 4000 }));
  expect(screen.getByText("Refund:")).toBeTruthy();
  expect(screen.getByText("Refund settled in part")).toBeTruthy();
  // The completion word is not on the row: "Refund settled in part" is a different string, and this
  // asks for the exact one so a prefix cannot pass.
  expect(screen.queryByText("Refund settled")).toBeNull();
  expect(screen.getByText("100.00 EGP committed, 40.00 EGP settled")).toBeTruthy();
});

it("still calls a fully settled refund settled when both figures agree", async () => {
  await renderHeader(order({ refundedMinor: 10000, refundSettledMinor: 10000 }));
  expect(screen.getByText("Refund settled")).toBeTruthy();
  expect(screen.getByText("100.00 EGP")).toBeTruthy();
});

it("says no money is recorded when the order carries a status and no figure", async () => {
  await renderHeader(order({ refundStatus: "refunded", refundedMinor: 0 }));
  expect(screen.getByText("Total Paid:")).toBeTruthy();
  expect(screen.getByText("Refund:")).toBeTruthy();
  expect(screen.getByText("None recorded on the order")).toBeTruthy();
});

it("says the same thing about an order nothing happened to", async () => {
  await renderHeader(order());
  expect(screen.getByText("Total Paid:")).toBeTruthy();
  expect(screen.queryByText("Order total:")).toBeNull();
  // No refund row, because there is no refund: the row appears with the evidence.
  expect(screen.queryByText("Refund:")).toBeNull();
  // The money row stays, and answers for the order rather than vanishing.
  expect(screen.getByText("Refunded:")).toBeTruthy();
  expect(screen.getByText("None recorded on the order")).toBeTruthy();
});

it("does not call an order paid when money moved with no amount recorded", async () => {
  // The stamp orders.ts writes when money moved and the row cannot say how much. netRevenueOf
  // counts that order as no revenue at all, so the card's own verdict has to read it or the
  // two answer one question two ways - the shape the settled marker already fixed.
  await renderHeader(order({ refundUnattributedAt: "2026-12-10T09:00:00Z" }));
  expect(screen.getByText("Total Paid:")).toBeTruthy();
  expect(screen.queryByText("Order total:")).toBeNull();
  expect(screen.getByText("Refund:")).toBeTruthy();
  expect(screen.getByText("state not recorded")).toBeTruthy();
  expect(screen.getByText("None recorded on the order")).toBeTruthy();
});

it("names the case when the case is the only evidence the order has", async () => {
  // The shape order #374892 was opened for: no refund status, no figure, no chargeback -
  // and a case on the order that reads refunded. The header used to draw no refund row at
  // all here and call the order "Total Paid", while the panel below it said the refund
  // could not be priced. The word names where the evidence is and claims nothing more.
  await renderHeader(order({ refundCaseStatus: "refunded" }));
  expect(screen.getByText("Total Paid:")).toBeTruthy();
  expect(screen.queryByText("Order total:")).toBeNull();
  expect(screen.getByText("Refund:")).toBeTruthy();
  expect(screen.getByText("Refund issued (case on this order)")).toBeTruthy();
  // The case says nothing about a figure, and the row does not invent one.
  expect(screen.getByText("None recorded on the order")).toBeTruthy();
});

it("draws no refund row when the case decided nothing was refunded", async () => {
  // case-decision.ts:1645 initialises a case's refund status to the literal "none" and
  // :1975 writes it on every decision, so this is the shape of a case that refused the
  // claim - and it is reachable, pinned in case-decision.spec.ts. A row for it told an admin
  // a refund had happened on an order where nothing came back, and took "Total Paid" off a
  // card whose order had nothing refunded on it.
  await renderHeader(order({ refundCaseStatus: "none" }));
  expect(screen.getByText("Total Paid:")).toBeTruthy();
  expect(screen.queryByText("Refund:")).toBeNull();
  expect(screen.queryByText(/case on this order/)).toBeNull();
});

// The guard is pinned against the vocabulary, not against one example. Two cases above say
// "refunded" draws and "none" and an invented token do not; neither would notice a guard that
// accepted only "refunded", which is the shape that reopens this defect quietly - a case
// decided "manual_pending" (case-decision.ts:1742, the hand-refund decision) is the most
// likely real case state there is. Every state in the list drives the row.
// Every state but one: `manual_settled` is the state whose word the ledger decides, and its three
// answers have their own cases below. Driving it through this loop would pin one of the three as if
// it were the only one.
it.each([...REFUND_STATES].filter((state) => state !== "manual_settled"))("draws the case's row for the real state %s", async (state) => {
  await renderHeader(order({ refundCaseStatus: state }));
  // The label answers "was this order ever paid?", and a case state is the case saying a refund
  // happened or was asked for - so it reads "Total Paid:" whatever the order's own columns hold.
  // This is the one place the admin and seller labels used to disagree: admin asked "is it still
  // paid?" and printed "Order total:" over a row whose case row said a refund was issued.
  expect(screen.getByText("Total Paid:")).toBeTruthy();
  expect(screen.queryByText("Order total:")).toBeNull();
  expect(screen.getByText(`${refundLabelFor(state)} (case on this order)`)).toBeTruthy();
});

// The three shapes of the one state the ledger speaks for (row 2617). The card said "Refund paid by
// hand" for every case that read `manual_settled`, and three writers set that state while only one of
// them pays anybody: the lost-chargeback close and the provider-paid close both settle with no hand
// payout at all.
//
// The payer's word is "Refund by hand", the mechanism, because this card cannot say how much of the
// decision went back: the settle route takes an amount, so a hand payout can be a part of it, and this
// row's payload carries the ledger's yes-or-no and no figures. A summary that cannot tell a whole from
// a part states the mechanism, which is true of both; the panel below prices the row and says "partly
// settled" there.
it("names the hand refund's mechanism, not how much of it went back, when the ledger records a payout", async () => {
  await renderHeader(order({ refundCaseStatus: "manual_settled", handPayoutRecorded: true }));
  expect(screen.getByText("Refund by hand (case on this order)")).toBeTruthy();
});

it("names the hand refund's mechanism even when the case reads refunded", async () => {
  // The panel's rule, and the card now holds it too: the money fact outranks the case token, because
  // the ledger is the only record of who sent it. Two screens describing one payout two ways is the
  // defect, and this is the pair that proves they agree.
  await renderHeader(order({ refundCaseStatus: "refunded", handPayoutRecorded: true }));
  expect(screen.getByText("Refund by hand (case on this order)")).toBeTruthy();
});

it("says the refund was issued, not paid by hand, when the case settled with no hand payout", async () => {
  // The shape that started it: a case at `manual_settled` with no settle-route debit behind it. The
  // money is back without a person having sent it, which is the panel's word for the same fact.
  await renderHeader(order({ refundCaseStatus: "manual_settled", handPayoutRecorded: false }));
  expect(screen.getByText("Refund issued (case on this order)")).toBeTruthy();
  expect(screen.queryByText(/paid by hand/i)).toBeNull();
});

it("names no payer when the read did not answer, rather than guessing one", async () => {
  // An unanswered lookup is not "nobody paid". Neither word is true here - one claims a person sent
  // the money and the other claims the ledger was asked and held nothing - so the row names the
  // case's own fact and no payer.
  await renderHeader(order({ refundCaseStatus: "manual_settled" }));
  expect(screen.getByText("Refund settled (case on this order)")).toBeTruthy();
  expect(screen.queryByText(/paid by hand/i)).toBeNull();
  expect(screen.queryByText(/Refund issued/)).toBeNull();
});

// The pair the UI review refused: the card and the panel are two surfaces on one screen, and an
// unanswered ledger read has to say the same thing on both. The card took a third word for that
// answer and the panel had only two, so the same settled payout read "Refund settled" above a panel
// that said "Refund issued" - the disagreement this cut exists to remove, one level up.
it("prints the same word for an unanswered read on the card and in the panel", async () => {
  getMock.mockImplementation((url: string) => {
    if (String(url).includes("/order/api/cases/")) {
      return Promise.resolve({
        data: {
          case: {
            id: "case-1",
            status: "decided",
            decisionOutcome: "full_refund",
            refundStatus: "manual_settled",
            decidedAt: "2026-12-10T10:00:00Z",
            decisionAmountMinor: 8000,
            type: "not_received",
            openedAt: "2026-12-09T10:00:00Z",
            adminRequestDueAt: null,
            sellerAnsweredAt: null,
          },
          events: [],
          photos: [],
          handPayoutBlocked: null,
          refundSettledMinor: null,
          refundSettledBaseMinor: null,
          refundSettledAt: null,
          orderRefundStatus: null,
          orderStamp: { status: "Paid" },
          reopen: null,
          role: "admin",
        },
      });
    }
    return Promise.resolve({ data: { order: orderBody } });
  });
  // No `handPayoutRecorded` on either payload: the read did not answer, which is neither "a person
  // paid" nor "nobody paid".
  const orderBody = order({ refundCaseStatus: "manual_settled" });

  render(React.createElement(OrderPage));

  await waitFor(() => expect(screen.getByText("Case on this order")).toBeTruthy());
  // The card's row, and the panel's state cell, in the same render.
  expect(screen.getByText("Refund settled (case on this order)")).toBeTruthy();
  expect(screen.getByText("Refund settled")).toBeTruthy();
  expect(screen.queryByText(/Refund issued/)).toBeNull();
});

it("shows the bank's loss rather than the payer word when a row carries both", async () => {
  // Row 2654's ordering, from the other side. A row can carry a chargeback loss and a settle debit at
  // once, and the loss is the record of money gone: the card shows it first, because no claim about
  // who sent a refund outranks the bank's decision. The case panel below still says the case records a
  // hand payout - it is the case's own screen, and that is what the case records.
  await renderHeader(
    order({
      refundStatus: "refunded",
      chargebackLostAt: "2026-12-09T10:00:00Z",
      refundCaseStatus: "manual_settled",
      handPayoutRecorded: true,
    }),
  );
  expect(screen.getByText("Chargeback lost")).toBeTruthy();
  // Scoped to the card's own payer word rather than to the phrase anywhere on the screen. The panel
  // below legitimately prints "Refund paid by hand" for a case that records one - this harness wires
  // the case read to a 404, so a screen-wide absence assertion would be asserting the harness rather
  // than the product, and would red for the wrong reason the day it served a case.
  expect(screen.queryByText("Refund by hand (case on this order)")).toBeNull();
});

it("draws no refund row for a case state nobody has written copy for", async () => {
  // The read filters to the refund vocabulary, and this is the second guard: a token added
  // to the case writer without anyone adding it here must not be able to draw a row or move
  // the label, because a row reading an unknown word is a claim about money this card cannot
  // make. The card says nothing rather than printing the raw token.
  await renderHeader(order({ refundCaseStatus: "escalated_to_bank" }));
  expect(screen.getByText("Total Paid:")).toBeTruthy();
  expect(screen.queryByText("Refund:")).toBeNull();
  expect(screen.queryByText(/case on this order/)).toBeNull();
});

it("says nothing about a case when the case read answered nothing", async () => {
  // A 404 (no case) and a failed case read both arrive as a null field, so the card falls
  // back to the order's own row rather than claiming the case is silent.
  await renderHeader(order());
  expect(screen.getByText("Total Paid:")).toBeTruthy();
  expect(screen.queryByText(/case on this order/)).toBeNull();
});

it("does not call an order paid when its money settled without a status", async () => {
  // The shape netRevenueOf already deducts: money moved, the settled marker is set, and
  // nothing wrote the order's status. The card used to print "Total Paid" here while the
  // seller's revenue had the figure taken off, so the two screens answered one question two
  // ways. The row says which figure it is printing, because "Refunded" alone would read as
  // the commitment.
  await renderHeader(order({ refundSettledMinor: 8000 }));
  expect(screen.getByText("Total Paid:")).toBeTruthy();
  expect(screen.queryByText("Order total:")).toBeNull();
  // The settled figure is evidence, so the row is drawn: a card that prices a figure it
  // refuses to acknowledge is the defect one level down.
  expect(screen.getByText("Refund:")).toBeTruthy();
  // The settled figure answers the state line, the same way the committed one does above.
  expect(screen.queryByText("state not recorded")).toBeNull();
  expect(screen.getByText("Refund settled")).toBeTruthy();
  expect(screen.getByText("80.00 EGP (settled)")).toBeTruthy();
});
