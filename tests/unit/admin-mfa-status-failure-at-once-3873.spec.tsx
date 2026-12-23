/**
 * @jest-environment jsdom
 */
// Row 3873: the security page reads the account's second factor, and while that read is in flight it
// says "Reading the account…". The failure arm is a sibling on `isError`, so it cannot render until
// the read settles - which is correct as far as it goes, and wrong for as long as the request manager
// spends repeating the read: `isLoading` stays true across those repeats, and the page goes on saying
// it is reading the account after the account has already failed to answer. Measured window is ~30s
// without the console's circuit breaker and 5-8s with it, and the breaker shortens the window rather
// than closing it.
//
// This is the third of the four reads #2668 quieted. The first two were the settings cards (#2673,
// then #2675 for the layer that cut missed); the fourth, the session read in `hooks/useAdmin.tsx`
// that `layout.tsx` consumes, is not defective - the layout has nothing else to show while the
// session is unknown, so a spinner there is the truth rather than a stand-in for it. The class ends
// at three.
//
// Why `retries: 0` and not a first-failure arm on `isFetching && !data`: the arm would render a
// failure on the first repeat and then render the account again if a later repeat succeeded, so a
// page whose server is flapping would print a failure and then silently take it back. Asking for no
// repeats says the honest thing once. It also only became expressible an hour before this cut:
// `options.retries || MAX_RETRIES` turned a zero into three (row 3878, #2675), so the same one line
// would have been a no-op before that landed.
//
// What this file can and cannot pin, stated because #2673 failed exactly here. A unit case cannot
// send a request through the manager's queue: the manager reaches axios through
// `await import('./axiosInstance')`, and jest refuses a dynamic import without
// --experimental-vm-modules. So the first case renders the page inside the console's OWN query policy
// (a `retry: false` client would pass with the fix removed) and pins that one failed response puts
// the sentence on screen at once, with the endpoint asked once. The second case pins the option the
// page hands the manager, beside the quiet flag, because that is the line the running stack obeys.
import { render, screen, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mayRetryQuery } from "@packages/utils/http/retry-policy";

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

import SecurityPage from "../../apps/admin-ui/src/app/dashboard/security/page";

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

const renderPage = () =>
  render(
    <QueryClientProvider client={consoleClient()}>
      <SecurityPage />
    </QueryClientProvider>,
  );

const attempts = (url: string) =>
  getMock.mock.calls.filter((call) => String(call[0]).includes(url)).length;

beforeEach(() => {
  getMock.mockReset();
  // One failed response, then the endpoint answers: the only shape that separates "no retry" from
  // "the endpoint was always broken". With a retry in place the page is still reading when this case
  // looks, and recovers at the second attempt two seconds later.
  getMock.mockRejectedValueOnce(new Error("the server did not answer"));
  getMock.mockResolvedValue({ data: { enrolled: true, enrolledAt: null, recoveryCodesLeft: 10, stepUpUntil: null } });
});

afterEach(cleanup);

it("prints the account read's failure at once, instead of reading the account over the retry budget", async () => {
  renderPage();

  await waitFor(
    () => expect(screen.getByText(/Could not read the account's security state\./)).toBeTruthy(),
    { timeout: 900 },
  );
  expect(screen.queryByText(/Reading the account/)).toBeNull();
  // Asked once. A second attempt is what the budget would have spent before the sentence was
  // reachable, and this assertion is what fails if the retry comes back.
  expect(attempts("/api/admin-mfa/status")).toBe(1);
});

it("asks the request manager for no repeats on that read, beside the quiet flag", async () => {
  renderPage();

  await waitFor(() => expect(attempts("/api/admin-mfa/status")).toBeGreaterThan(0));
  const call = getMock.mock.calls.find((c) => String(c[0]).includes("/api/admin-mfa/status"))!;
  expect(call[1]?.requestOptions).toEqual({ quiet: true, retries: 0 });
});
