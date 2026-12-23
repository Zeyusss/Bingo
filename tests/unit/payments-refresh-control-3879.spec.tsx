/**
 * @jest-environment jsdom
 */
// Row 3879: the Refresh control #2673's message promises and the payments page did not have.
//
// The landed message tells an admin the recovery is "the Refresh control on the page, in their
// hands, at the moment they choose it", and that sentence is the cost argument of that cut - the
// thing that made a failed read survivable. The page had no such control, so the only path back
// was the console's ten-minute refetch, which is the wait the sentence says it replaced.
//
// The case is not "the button renders". It drives the failed state and presses the control, and
// asserts the read is attempted again - a control that draws itself and does nothing is the shape
// this row exists to remove.
import { render, waitFor, cleanup, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn(), refresh: jest.fn() }),
  usePathname: () => "/dashboard/payments",
}));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }));
jest.mock("apps/admin-ui/src/utils/adminStepUp", () => ({
  __esModule: true,
  useAdminStepUp: () => ({ ensure: jest.fn() }),
  withStepUp: (_ensure: unknown, run: () => Promise<unknown>) => run(),
}));

const getMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...a: any[]) => getMock(...a),
    post: jest.fn(),
    patch: jest.fn(),
    put: jest.fn(),
    delete: jest.fn(),
  },
  setLoggingOut: jest.fn(),
}));

import PaymentsPage from "../../apps/admin-ui/src/app/dashboard/payments/page";

const ORDERS = "/order/api/get-admin-orders";

const ordersCalls = () => getMock.mock.calls.filter((c) => String(c[0]).includes(ORDERS)).length;

const mount = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity, refetchInterval: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <PaymentsPage />
    </QueryClientProvider>,
  );
  return client;
};

const refreshButton = () =>
  Array.from(document.querySelectorAll("button")).find((b) => /^refresh$/i.test((b.textContent ?? "").trim())) as
    | HTMLButtonElement
    | undefined;

beforeEach(() => {
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes(ORDERS)) throw Object.assign(new Error("boom"), { response: { status: 500 } });
    return { data: {} };
  });
});

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

it("puts the control on the page while the read is failed, and the read is retried when it is pressed", async () => {
  mount();
  await waitFor(() => expect(document.body.textContent ?? "").toMatch(/payments could not be read/i));

  const button = refreshButton();
  expect(button).toBeTruthy();

  const before = ordersCalls();
  expect(before).toBeGreaterThan(0);

  fireEvent.click(button!);

  await waitFor(() => expect(ordersCalls()).toBeGreaterThan(before));
});

it("refreshes this page's read and not the Orders page's", async () => {
  // The key is written out rather than the `["admin-orders"]` root, because the Orders page reads
  // the same root. A control that invalidated the root would throw that page's cache away from
  // here, which is a different action from retrying this read.
  const client = mount();
  await waitFor(() => expect(refreshButton()).toBeTruthy());

  const otherKey = ["admin-orders", 7, 20, "all", "someone-else"];
  client.setQueryData(otherKey, { orders: [{ id: "kept" }], currentPage: 7, totalPages: 9 });
  expect(client.getQueryState(otherKey)?.isInvalidated).toBe(false);

  fireEvent.click(refreshButton()!);
  await waitFor(() => expect(ordersCalls()).toBeGreaterThan(0));

  // The discriminating half: invalidating the `["admin-orders"]` root would mark this key stale
  // too, and an inactive entry keeps its data either way - so the data alone cannot tell the two
  // implementations apart, and the invalidation flag can.
  expect(client.getQueryState(otherKey)?.isInvalidated).toBe(false);
  expect(client.getQueryData(otherKey)).toEqual({ orders: [{ id: "kept" }], currentPage: 7, totalPages: 9 });
});
