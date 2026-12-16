/**
 * @jest-environment jsdom
 */
// Row 2651: the card and the panel name one payout, and nothing read them together.
//
// #1929 fixed the pair and the pair had no guard. The card's word was asserted in
// admin-order-header-refund-rows.spec.tsx and admin-order-detail-case-status.spec.ts, the panel's in
// admin-case-refund-panel.spec.tsx and case-refund-panel-refresh-after-settle.spec.tsx, and no spec
// held both for one order in one state. The defect was never that either reader was wrong on its own:
// it was that the card named a hand payout off the case field while the panel, reading the ledger,
// said the refund was issued - and the disagreement was invisible to every spec in the suite until
// somebody opened the screen.
//
// Each test reads the two word functions first and then the two rendered surfaces, in that order,
// because the halves fail differently: the direct pair says which reader moved, and the render says
// that the page still wires those readers to the two components that print them. A test that only
// rendered the page could not tell which of the two readers had changed.
//
// Three states, because the read has three answers for a settled case and each is a different word:
// the settle route's `cod_settlement` debit (a person paid), no such row (the money came back another
// way), and a lookup that did not answer (nobody knows who paid). All three are asserted here, jointly,
// because a guard that covers one answer leaves the other two open - and the disagreement this row
// exists for happened between two of them.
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
  default: { get: (...args: any[]) => getMock(...args), put: jest.fn(), post: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
}));

import { casePanelRefundWord, caseRefundWord } from "../../apps/admin-ui/src/utils/order-refund-state";
import OrderPage from "../../apps/admin-ui/src/app/order/[id]/page";

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

// One order, and the case that carries its refund evidence. The order's own refund status is null on
// purpose: a refund recorded through a case writes the case and not the order, so the case row is the
// only place this money is described - which is what makes both surfaces speak from the same fact.
const theOrder = (handPayoutRecorded?: boolean) => ({
  id: "o1",
  status: "Paid",
  deliveryStatus: "Ordered",
  total: 200,
  discountAmount: 0,
  createdAt: "2026-12-11T10:00:00Z",
  items: [],
  refundStatus: null,
  refundCaseStatus: "manual_settled",
  ...(handPayoutRecorded === undefined ? {} : { handPayoutRecorded }),
});

const theCase = (handPayoutRecorded?: boolean) => ({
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
  ...(handPayoutRecorded === undefined ? {} : { handPayoutRecorded }),
});

const openTheOrder = (handPayoutRecorded?: boolean) => {
  const orderBody = theOrder(handPayoutRecorded);
  const caseBody = theCase(handPayoutRecorded);
  getMock.mockImplementation((url: string) => {
    if (String(url).includes("/order/api/cases/")) return Promise.resolve({ data: caseBody });
    return Promise.resolve({ data: { order: orderBody } });
  });
  render(React.createElement(OrderPage));
};

it("names the hand payout on both readers and on both surfaces when the ledger records one", async () => {
  // The readers first: one case state, one ledger answer, the two words the admin's screen prints.
  expect(caseRefundWord("manual_settled", true)).toBe("Refund paid by hand (case on this order)");
  expect(casePanelRefundWord("manual_settled", true)).toBe("Refund paid by hand");

  openTheOrder(true);
  // Waited for the case, because the panel below the card is the second half of this assertion.
  await waitFor(() => expect(screen.getByText("Case on this order")).toBeTruthy());
  expect(screen.getByText("Refund paid by hand (case on this order)")).toBeTruthy();
  expect(screen.getByText("Refund paid by hand")).toBeTruthy();
});

