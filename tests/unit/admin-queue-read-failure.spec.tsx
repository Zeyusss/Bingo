/**
 * @jest-environment jsdom
 */
// A failed read on these three admin lists used to render as an empty list. On the
// withdrawals queue that is the worst of them: `queue.data?.rows ?? []` made the rows an
// empty array, the three header cards computed zero from it, and the table printed
// "Nothing is waiting. Requests appear here the moment a seller asks." while a seller's
// request was sitting in it. The read has its own limiter (30 a minute per admin, 429), so
// a rejection is reachable with nothing else going wrong, and the interceptor's toasts fade
// while the sentence stays.
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);
jest.mock("react-hot-toast", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/dashboard/withdrawals",
}));

import { render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import AdminWithdrawalsPage from "../../apps/admin-ui/src/app/dashboard/withdrawals/page";
import AdminPaymentsPage from "../../apps/admin-ui/src/app/dashboard/payments/page";
import AdminOrdersPage from "../../apps/admin-ui/src/app/dashboard/orders/page";

const http = axiosInstance as any;

const mountFailed = async (page: React.ReactElement) => {
  http.get.mockRejectedValue(Object.assign(new Error("Request failed with status code 429"), {
    response: { status: 429, data: { message: "Too many withdrawal queue reads." } },
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(<QueryClientProvider client={client}>{page}</QueryClientProvider>);
  await waitFor(() => expect(utils.container.querySelector('[role="alert"]')).toBeTruthy());
  return utils;
};

describe("a failed read on an admin list", () => {
  it("says the queue could not be loaded instead of that nothing is waiting", async () => {
    const { container } = await mountFailed(<AdminWithdrawalsPage />);
    const alert = container.querySelector('[role="alert"]') as HTMLElement;
    expect(alert.textContent).toContain("Could not load the queue.");
    expect(alert.textContent).toContain("Try again");
    // The sentence this patch exists to remove from the failure path.
    expect(container.textContent).not.toContain("Nothing is waiting");
    // And the three cards must not state zero as if they had counted anything.
    const cards = container.textContent ?? "";
    expect(cards).toContain("—");
    expect(cards).not.toMatch(/Waiting0/);
  });

  it("says payments could not be loaded instead of that none were found", async () => {
    const { container } = await mountFailed(<AdminPaymentsPage />);
    const alert = container.querySelector('[role="alert"]') as HTMLElement;
    expect(alert.textContent).toContain("Could not load payments.");
    expect(container.textContent).not.toContain("No payments found");
  });

  it("says orders could not be loaded instead of that none were found", async () => {
    const { container } = await mountFailed(<AdminOrdersPage />);
    const alert = container.querySelector('[role="alert"]') as HTMLElement;
    expect(alert.textContent).toContain("Could not load orders.");
    expect(container.textContent).not.toContain("No orders found");
  });
});
