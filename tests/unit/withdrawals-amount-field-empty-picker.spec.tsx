/**
 * @jest-environment jsdom
 */
// The amount field was the only live control left in a card whose picker says there is nowhere to
// send the money: `disabled={!open}` gated it on withdrawals being closed and on nothing else, while
// the button beside it was also gated on a destination being selected and a ceiling above zero. So a
// seller with no destination that can receive money could type a figure into a form that could never
// submit it, and the reason was a grey line under the picker rather than anything at the field.
//
// The field now takes the picker's own condition, so the two cannot disagree. These two cases pin
// both sides of it: disabled where no destination can receive money, enabled as soon as one can.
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

// A destination the page can pay today: the capability says the rail is live, the name check is
// done, and the identifier is past its cooling period.
const payableDestination = {
  id: "d1",
  type: "manual_bank_transfer",
  masked: "•••• 4821",
  identifierMasked: "•••• 4821",
  holderName: "Fixture Holder",
  verifiedStatus: "verified",
  isDefault: true,
  payableAfter: null,
  capability: { state: "live", payable: true, reason: null },
  settlement: { known: true, promise: { label: "Arrives in 2 business days" } },
};

const serve = (options: { destinations?: unknown[]; hasArchived?: boolean }) => {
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
  // The wallet and the destinations both land after the first paint: an assertion taken before the
  // destinations query resolves would read the field in its default state and pass for the wrong
  // reason.
  await screen.findByText(/Available balance/);
  await waitFor(() =>
    expect(http.get).toHaveBeenCalledWith(expect.stringContaining("/payout-destinations"), {
      requestOptions: { quiet: true },
    })
  );
};

const amountField = () => screen.getByPlaceholderText("0.00") as HTMLInputElement;

afterEach(() => {
  cleanup();
  http.get.mockReset();
});

describe("the amount field with nowhere to send the money", () => {
  it("cannot be typed into while the only saved destination is archived", async () => {
    serve({ destinations: [], hasArchived: true });

    await renderPage();

    // The picker's own arm has to have rendered first, or this reads the field before the empty
    // state exists on the screen.
    expect(await screen.findByText("Your destination is archived")).toBeTruthy();
    await waitFor(() => expect(amountField().disabled).toBe(true));
  });

  it("can be typed into once a destination can receive money", async () => {
    serve({ destinations: [payableDestination], hasArchived: false });

    await renderPage();

    await waitFor(() => expect(screen.getByRole("combobox")).toBeTruthy());
    expect(amountField().disabled).toBe(false);
  });
});
