/**
 * @jest-environment jsdom
 */
// An empty picker had one sentence for two different sellers. A seller who archived the only
// destination they had, and a seller who never saved one, both arrived with an empty list and both
// read "Add a payout destination first" - so the first was told to add something they had already
// added and then removed, with nothing on the screen saying the archive had happened.
//
// The server now says whether the shop has an archived destination, as a boolean and nothing else:
// the archived rows themselves never leave it. This walks the two empty states and the line that
// tells a seller with requests already made where those requests stand.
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

const serve = (options: { destinations?: unknown[]; hasArchived?: boolean; withdrawals?: unknown[] }) => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          wallet: { currency: "EGP", availableMinor: 300_000, pendingRequestMinor: 0, withdrawalsOpen: true },
        },
      });
    }
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({
        data: {
          destinations: options.destinations ?? [],
          hasArchivedDestinations: options.hasArchived === true,
        },
      });
    }
    return Promise.resolve({ data: { withdrawals: options.withdrawals ?? [] } });
  });
};

const renderPage = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WithdrawalsPage />
    </QueryClientProvider>,
  );
  // Both reads land after the first paint, so wait for the wallet and then for the picker: an
  // assertion taken before the destinations query resolves reads the default option and passes for
  // the wrong reason.
  await screen.findByText(/Available balance/);
  await waitFor(() => expect(screen.getByRole("combobox")).toBeTruthy());
  // The two-argument form, widened the same way the sibling case pins it: the page's destinations
  // read now carries `requestOptions: { quiet: true }`, and this matcher is exact-arity - so the
  // cut that added the flag redded all four cases here without touching this file. The selection
  // found it, which is the argument for running it before a head is reported.
  await waitFor(() =>
    expect(http.get).toHaveBeenCalledWith(expect.stringContaining("/payout-destinations"), {
      requestOptions: { quiet: true },
    })
  );
};

afterEach(() => {
  cleanup();
  http.get.mockReset();
});

describe("the empty picker", () => {
  it("says the saved destination is archived, not that none was saved", async () => {
    serve({ destinations: [], hasArchived: true, withdrawals: [{ id: "w1", status: "pending", amountMinor: 5_000 }] });

    await renderPage();

    expect(await screen.findByText("Your destination is archived")).toBeTruthy();
    expect(screen.queryByText("Add a payout destination first")).toBeNull();
  });

  it("tells a seller with a request already made where that request stands", async () => {
    serve({ destinations: [], hasArchived: true, withdrawals: [{ id: "w1", status: "pending", amountMinor: 5_000 }] });

    await renderPage();

    expect(
      await screen.findByText(
        "Requests you already made keep the destination they were made to, and each one below shows where it stands.",
      ),
    ).toBeTruthy();
  });

  it("leaves the line off when there is no request to point at", async () => {
    // The line's second clause points at the list below, so with an empty list it would point at
    // nothing. The archived option still says what happened.
    serve({ destinations: [], hasArchived: true, withdrawals: [] });

    await renderPage();

    expect(await screen.findByText("Your destination is archived")).toBeTruthy();
    expect(screen.queryByText(/Requests you already made keep the destination/)).toBeNull();
  });

  it("still says to add one when nothing was ever saved and nothing was archived", async () => {
    serve({ destinations: [], hasArchived: false, withdrawals: [{ id: "w1", status: "pending", amountMinor: 5_000 }] });

    await renderPage();

    expect(await screen.findByText("Add a payout destination first")).toBeTruthy();
    expect(screen.queryByText(/your saved destination is archived/)).toBeNull();
    expect(screen.queryByText(/Requests you already made keep the destination/)).toBeNull();
  });
});
