/**
 * @jest-environment jsdom
 */
// A partial case decision refunds money, and the admin order page then carried two contradictory
// statements at once: the header said "Refunded: None recorded on the order" while the case panel
// directly below it said the refund was issued. The panel re-reads after the write and the header
// did not - the header printed the page-load read of the order, which a decision never refreshes.
//
// Measured on the running screen before this cut: the partial decision posted, the only read the
// page made afterwards was the panel's own `GET /order/api/cases/<orderId>`, and no order read was
// issued at all. The header still read "None recorded on the order" at +2s and +10s, and only a
// reload cleared it.
//
// The header now prints the pair the panel's own read reports, so both halves of the screen come
// from one read. These cases hold that: the order read says nothing was refunded, the case read
// says 50.00 went back, and the header must print the case read's figure.
import React from "react";
import { render, screen, waitFor, cleanup, fireEvent } from "@testing-library/react";

jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);
const getMock = jest.fn();
const postMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: (...args: any[]) => postMock(...args), put: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
}));

import OrderPage from "../../apps/admin-ui/src/app/order/[id]/page";

afterEach(() => {
  cleanup();
  getMock.mockReset();
  postMock.mockReset();
});

// The order as the page loaded it, before the decision: nothing refunded. The total differs from
// the refund so an assertion on "50.00 EGP" cannot pass on the order's total line.
const orderAtLoad = (extra: any = {}) => ({
  id: "o1",
  status: "Paid",
  deliveryStatus: "Ordered",
  total: 300,
  discountAmount: 0,
  refundedMinor: 0,
  refundSettledMinor: 0,
  createdAt: "2026-12-01T10:00:00Z",
  items: [],
  ...extra,
});

const openCase = (extra: any = {}) => ({
  id: "case-1",
  status: "open",
  type: "not_received",
  decisionAmountMinor: null,
  refundOwedMinor: null,
  decidedAt: null,
  openedAt: "2026-12-19T09:00:00.000Z",
  photos: null,
  ...extra,
});

const decidedCase = (extra: any = {}) => ({
  id: "case-1",
  refundStatus: "manual_pending",
  decisionAmountMinor: 5000,
  refundOwedMinor: 5000,
  decidedAt: "2026-12-09T06:00:00.000Z",
  ...extra,
});

const wire = (orderBody: any, caseBody: any, money: any = {}) => {
  getMock.mockImplementation((url: string) => {
    if (url.includes("/order/api/cases/"))
      return Promise.resolve({
        data: { case: caseBody, refundSettledMinor: null, refundSettledBaseMinor: null, ...money },
      });
    return Promise.resolve({ data: { order: orderBody } });
  });
};

const renderPage = async (orderBody: any, caseBody: any, money: any = {}) => {
  wire(orderBody, caseBody, money);
  render(React.createElement(OrderPage));
  // Wait on the panel's own content, not on the page card's "Refund state" label: that label is the
  // order card's and renders before the case read answers, which is exactly the window this cut is
  // about - the first version of this spec asserted in that window and passed a header that had not
  // yet been given the panel's figures.
  await waitFor(() => expect(screen.getByText("Amount to pay the buyer")).toBeTruthy());
};

it("prints the case read's settled refund in the header, not the page-load column", async () => {
  await renderPage(orderAtLoad(), decidedCase(), { refundSettledMinor: 5000, orderRefundedMinor: 5000 });
  // The case read says the money went back, and the header is the half that has to catch up: the
  // panel's figures arrive one render after the panel does, so this waits for the row to change
  // rather than sampling it in the window where the two halves still disagree.
  // Read the header's own row rather than the whole page: the panel prints the same figure in its
  // amount cell, and a page-wide query would pass on the panel's copy while the header still said
  // nothing was refunded - which is the defect itself.
  const headerRow = () => screen.getByText("Refunded:").parentElement?.textContent ?? "";
  await waitFor(() => expect(headerRow()).toContain("50.00 EGP"));
  expect(headerRow()).not.toContain("None recorded on the order");
});

it("names both figures when the case read holds a commitment and less settled", async () => {
  await renderPage(orderAtLoad(), decidedCase(), { refundSettledMinor: 2000, orderRefundedMinor: 5000 });
  // The same shape the row prints from the order's columns, from the panel's read instead: the
  // commitment and what actually moved are different numbers and the header says which is which.
  await waitFor(() => expect(screen.getByText("50.00 EGP committed, 20.00 EGP settled")).toBeTruthy());
});

