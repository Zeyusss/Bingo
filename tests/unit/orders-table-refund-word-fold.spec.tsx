/**
 * @jest-environment jsdom
 */
// The list cell prints the order's headline, and nothing of its own.
//
// This file used to pin the opposite: the list derived its word from the fold through
// refundWordsFor, and the page printed the fold's sentence, so one order could read two ways.
// The list now prints the headline the server sends - the same reader the order's own page
// uses - so the pin moved to what the cell reads. The row below carries a headline that says
// one thing and a status column that says another, and the cell must print the headline: a
// cell that went back to deriving from `status` prints the column's word, and a row with no
// headline at all prints the shared "cannot show this order's status" answer rather than
// inventing one from the column.
jest.mock("@tanstack/react-query", () => ({ useQuery: jest.fn() }));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }) }));
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn() },
}));

import { render, screen, cleanup } from "@testing-library/react";
import { useQuery } from "@tanstack/react-query";
import OrdersTable from "../../apps/user-ui/src/shared/components/tables/orders-table";
import { refundLabelFor } from "@packages/utils/refund-copy";
import { ORDER_HEADLINE_UNAVAILABLE } from "@packages/utils/order-headline";

const useQueryMock = useQuery as unknown as jest.Mock;

const row = (over: Record<string, any> = {}) => ({
  id: "o-unverified-fold",
  status: "Paid",
  paymentMethod: "Credit Card",
  total: 500,
  createdAt: "2026-12-01T10:00:00Z",
  // The column says the refund is still pending. The log says the provider could not be
  // read. The buyer must read the log.
  refundStatus: "pending",
  // What the server sends: the headline, folded from the log, and the same answer the
  // order's own page prints for this row.
  orderHeadline: {
    label: "Checking your refund",
    sentence: "We are checking with the payment provider.",
    buyerUpdate: false,
  },
  state: {
    status: "Paid",
    deliveryStatus: "Ordered",
    moneyState: "refund_unverified",
    headline: "placed",
    paymentTerms: "prepaid",
    problemOpen: false,
    problemResolved: false,
    caseOpen: false,
    refundedMinor: 0,
    unknownKinds: [],
  },
  ...over,
});

afterEach(cleanup);

it("prints the payload's headline on a row whose column says otherwise", () => {
  useQueryMock.mockReturnValue({ data: [row()], isLoading: false });

  render(<OrdersTable enabled />);

  // The headline's label and sentence, not the status column's word: a cell that derives its
  // own word from `status` prints "Paid" here, which is the contradiction this closes.
  expect(screen.getAllByText("Checking your refund").length).toBeGreaterThan(0);
  expect(screen.getAllByText("We are checking with the payment provider.").length).toBeGreaterThan(0);
  expect(screen.queryByText("Paid")).toBeNull();
  expect(screen.queryByText(refundLabelFor("pending"))).toBeNull();
});

it("answers a row with no headline the way the page does, instead of inventing one", () => {
  // A row the server could not classify carries no headline. The list must not fall back to
  // the status column: that is the second answer this change removes.
  const { orderHeadline, ...withoutHeadline } = row();
  useQueryMock.mockReturnValue({ data: [withoutHeadline], isLoading: false });

  render(<OrdersTable enabled />);

  expect(screen.getAllByText(ORDER_HEADLINE_UNAVAILABLE.label).length).toBeGreaterThan(0);
  expect(screen.queryByText("Paid")).toBeNull();
});
