/**
 * @jest-environment jsdom
 */
// The add-destination button labelled itself from the list it was waiting on.
//
// At master 026a5d42 the button's label was chosen by savedDestinations.length === 0 with no
// query-status gate (page.tsx:2021), while the picker directly beside it was gated on the read's
// status (page.tsx:1796). With the destinations read in flight the list is empty for a reason that
// is not "you have none", so one screen printed both: "Checking your payout destinations…" in the
// picker and "Add a payout destination" on the button - the wording for an account that has never
// been paid, shown to an account with three destinations.
//
// The label drops the count instead of gaining a waiting arm, so the property is that the button
// says the same thing whether the read is still running or has landed with three destinations.
// Master fails exactly that: its label differs between the two renders. The second case pins the
// other direction - an account with none keeps the instruction that tells it what to do - because
// a fix that simply printed the counting wording everywhere would satisfy the first case alone.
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

const destination = (over: Record<string, any> = {}) => ({
  id: "dest-1",
  type: "instant_bank",
  masked: "•••• 4321",
  holderName: "Zeyad Ali",
  verifiedStatus: "verified",
  payableAfter: null,
  capability: { state: "live", payable: true, reason: null },
  remainingTodayMinor: null,
  remainingThisMonthMinor: null,
  ...over,
});

const walletAnswered = {
  success: true,
  statement: [],
  wallet: { currency: "EGP", availableMinor: 300_000, pendingRequestMinor: 0, withdrawalsOpen: true },
};

// A read that never answers, and one that answers with what it was given.
const servePendingDestinations = () => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) return Promise.resolve({ data: walletAnswered });
    if (url.includes("/payout-destinations")) return new Promise(() => {});
    return Promise.resolve({ data: { withdrawals: [] } });
  });
};

const serveDestinations = (destinations: any[]) => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) return Promise.resolve({ data: walletAnswered });
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({ data: { destinations, hasArchivedDestinations: false } });
    }
    return Promise.resolve({ data: { withdrawals: [] } });
  });
};

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WithdrawalsPage />
    </QueryClientProvider>,
  );
};

// Located by its verb rather than by its wording: this case is about what the label says, so a
// lookup that named the wording would fail as "no such button" instead of showing that the two
// strings differ, and would be blind to a fix that only changed the words.
const addLabel = () => {
  const buttons = screen
    .getAllByRole("button")
    .filter((node) => /^Add /.test((node.textContent ?? "").trim()));
  expect(buttons).toHaveLength(1);
  return (buttons[0].textContent ?? "").trim();
};

afterEach(() => {
  cleanup();
  http.get.mockReset();
});

it("labels the button the same while the destinations read is in flight as once it lands with three", async () => {
  servePendingDestinations();
  renderPage();

  // The read really is still running in this render, or the case compares two loaded screens.
  await screen.findByText(/Checking your payout destinations/);
  const whileInFlight = addLabel();

  cleanup();
  http.get.mockReset();
  serveDestinations([destination({ id: "d1" }), destination({ id: "d2", masked: "•••• 8765" }), destination({ id: "d3", masked: "•••• 9999" })]);
  renderPage();
  await waitFor(() => expect(screen.getByRole("option", { name: /9999/ })).toBeTruthy());
  const onceLanded = addLabel();

  // What the button says, stated rather than only compared: the wording that is true of any
  // account, because a button cannot count a list it is still waiting for.
  expect(whileInFlight).toBe("Add a payout destination");
  expect(onceLanded).toBe(whileInFlight);

  // And the counting word is gone, which is the string master printed to a seller with three.
  expect(screen.queryByText("Add another destination")).toBeNull();
});

it("still tells an account with no destinations what to do", async () => {
  serveDestinations([]);
  renderPage();

  await waitFor(() => expect(screen.getByText("Add a payout destination first")).toBeTruthy());
  expect(addLabel()).toBe("Add a payout destination");
});

// The label got longer, and the pair it sits in had two pixels of slack to absorb it. This case
// pins the track the pair is given, because that is the arithmetic and jsdom cannot measure it:
// an `auto` track is the pair's own content width, so no label or destination name can be longer
// than the column it sits in, and the amount keeps a floor of 240 rather than a half of the grid.
it("gives the pair a track sized by the pair, and the amount a floor rather than a half", async () => {
  serveDestinations([destination()]);
  renderPage();
  await waitFor(() => expect(screen.getByRole("option", { name: /4321/ })).toBeTruthy());

  const grid = screen.getByTestId("payout-destination-grid");
  expect(String(grid.className).split(/\s+/)).toContain("xl:grid-cols-[minmax(240px,1fr)_auto]");

  // The arrangement the track change must not alter: the pair is still one column at xl, beside
  // the amount, which is what #2060's layout was for.
  const add = screen.getByRole("button", { name: /^Add / });
  expect(String(add.parentElement!.className).split(/\s+/)).toContain("xl:col-span-1");
});
