/**
 * @jest-environment jsdom
 */
// An empty list under a control is not an empty shop (row 3783). The seller's orders table printed
// one pair of sentences for every state - "No orders found" over "Orders will appear here when
// customers place them" - so a seller whose order was one search or one filter away was told they
// had no orders.
//
// The shop pair is now held to "nothing is active at all", and the arm above it names what is:
// the search alone, the filters alone, or both. The cases below drive each state, the button each
// one offers, and the line that decides between them - a term of spaces is no search, which is the
// endpoint's own trim (order-service/src/controllers/order/orders.ts:4229).
//
// The last two cases are the ones that keep this true as filters are added. The sentences are
// decided from the filter values the page also renders, not from a list kept beside them, so a
// filter the page does not have - `stockStatus` here - is named and cleared without an edit to
// anything. A second list would be a second thing to forget, and the false sentence would come back
// with the next filter.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
const mockPush = jest.fn();
let mockParams = new URLSearchParams("");
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => mockParams,
  usePathname: () => "/dashboard/orders",
}));
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
  toast: { success: jest.fn(), error: jest.fn() },
}));

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import sellerHttp from "apps/seller-ui/src/utils/axiosInstance";
import SellerOrdersPage from "../../apps/seller-ui/src/app/(routes)/dashboard/orders/page";
import { ordersEmptyArmOf } from "../../apps/seller-ui/src/shared/utils/orders-empty-arm";

const seller = sellerHttp as any;

const renderWith = (node: React.ReactElement) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
};

const answerWithNothing = () =>
  seller.get.mockImplementation(() =>
    Promise.resolve({
      data: {
        success: true,
        orders: [],
        pagination: { page: 1, limit: 10, total: 0, totalPages: 1, hasNext: false, hasPrev: false },
      },
    }),
  );

const pushedParams = () => {
  const url = mockPush.mock.calls[mockPush.mock.calls.length - 1][0] as string;
  return new URLSearchParams(url.split("?")[1] ?? "");
};

afterEach(() => {
  cleanup();
  mockPush.mockReset();
  mockParams = new URLSearchParams("");
});

it("names the search that found nothing instead of saying the shop has no orders", async () => {
  mockParams = new URLSearchParams("search=mizan");
  answerWithNothing();

  renderWith(<SellerOrdersPage />);

  await waitFor(() => expect(screen.getByText(/No orders match "mizan"/)).toBeTruthy());
  expect(screen.queryByText(/Orders will appear here when customers place them/)).toBeNull();
  // The sentence names the term the query ran, not a term of its own: the read carried this one.
  expect(seller.get.mock.calls[0][0]).toContain("search=mizan");
});

it("still says the shop is empty when nothing is set", async () => {
  answerWithNothing();

  renderWith(<SellerOrdersPage />);

  await waitFor(() => expect(screen.getByText(/Orders will appear here when customers place them/)).toBeTruthy());
  expect(screen.queryByText(/No orders match/)).toBeNull();
});

it("reads a term of spaces as no search, the way the endpoint does", async () => {
  mockParams = new URLSearchParams("search=%20%20%20");
  answerWithNothing();

  renderWith(<SellerOrdersPage />);

  await waitFor(() => expect(screen.getByText(/Orders will appear here when customers place them/)).toBeTruthy());
  expect(screen.queryByText(/No orders match/)).toBeNull();
});

it("names the filter that emptied the list, and its button clears the filter", async () => {
  mockParams = new URLSearchParams("status=delivered");
  answerWithNothing();

  renderWith(<SellerOrdersPage />);

  await waitFor(() => expect(screen.getByText("No orders match the status filter")).toBeTruthy());
  expect(screen.queryByText(/Orders will appear here when customers place them/)).toBeNull();

  fireEvent.click(screen.getByText("Clear filters"));

  await waitFor(() => expect(mockPush).toHaveBeenCalled());
  const pushed = pushedParams();
  expect(pushed.has("status")).toBe(false);
  expect(pushed.has("search")).toBe(false);
});

it("names both when both are set, and clears both", async () => {
  mockParams = new URLSearchParams("search=mizan&status=delivered&deliveryStatus=delivered");
  answerWithNothing();

  renderWith(<SellerOrdersPage />);

  await waitFor(() =>
    expect(
      screen.getByText('No orders match "mizan" with the status and delivery status filters applied'),
    ).toBeTruthy(),
  );

  fireEvent.click(screen.getByText("Clear search and filters"));

  await waitFor(() => expect(mockPush).toHaveBeenCalled());
  const pushed = pushedParams();
  expect(pushed.has("search")).toBe(false);
  expect(pushed.has("status")).toBe(false);
  expect(pushed.has("deliveryStatus")).toBe(false);
  const searchBox = screen.getByPlaceholderText(/Search orders by ID or buyer name/) as HTMLInputElement;
  expect(searchBox.value).toBe("");
});

it("counts a filter this page does not have, without an edit here", () => {
  const arm = ordersEmptyArmOf("", { status: "all", deliveryStatus: "all", stockStatus: "out" });
  expect(arm).toEqual({
    kind: "filters",
    sentence: "No orders match the stock status filter",
    action: "Clear filters",
    clears: ["stockStatus"],
  });
});

it("clears only what is set, and says the shop is empty only when nothing is", () => {
  expect(ordersEmptyArmOf("mizan", { status: "all", deliveryStatus: "all" })).toEqual({
    kind: "search",
    sentence: 'No orders match "mizan"',
    action: "Clear search",
    clears: ["search"],
  });
  expect(ordersEmptyArmOf("   ", { status: "all", deliveryStatus: "all" })).toEqual({ kind: "shop" });
  expect(ordersEmptyArmOf("", { status: "delivered", deliveryStatus: "all" })).toEqual({
    kind: "filters",
    sentence: "No orders match the status filter",
    action: "Clear filters",
    clears: ["status"],
  });
});
