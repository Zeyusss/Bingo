/**
 * @jest-environment jsdom
 */
// Two states shared one sentence. The ceiling module's no-issuer arm fired both when nothing had
// been chosen and when a rail had been chosen that the wallet rules do not price - and
// `manual_bank_transfer` is one of those, live by default, "the fallback that keeps a seller
// payable on day one". So a seller who had chosen it read "Choose where the money should go" over a
// picker that already held their choice, and at a positive balance the field appended "The smallest
// payout on this channel is 0.00 EGP" - a floor the request route does not apply to that rail.
//
// The value tells the two apart: the page passes the selected destination's type, so a chosen rail
// arrives as a string and nothing arrives as null. These three cases hold that split and the arm it
// was not meant to touch.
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
import { withdrawalCeiling } from "@packages/utils/seller-withdrawal-ceiling";

const http = axiosInstance as any;

// The rail the wallet rules do not price, as the destinations list sends it: live, payable, and not
// one of the seven Paymob issuers.
const manualRail = {
  id: "d_manual",
  type: "manual_bank_transfer",
  masked: "•••• 4821",
  verifiedStatus: "verified",
  isDefault: true,
  payableAfter: null,
  capability: { state: "live", payable: true, reason: null },
};

// A rail the wallet rules do price, for the case that must not move.
const paymobRail = { ...manualRail, id: "d_card", type: "bank_card" };

const serve = (availableMinor: number, destination: unknown) => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          wallet: { currency: "EGP", availableMinor, pendingRequestMinor: 0, withdrawalsOpen: true },
        },
      });
    }
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({ data: { destinations: [destination], hasArchivedDestinations: false } });
    }
    return Promise.resolve({ data: { withdrawals: [] } });
  });
};

const renderPage = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WithdrawalsPage />
    </QueryClientProvider>,
  );
  await screen.findByText(/Available balance/);
  await waitFor(() => expect(screen.getByRole("combobox")).toBeTruthy());
};

afterEach(() => {
  cleanup();
  http.get.mockReset();
  http.delete.mockReset();
});

describe("a rail the wallet rules do not price", () => {
  it("states no ceiling at zero and says why the button is disabled", async () => {
    serve(0, manualRail);

    await renderPage();

    expect(await screen.findByText("You have 0.00 EGP available, so there is nothing to ask for yet.")).toBeTruthy();
    expect(screen.queryByText(/Choose where the money should go/)).toBeNull();
    expect(screen.queryByText(/smallest payout on this channel/)).toBeNull();
  });

  it("states the ceiling and stops, with no choice to make and no floor to name", async () => {
    serve(1_250_000, manualRail);

    await renderPage();

    expect(await screen.findByText("You can withdraw up to 12,500.00 EGP right now.")).toBeTruthy();
    expect(screen.queryByText(/Choose where the money should go/)).toBeNull();
    expect(screen.queryByText(/smallest payout on this channel/)).toBeNull();
  });
});

describe("a rail the wallet rules do price", () => {
  it("keeps the sentence it printed before, floor and all", async () => {
    // The split must not swallow the arm it was not meant to touch: a bank card at 0.00 still names
    // the channel's floor, which is the explanation the grey button needs there.
    serve(0, paymobRail);

    await renderPage();

    expect(
      await screen.findByText(
        "You have 0.00 EGP available, and the smallest payout on this channel is 5.00 EGP, so nothing can be asked for yet.",
      ),
    ).toBeTruthy();
  });
});

describe("the arm the split preserves", () => {
  it("still tells a caller with no rail chosen to choose one", () => {
    // The arm the split keeps. It is not reachable from the withdrawals page - the picker always
    // selects a live destination, and with none the field is suppressed - but the module has other
    // callers and this sentence is the one a null issuer answers with. Mutation-checked: forcing
    // `railChosen` true turns this case red, which is the edit that used to leave every case green.
    const ceiling = withdrawalCeiling({
      issuer: null,
      availableMinor: 1_250_000,
      remainingTodayMinor: null,
      remainingThisMonthMinor: null,
      payableAfter: null,
    });

    expect(ceiling.sentence).toBe(
      "You can withdraw up to 12,500.00 EGP right now. Choose where the money should go: the smallest payout and the wallet caps depend on the channel.",
    );
    expect(ceiling.binding).toBe("channel");
    expect(ceiling.minimumMinor).toBe(0);
  });
});

describe("the figure the page measures against", () => {
  it("is the balance on a rail the wallet rules do not price", () => {
    // The sentence was pinned and the figure was not: zeroing `ceilingMinor` on this arm left every
    // case green, so a screen could offer 12,500.00 over a button disabled for a ceiling of zero.
    const ceiling = withdrawalCeiling({
      issuer: "manual_bank_transfer",
      availableMinor: 1_250_000,
      remainingTodayMinor: null,
      remainingThisMonthMinor: null,
      payableAfter: null,
    });

    expect(ceiling.ceilingMinor).toBe(1_250_000);
    expect(ceiling.refusal).toBe("More than the 12,500.00 EGP available.");
  });
});
