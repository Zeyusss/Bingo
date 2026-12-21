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
  await renderPage(order({ paymentCaveat: PROVIDER_REFUSED_REFUND_OPERATOR_LINE }));

  const line = await screen.findByText(PROVIDER_REFUSED_REFUND_OPERATOR_LINE);
  expect(line).toBeTruthy();
  // Beside the word it explains, not elsewhere on the page: the admin reads the two together.
  const refundRow = screen.getByText("Refund:").closest("div");
  expect(refundRow?.parentElement?.textContent).toContain(PROVIDER_REFUSED_REFUND_OPERATOR_LINE);
});

it("draws nothing on a hand refund the provider never refused", async () => {
  // The same word - "Refund by hand" - on a row where a person chose the hand payout and no
  // provider refusal was recorded. The line must not appear there: it would invent an answer the
  // provider never gave, and the two rows are the distinction this whole line exists to draw.
  await renderPage(order({ refundStatus: "manual", paymentCaveat: null }));

  expect(screen.queryByText(PROVIDER_REFUSED_REFUND_OPERATOR_LINE)).toBeNull();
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