it("says the refund was issued on both readers and both surfaces when no hand payout is recorded", async () => {
  // The shape that was the defect: a case that reads `manual_settled` with no settle-route debit
  // behind it - the lost-chargeback close and the provider-paid close both land here - so a person
  // did not send this money and neither reader may say one did.
  expect(caseRefundWord("manual_settled", false)).toBe("Refund issued (case on this order)");
  expect(casePanelRefundWord("manual_settled", false)).toBe("Refund issued");

  openTheOrder(false);
  await waitFor(() => expect(screen.getByText("Case on this order")).toBeTruthy());
  expect(screen.getByText("Refund issued (case on this order)")).toBeTruthy();
  expect(screen.getByText("Refund issued")).toBeTruthy();
  // And the claim neither surface may make, asserted across the whole screen rather than per
  // component. The panel's sentence may still say "Nothing is paid by hand from this screen" - that is
  // a denial, and a rule that forbade the phrase outright would forbid the true sentence with it - so
  // what is asserted absent is the claim itself, in either reader's words.
  expect(screen.queryByText("Refund paid by hand")).toBeNull();
  expect(screen.queryByText("Refund paid by hand (case on this order)")).toBeNull();
});

it("names no payer on either reader or either surface when the read did not answer", async () => {
  // The third answer, and neither of the other two words is true of it: "Refund paid by hand" claims a
  // person sent the money, and "Refund issued" claims the ledger was asked and held nothing. The key is
  // absent from both payloads here, which is how a failed lookup reaches the page.
  expect(caseRefundWord("manual_settled", undefined)).toBe("Refund settled (case on this order)");
  expect(casePanelRefundWord("manual_settled", undefined)).toBe("Refund settled");

  openTheOrder(undefined);
  await waitFor(() => expect(screen.getByText("Case on this order")).toBeTruthy());
  expect(screen.getByText("Refund settled (case on this order)")).toBeTruthy();
  expect(screen.getByText("Refund settled")).toBeTruthy();
  // And neither surface picks one of the other two words for it.
  expect(screen.queryByText("Refund paid by hand")).toBeNull();
  expect(screen.queryByText("Refund paid by hand (case on this order)")).toBeNull();
  expect(screen.queryByText("Refund issued (case on this order)")).toBeNull();
});

it("reads a padded status as the settled state, and both readers say the same word for it", () => {
  // The one behaviour delta this move carries. The panel's closure compared the raw status; the
  // exported reader trims it first, which is the card's own rule. So a row stored as "manual_settled "
  // - no writer produces one, which is why nothing else in the suite reds - used to fall through to
  // `stateWords` and print the raw token ("manual settled ") on the panel, while the card had always
  // trimmed and called the same row "Refund issued". Dropping the trim reds here, on a word, instead
  // of riding along unpinned.
  expect(caseRefundWord("manual_settled ", false)).toBe("Refund issued (case on this order)");
  expect(casePanelRefundWord("manual_settled ", false)).toBe("Refund issued");
  // And the payer branch does not depend on the token at all: with the ledger's yes, the padded row
  // prints the payer word on both readers, so the trim can only ever decide the settled word.
  expect(caseRefundWord("manual_settled ", true)).toBe("Refund paid by hand (case on this order)");
  expect(casePanelRefundWord("manual_settled ", true)).toBe("Refund paid by hand");
});

it("names the payer on both surfaces after a settle that also wrote the order's own status", async () => {
  // Row 2654, and the shape a live drive found: the hand settle writes the order's refund status as
  // well as the case, so the order reads "refunded" and the card's `refundWord` is "Refund issued" -
  // which used to win the row over a panel saying "Refund paid by hand" directly below it. No order
  // refund state names a payer, so the ledger's word has to outrank the order's here.
  expect(caseRefundWord("manual_settled", true)).toBe("Refund paid by hand (case on this order)");
  expect(casePanelRefundWord("manual_settled", true)).toBe("Refund paid by hand");

  const settledOrder = { ...theOrder(true), refundStatus: "refunded", refundedMinor: 8000 };
  getMock.mockImplementation((url: string) => {
    if (String(url).includes("/order/api/cases/")) return Promise.resolve({ data: theCase(true) });
    return Promise.resolve({ data: { order: settledOrder } });
  });
  render(React.createElement(OrderPage));

  await waitFor(() => expect(screen.getByText("Case on this order")).toBeTruthy());
  expect(screen.getByText("Refund paid by hand (case on this order)")).toBeTruthy();
  expect(screen.getByText("Refund paid by hand")).toBeTruthy();
  expect(screen.queryByText("Refund issued (case on this order)")).toBeNull();
});
