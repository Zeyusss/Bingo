/** @jest-environment jsdom */
import { cleanup, render, screen, within } from "@testing-library/react";
import { deriveOrderState } from "@packages/utils/order-state";
import { orderHeadlineForScreen } from "@packages/utils/order-headline";
import { refundedAmountUnrecordedSentence, refundedSettledSentence, refundLineFor, splitRefundSentence } from "@packages/utils/refund-copy";

const mockId = "64b7f0f0f0f0f0f0f0f0f0f0";
const mockGet = jest.fn();
let mockSellerRows: unknown[] = [];

jest.mock("next/navigation", () => ({
  useParams: () => ({ orderId: mockId }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => ({ get: () => null }),
}));
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
}));
jest.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: { orders: mockSellerRows }, isLoading: false }),
}));
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: unknown[]) => mockGet(...args) },
}));
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({ __esModule: true, default: {} }));

import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";
import OrdersTable from "../../apps/seller-ui/src/app/(routes)/dashboard/orders/page";

const placedAt = new Date("2026-12-01T10:00:00Z");
const state = deriveOrderState(["order_placed", "payment_settled", "shipped"].map((kind, i) => ({
  seq: i + 1, kind, actorType: "system", at: placedAt, data: null,
})));

afterEach(cleanup);

it.each([
  { label: "Shipped", sentence: "It has left the shop.", refundStatus: null, buyerUpdate: false },
  // A column-only refund: the label is the record's word, and the sentence says only what the
  // record can size - it holds no figure, so it cannot claim a completion.
  { label: "Refund issued", sentence: refundedAmountUnrecordedSentence(), refundStatus: "refunded", buyerUpdate: true },
  { label: "Refund pending", sentence: refundLineFor("pending"), refundStatus: "pending", buyerUpdate: true },
])("shows '$label' in both headlines, not the raw payment or delivery state", async ({ label, sentence, refundStatus, buyerUpdate }) => {
  // The stale raw step disagrees even in the ordinary case. When a column-only refund
  // exists, neither the raw step nor the unchanged event-fold headline is the answer.
  const order = {
    id: mockId, status: "Paid", deliveryStatus: "Packed", paymentMethod: "Credit Card",
    total: 250, items: [], createdAt: placedAt.toISOString(), refundStatus,
    orderHeadline: { label, sentence, buyerUpdate },
  };
  mockSellerRows = [order];
  mockGet.mockImplementation(async (url: string) => url.includes("/help-request/")
    ? { data: { helpRequest: null, openCase: null, canOpenCase: false } }
    : { data: { order: { ...order, state } } });

  render(<OrderPage />);
  const buyer = await screen.findByTestId("status-block");
  expect(within(buyer).getByText(label)).toBeTruthy();
  const buyerSentence = within(buyer).getByTestId("order-headline-sentence");
  expect(buyerSentence.textContent).toBe(sentence);
  expect(screen.getAllByText(sentence)).toHaveLength(1);

  render(<OrdersTable />);
  const table = screen.getByRole("table");
  expect(within(table).getByRole("columnheader", { name: "Order status" }).classList.contains("text-left")).toBe(true);
  const seller = within(table).getByTestId("order-headline");
  expect(within(seller).getByText(label)).toBeTruthy();
  const caption = within(table).queryByText("Buyer update:");
  // The sentence is on the row's own band now, not in the status cell: the cell carries the label
  // only, at every width, because no column in this table is wide enough for the sentence.
  const sellerSentence = within(table).getByTestId("order-headline-sentence");
  expect(seller.classList.contains("text-left")).toBe(true);
  if (buyerUpdate) expect(caption?.parentElement).toBe(sellerSentence.parentElement);
  else expect(caption).toBeNull();
  expect(sellerSentence.parentElement?.textContent).toBe(buyerUpdate ? `Buyer update: ${sentence}` : sentence);
  expect(sellerSentence.textContent).toBe(sentence);
  expect(sellerSentence.textContent).toBe(buyerSentence.textContent);
});


it.each([
  { cancelledBy: "buyer", cancelledCause: null, sentence: "You cancelled this order.", buyerUpdate: true },
  { cancelledBy: "provider", cancelledCause: "shop_blocked", sentence: "The shop is no longer available, so this order was cancelled.", buyerUpdate: false },
  { cancelledBy: "provider", cancelledCause: "session_replaced", sentence: "A newer checkout replaced this order, so it was cancelled.", buyerUpdate: true },
] as const)("keeps cancellation and cause above refund: $sentence", async ({ cancelledBy, cancelledCause, sentence, buyerUpdate }) => {
  const cancelled = deriveOrderState(["order_placed", "payment_settled", "order_closed"].map((kind, i) => ({ seq: i + 1, kind })));
  const facts = { refundStatus: "refunded", refundSettledMinor: 25000, total: 250, paymentMethod: "Credit Card" };
  const cancellation = { cancelledBy, cancelledCause, cancelledRefunded: true };
  const order = {
    ...facts, ...cancellation, id: mockId, status: "Cancelled", deliveryStatus: "Cancelled",
    items: [], createdAt: placedAt.toISOString(), state: cancelled,
    orderHeadline: orderHeadlineForScreen(cancelled, facts, cancellation),
  };
  mockSellerRows = [order];
  mockGet.mockImplementation(async (url: string) => url.includes("/help-request/") ? { data: {} } : { data: { order } });
  render(<OrderPage />);
  const buyer = await screen.findByTestId("status-block");
  expect(within(buyer).getByText("Cancelled")).toBeTruthy();
  expect(within(buyer).getByTestId("order-headline-sentence").textContent).toBe(sentence);
  render(<OrdersTable />);
  const table = screen.getByRole("table");
  const seller = within(table).getByTestId("order-headline");
  const sellerSentence = within(table).getByTestId("order-headline-sentence");
  // The status cell carries the label and nothing else; the sentence is on the row's band, where the
  // refund sentence shows in its two parts and the cancellation line above it shows whole, as the
  // buyer's card does. Each comparison is against the buyer's own render or against the module's
  // output - never against another derivation of the same call, which could not fail.
  expect(within(seller).queryByTestId("order-headline-sentence")).toBeNull();
  expect(sellerSentence.textContent).toBe(sentence);
  expect(sellerSentence.textContent).toBe(within(buyer).getByTestId("order-headline-sentence").textContent);
  expect(sellerSentence.parentElement?.textContent).toBe(buyerUpdate ? `Buyer update: ${sentence}` : sentence);
  const refund = refundedSettledSentence();
  const parts = splitRefundSentence(refund);
  expect(parts).not.toBeNull();
  const detail = within(table).getByTestId("order-headline-refund-detail");
  expect(detail.textContent).toBe(parts!.body);
  expect(`${detail.textContent}${parts!.clause}`).toBe(refund);
});

it.each([
  ["payment_settled", true], ["packed", false], ["shipped", false],
  ["out_for_delivery", true], ["delivered", false],
] as const)("gets the address perspective from the existing %s copy", (step, buyerUpdate) => {
  const state = deriveOrderState(["order_placed", "payment_settled", step].map((kind, i) => ({ seq: i + 1, kind })));
  expect(orderHeadlineForScreen(state, { paymentMethod: "Credit Card" }).buyerUpdate).toBe(buyerUpdate);
});
