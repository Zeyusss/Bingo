/**
 * @jest-environment jsdom
 */
// The list cell's refund word, driven through the reader that maps a money state to it.
//
// MONEY_STATE_TO_REFUND_STATE is a table over MoneyFactState, and a table case pins the
// table. It does not pin that anything reads it. Dropping `refund_unverified` from the table
// reddens one case in refund-status.spec.ts and leaves every page spec green, because those
// rows also carry refundStatus "unverified" and the reader's fall-through answers the same
// word from the column.
//
// The buyer's order page cannot hold this pin. On a row that carries a fold its money
// sentences come from the status view (moneyLineOf), the refund block is gated on
// !stateCarriesMoneyFact, and refundWordInsteadOfPaid - the one place the table reaches that
// page's markup - renders only in the branch where order.state is absent, which is a row
// with no money state to map. So the pin belongs where the table's answer is printed: the
// orders list, which reads refundWordsFor on every row.
//
// The row below carries the fold and a column that says something else, so the word on the
// cell can only be the fold's.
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

it("prints the folded refund's word on a row whose column says otherwise", () => {
  useQueryMock.mockReturnValue({ data: [row()], isLoading: false });

  render(<OrdersTable enabled />);

  // The label the table answers for refund_unverified, and not the pending one the column
  // carries: dropping the money state from the table leaves the reader with the column, and
  // this assertion is the one that sees it.
  expect(screen.getAllByText(refundLabelFor("unverified")).length).toBeGreaterThan(0);
  expect(screen.queryByText(refundLabelFor("pending"))).toBeNull();
  expect(screen.queryByText("Paid")).toBeNull();
});
