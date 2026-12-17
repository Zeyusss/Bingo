/**
 * @jest-environment jsdom
 */
// On a full order-service outage the withdrawals page rendered its normal shell and stated three
// facts about the seller's account that no read had established: "Add a payout destination first",
// "Nothing has moved yet", and "You can enter an amount once withdrawals open". Every state on the
// page was derived from `data` and never from the query's status, so "not read yet" and "read
// failed" both collapsed into "none" and "closed".
//
// The case is the unresolved state, which on a full outage is what a seller sits in for about eleven
// seconds before the page settles to its error card (measured: one retry per read, then a wait; the
// card at T+11s). It pins both directions: the false sentences must not print while the reads are in
// flight, and they must print once a read has succeeded and returned nothing.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/withdrawals",
}));

jest.mock("react-hot-toast", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

const renderPage = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WithdrawalsPage />
    </QueryClientProvider>,
  );
  await screen.findByText("Withdrawals");
};

const FALSE_FACTS = [
  /Add a payout destination first/,
  /Nothing has moved yet/,
  /You can enter an amount once withdrawals open/,
];

afterEach(() => {
  cleanup();
  http.get.mockReset();
});

describe("a read that has not answered", () => {
  it("states no fact about destinations, history or the withdrawals gate", async () => {
    // Nothing resolves: this is the outage's loading window, held open.
    http.get.mockImplementation(() => new Promise(() => {}));

    await renderPage();

    for (const fact of FALSE_FACTS) expect(screen.queryByText(fact)).toBeNull();
    expect(await screen.findByText("Loading your destinations…")).toBeTruthy();
    expect(screen.getByText("Loading your money movements…")).toBeTruthy();
    // In flight, the block says it is reading. The sentence that claims a read failed belongs to a
    // read that failed, which this state is not.
    expect(screen.getByText("Reading your balance…")).toBeTruthy();
    expect(screen.queryByText(/could not read your available balance/)).toBeNull();
    // The requests block has its own loading arm already; the point of asserting it here is that the
    // fourth read on the page is held to the same rule as the other three.
    expect(screen.getByText("Loading your requests…")).toBeTruthy();
    // And nothing invites the seller to add a destination while the picker says it is still reading
    // the ones they have.
    expect(screen.queryByRole("button", { name: /Add a payout destination|Add another destination/ })).toBeNull();
  });
});

describe("a read that answered with nothing", () => {
  it("still says so, because that is the only state where the page knows", async () => {
    http.get.mockImplementation((url: string) => {
      if (url.includes("/seller/wallet")) {
        return Promise.resolve({
          data: {
            success: true,
            statement: [],
            wallet: { currency: "EGP", availableMinor: 0, pendingRequestMinor: 0, pendingReleaseMinor: 0, withdrawalsOpen: true },
          },
        });
      }
      if (url.includes("/payout-destinations")) {
        return Promise.resolve({ data: { destinations: [], hasArchivedDestinations: false } });
      }
      return Promise.resolve({ data: { withdrawals: [] } });
    });

    await renderPage();

    await waitFor(() => expect(screen.getByText("Add a payout destination first")).toBeTruthy());
    expect(screen.getByText(/Nothing has moved yet/)).toBeTruthy();
  });
});