it("falls back to the order's own columns when no case read answered", async () => {
  // No case for this order: the panel's read 404s, nothing is reported up, and the header is the
  // page's own read. That row must still print its figure rather than going blank.
  getMock.mockImplementation((url: string) => {
    if (url.includes("/order/api/cases/")) return Promise.reject({ response: { status: 404 } });
    return Promise.resolve({ data: { order: orderAtLoad({ refundedMinor: 8000 }) } });
  });
  render(React.createElement(OrderPage));
  await waitFor(() => expect(screen.getByText("Order status:")).toBeTruthy());
  expect(screen.getByText("80.00 EGP committed, nothing settled")).toBeTruthy();
});

// The decision path re-reads through `reReadUntilPriced`, a different loop from the post-write
// re-read above, and it is the read a partial decision actually waits on. The committed figure was
// wired into it with nothing holding it: removing that one line left the whole suite green, because
// every case here started from a decided case instead of driving one. This case posts the decision
// and then reads the header, so that line has a case of its own.
it("carries the committed figure through the decision path's own re-read", async () => {
  let caseReads = 0;
  getMock.mockImplementation((url: string) => {
    if (url.includes("/order/api/cases/")) {
      caseReads += 1;
      // The first read is the case as the page opens it; every read after the write is the decided
      // case, which is the only shape the decision path's loop can see.
      const afterDecision = caseReads > 1;
      return Promise.resolve({
        data: {
          case: afterDecision ? decidedCase() : openCase(),
          events: [],
          photos: [],
          handPayoutBlocked: null,
          reopen: null,
          refundSettledMinor: afterDecision ? 5000 : 0,
          refundSettledBaseMinor: null,
          refundSettledAt: null,
          orderRefundStatus: afterDecision ? "manual_pending" : null,
          orderRefundOwedMinor: afterDecision ? 5000 : null,
          orderRefundedMinor: afterDecision ? 5000 : 0,
          handPayoutRecorded: false,
          orderStamp: null,
        },
      });
    }
    return Promise.resolve({
      data: {
        order: orderAtLoad({
          items: [
            {
              id: "line-1",
              productId: "p1",
              title: "Handmade bowl",
              quantity: 1,
              price: 300,
              product: { title: "Handmade bowl" },
            },
          ],
        }),
      },
    });
  });
  postMock.mockResolvedValue({ data: { success: true } });

  render(React.createElement(OrderPage));
  await waitFor(() => expect(screen.getByText("Refund the buyer")).toBeTruthy());

  const headerRow = () => screen.getByText("Refunded:").parentElement?.textContent ?? "";
  expect(headerRow()).toContain("None recorded on the order");

  // The screen's own partial-decision control: pick the line, name the amount, confirm.
  fireEvent.click(screen.getByLabelText("Handmade bowl"));
  fireEvent.change(screen.getByLabelText("The amount that goes back for those lines"), {
    target: { value: "50.00" },
  });
  // The button's text is split across spans, so it is matched on its whole text: two controls read
  // "Refund ... to the buyer" (the picked lines at 50.00, the whole remainder at 300.00) and only the
  // partial one is the decision this case is about.
  const byText = (text: string) =>
    screen.getAllByRole("button").find((b) => (b.textContent ?? "").replace(/\s+/g, " ").trim() === text);
  fireEvent.click(byText("Refund 50.00 EGP to the buyer") as HTMLElement);
  await waitFor(() => expect(byText("Yes, refund 50.00 EGP")).toBeTruthy());
  fireEvent.click(byText("Yes, refund 50.00 EGP") as HTMLElement);

  await waitFor(() => expect(postMock).toHaveBeenCalled());
  // The header's figure comes from the re-read the decision path waits on, not from the page load.
  // Exact about which arm: with the committed figure missing the row still carries the settled
  // figure, but prints it as "(settled)" - a true statement about a different shape, and not this one.
  await waitFor(() => expect(headerRow()).toContain("50.00 EGP"));
  expect(headerRow()).not.toContain("None recorded on the order");
  expect(headerRow()).not.toContain("(settled)");
});
