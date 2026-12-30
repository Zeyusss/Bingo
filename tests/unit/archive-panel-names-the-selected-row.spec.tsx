/**
 * @jest-environment jsdom
 */
// Archiving a payout destination is irreversible, and the panel's question is the only thing that
// says which row it is about. Two rows on the same rail with the same mask are the case a seller
// cannot tell apart by the mask, so the question has to name the row that was selected - its rail
// and its own identity - and not the row beside it.
//
// The containment case in the re-cut cannot cover this: it asserts the commit button's words appear
// inside the question, which is a property of one panel and says nothing about which row the panel
// was opened for. And the component spec cannot see it either, because its fixture builds the label
// as `RAIL · mask`, so the label begins with the rail and the question contains the rail either way.
// This drives the page: two rows, a selection, and the picker's own archive control.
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

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage, { destinationNameOf } from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

// The same mask on two different rails: a rail that masks whole, and a row saved before the last
// four digits were kept. The label is the seller's own words, so it does not begin with the rail -
// which is exactly why a question built from the label alone cannot name the rail.
const MASK = "••••••••••••";
const row = (id: string, type: string, label: string) => ({
  id,
  type,
  masked: MASK,
  label,
  holderName: label,
  verifiedStatus: "verified",
  payableAfter: null,
  capability: { state: "live", payable: true, reason: null },
  remainingTodayMinor: null,
  remainingThisMonthMinor: null,
});

// Short on purpose: the page cuts an identity to the picker's width budget and marks the cut with
// an ellipsis, so a long label arrives at the panel truncated and a case matching the whole string
// would be fighting the page rather than testing it. Two short labels that differ at the first word
// keep the question's own words the thing under test.
const FIRST = row("first", "instant_bank", "Ahmed");
const SECOND = row("second", "manual_bank_transfer", "Other acct");

const serve = (destinations: unknown[]) => {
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
    if (url.includes("/payout-destinations")) return Promise.resolve({ data: { destinations } });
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
  await screen.findByPlaceholderText("0.00");
  await waitFor(() => expect(screen.getByRole("combobox")).toBeTruthy());
};

/** Select the row in the picker, then open the archive panel from the control the picker shows. */
const openArchiveFor = async (id: string) => {
  const select = screen.getByRole("combobox") as HTMLSelectElement;
  fireEvent.change(select, { target: { value: id } });
  // The panel's own control, and the only one that renders after a selection: the per-row card's
  // control is a different button with a different rail. Matching the label here would test the
  // truncation the page applies; matching the prefix tests that the panel was opened at all, and the
  // assertions below do the rest.
  const control = await screen.findByRole("button", { name: /^Archive / });
  fireEvent.click(control);
  return screen.findByText(/This can't be undone/);
};

afterEach(() => {
  cleanup();
  http.get.mockReset();
});

describe("the archive panel's question names the row the seller selected", () => {
  it("names that row's rail and that row's identity, and not the row beside it", async () => {
    serve([FIRST, SECOND]);
    await renderPage();

    const question = await openArchiveFor("first");
    const said = String(question.textContent ?? "");

    // The rails are different, so a question naming the wrong one is visible rather than plausible.
    expect(destinationNameOf("instant_bank")).not.toBe(destinationNameOf("manual_bank_transfer"));
    expect(said).toContain(destinationNameOf("instant_bank"));
    expect(said).not.toContain(destinationNameOf("manual_bank_transfer"));
    // The identity too, and not the other row's: same mask, so the words are what tell them apart.
    expect(said).toContain("Ahmed");
    expect(said).not.toContain("Other acct");
  });

  it("names the other row's rail when the other row is the one selected", async () => {
    serve([FIRST, SECOND]);
    await renderPage();

    const question = await openArchiveFor("second");
    const said = String(question.textContent ?? "");

    expect(said).toContain(destinationNameOf("manual_bank_transfer"));
    expect(said).not.toContain(destinationNameOf("instant_bank"));
    expect(said).toContain("Other acct");
    expect(said).not.toContain("Ahmed");
  });
});
