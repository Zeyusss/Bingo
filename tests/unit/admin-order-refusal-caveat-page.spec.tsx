/**
 * @jest-environment jsdom
 */
// The admin order page prints the second line the server sends, and nothing when it sends nothing.
//
// The server spec proves the sentence is chosen; this one proves the page draws it beside the refund
// word rather than somewhere an admin would not look, and that the settled row - refused once, paid
// since - carries none, because the word above it already says the refund was issued.
import { render, screen, cleanup } from "@testing-library/react";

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

import OrderPage from "../../apps/admin-ui/src/app/order/[id]/page";
import { PROVIDER_REFUSED_REFUND_OPERATOR_LINE } from "../../packages/utils/operator-refund-copy";

const order = (extra: any = {}) => ({
  id: "o1",
  status: "Paid",
  state: { status: "Paid" },
  items: [],
  total: 1000,
  refundStatus: "manual",
  ...extra,
});

const renderPage = async (payload: any) => {
  getMock.mockResolvedValue({ data: { success: true, order: payload } });
  render(<OrderPage />);
  await screen.findByText("Refund:");
};

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

it("draws the refusal under the refund word on a refused row", async () => {
  // The payload the route sends for a refused row: `refundStatus` carries the derived state, not
  // the column, so the word and the line below it describe the same fact. The page's reader has to
  // accept that state - it is not in the column's own vocabulary - and this is the case that says
  // so, because a reader keyed to the column's list printed the raw token instead.
  await renderPage(
    order({ refundStatus: "manual_refused", paymentCaveat: PROVIDER_REFUSED_REFUND_OPERATOR_LINE }),
  );

  expect(await screen.findByText("Refund refused")).toBeTruthy();

  const line = await screen.findByText(PROVIDER_REFUSED_REFUND_OPERATOR_LINE);
  expect(line).toBeTruthy();
  // Beside the word it explains, not elsewhere on the page: the admin reads the two together.
  const refundRow = screen.getByText("Refund:").closest("div");
  expect(refundRow?.parentElement?.textContent).toContain(PROVIDER_REFUSED_REFUND_OPERATOR_LINE);
});

it("draws nothing on a hand refund the provider never refused", async () => {
  // The other payload: a row where a person chose the hand payout and no provider refusal was
  // recorded. The word is the column's own - "Refund by hand" - and the line must not appear: it
  // would invent an answer the provider never gave. The two rows are the distinction this whole
  // line exists to draw, and they differ in the word as well as in the line now.
  await renderPage(order({ refundStatus: "manual", paymentCaveat: null }));

  expect(await screen.findByText("Refund by hand")).toBeTruthy();
  expect(screen.queryByText(PROVIDER_REFUSED_REFUND_OPERATOR_LINE)).toBeNull();
  expect(screen.queryByText("Refund refused")).toBeNull();
});

it("draws nothing once the refused row has been settled", async () => {
  // The stamp outlives the refusal, so this row is the one a page reading the stamp itself would
  // get wrong: the server sent no line, and the word above says the refund was issued.
  await renderPage(
    order({ refundStatus: "refunded", refundedMinor: 100000, refundSettledMinor: 100000, paymentCaveat: null }),
  );

  expect(screen.queryByText(PROVIDER_REFUSED_REFUND_OPERATOR_LINE)).toBeNull();
  expect(screen.getByText("Refund issued")).toBeTruthy();
});
