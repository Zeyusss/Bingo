/**
 * @jest-environment jsdom
 */
// Row 3862: on the admin payments page a failed settings read was indistinguishable from a slow one,
// and two cards on the same screen disagreed about whether anything was wrong.
//
// Measured on the running stack: the commission card still read "Loading the commission rate..." at
// 8 seconds, and the sharpest frame is the one at five - that card printing "Could not read the
// commission rate: Circuit breaker is OPEN" while the withdrawal card beside it was still spinning,
// both with no toast. The window is five to eight seconds because the console's circuit breaker opens
// and short-circuits the remaining attempts; underneath it is the retry budget, not a flag: both cards
// key their first arm on `isLoading`, `isLoading` stays true across retries, and the default policy
// gives up only after `mayRetryQuery(failureCount, error, 3)` with a delay that doubles from a second.
//
// So the case renders each card inside the console's OWN default policy - a client with
// `retry: false` would pass with the fix removed, which is the whole trap here - answers one failed
// response, and asserts the failure sentence is on screen and the endpoint was asked once. Without
// the fix the card is still loading at that moment, and the second attempt is still two seconds away.
import React from "react";
import { render, screen, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mayRetryQuery } from "@packages/utils/http/retry-policy";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }));
jest.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/payments",
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
}));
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

import { CommissionRateCard } from "../../apps/admin-ui/src/app/shared/components/CommissionRateCard";
import { WithdrawalMinimumCard } from "../../apps/admin-ui/src/app/shared/components/WithdrawalMinimumCard";

/** The console's own defaults for a dashboard read, as `queryConfig.ts` writes them. */
const consoleClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: {
        retry: (failureCount: number, error: any) => mayRetryQuery(failureCount, error, 3),
        retryDelay: 2000,
        gcTime: Infinity,
        refetchInterval: false,
      },
    },
  });

const renderCard = (ui: React.ReactElement) =>
  render(<QueryClientProvider client={consoleClient()}>{ui}</QueryClientProvider>);

const attempts = (url: string) =>
  getMock.mock.calls.filter((call) => String(call[0]).includes(url)).length;

beforeEach(() => {
  getMock.mockReset();
  // One failed response, and then the endpoint answers - which is the only shape that separates "no
  // retry" from "the endpoint was always broken". With the retry in place the card is still loading
  // when this case looks, and it recovers at the second attempt two seconds later; with `retry: 0`
  // the failure sentence is on screen from the first answer and the endpoint is never asked again. A
  // plain Error is the shape a dropped connection takes, and one the console's policy retries.
  getMock.mockRejectedValueOnce(new Error("the server did not answer"));
  getMock.mockResolvedValue({ data: {} });
});

afterEach(cleanup);

it("prints the commission read's failure at once, instead of a spinner over the retry budget", async () => {
  renderCard(<CommissionRateCard />);

  await waitFor(() => expect(screen.getByText(/Could not read the commission rate/)).toBeTruthy(), {
    timeout: 900,
  });
  expect(screen.queryByText(/Loading the commission rate/)).toBeNull();
  // The read was asked once. A second attempt is what the budget would have spent before the
  // sentence was reachable, and the assertion is what fails if the retry comes back.
  expect(attempts("/admin/api/platform-fee-rate")).toBe(1);
});

it("prints the withdrawal minimum's failure at once, on the same policy", async () => {
  renderCard(<WithdrawalMinimumCard />);

  await waitFor(() => expect(screen.getByText(/Could not read the withdrawal minimum/)).toBeTruthy(), {
    timeout: 900,
  });
  expect(screen.queryByText(/Loading the withdrawal minimum/)).toBeNull();
  expect(attempts("/admin/api/withdrawal-minimum")).toBe(1);
});
