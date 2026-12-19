/**
 * @jest-environment jsdom
 */
// A paused read is not loading, so an empty arm guarded by a loading flag states a fact the read
// has not earned: both order lists printed "No orders found" about a list nobody had read.
//
// `isLoading` is `isPending && isFetching`, which is false for a read that has been paused with
// nothing behind it; `!isError` is true for the same read. So the two arms this file drives are the
// two the row named - seller orders at :312 and admin orders at :336 - and each now asks
// readStateOf rather than a boolean. jsdom never pauses a fetch on its own, so the state is forced
// through react-query's own online manager, the same way the withdrawals cases do it.
//
// The third case is the counterweight: a settled read that answered with nothing still prints the
// empty sentence, because the fix is not "never say the list is empty" - it is "say it only when
// the read has answered".
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/orders",
}));
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
  toast: { success: jest.fn(), error: jest.fn() },
}));
jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true },
);

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import sellerHttp from "apps/seller-ui/src/utils/axiosInstance";
import adminHttp from "apps/admin-ui/src/utils/axiosInstance";
import SellerOrdersPage from "../../apps/seller-ui/src/app/(routes)/dashboard/orders/page";
import AdminOrdersPage from "../../apps/admin-ui/src/app/dashboard/orders/page";

const seller = sellerHttp as any;
const admin = adminHttp as any;

const renderWith = (node: React.ReactElement) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
};

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});

it("does not say the seller has no orders while the read is paused", async () => {
  onlineManager.setOnline(false);
  seller.get.mockImplementation(() => new Promise(() => {}));

  renderWith(<SellerOrdersPage />);

  await waitFor(() => expect(screen.getByText(/Your orders have not been read yet/)).toBeTruthy());
  // The sentence the row is about: a paused read has no rows, and the empty arm used to print this
  // about a list nobody had read.
  expect(screen.queryByText(/No orders found/)).toBeNull();
});

it("does not say the admin has no orders while the read is paused", async () => {
  onlineManager.setOnline(false);
  admin.get.mockImplementation(() => new Promise(() => {}));

  renderWith(<AdminOrdersPage />);

  await waitFor(() => expect(screen.getByText(/These orders have not been read yet/)).toBeTruthy());
  expect(screen.queryByText(/No orders found/)).toBeNull();
});

it("still says the list is empty when the read answered with nothing", async () => {
  seller.get.mockImplementation(() =>
    Promise.resolve({
      data: {
        success: true,
        orders: [],
        pagination: { page: 1, limit: 10, total: 0, totalPages: 1, hasNext: false, hasPrev: false },
      },
    }),
  );

  renderWith(<SellerOrdersPage />);

  await waitFor(() => expect(screen.getByText(/No orders found/)).toBeTruthy());
  expect(screen.queryByText(/Your orders have not been read yet/)).toBeNull();
});
