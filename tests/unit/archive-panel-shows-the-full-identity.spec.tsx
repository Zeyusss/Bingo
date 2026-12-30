/**
 * @jest-environment jsdom
 */
// The picker fits each row's identity to a width budget, because a native select cannot wrap and
// clips the END of the line - which is where the mask lives. The archive confirmation then built its
// question from that already-fitted string, so on a long identity it read
// "Archive Ahmed's savings accou… · ••••••••••••?" - and two rows whose names share a long prefix
// were as indistinguishable in the step that cannot be undone as they had been in the picker.
//
// The cut belongs to the list. The confirmation is a paragraph that wraps, so the same cut costs the
// words that tell two rows apart and buys nothing. This drives the page: two long identities sharing
// a prefix, one selected, and the question asserted to carry the whole of that row's identity.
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
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

const MASK = "••••••••••••";
// Long enough that the picker's budget cuts both, and sharing a prefix so the cut leaves two
// identical lines: the fitted form of each is the same words up to the ellipsis.
const SAVINGS = "Ahmed's savings account for the flat";
const TAX = "Ahmed's savings account for the tax bill";
// A second destination that collides with neither of the two above: different words, different
// account. It is what makes the rescue's `twins.length > 1` test false rather than merely unproven.
const CURRENT = "Ahmed's current account, the one the salary lands in";

const row = (id: string, type: string, label: string) => ({
  id,
  type,
  masked: MASK,
  label,
  // The account holder's name, which is its own column. Setting it to `label` makes the page's twin
  // rescue fire (two rows whose fitted names collide), and that arm returns the full name with the
  // mask first - so the fitted string never reaches the panel and a case built on it cannot see the
  // cut. Two real rows carry two different holders; these carry the same one on purpose, because
  // the collision has to survive for the case to mean anything.
  holderName: "Ahmed Hassan",
  verifiedStatus: "verified",
  payableAfter: null,
  capability: { state: "live", payable: true, reason: null },
  remainingTodayMinor: null,
  remainingThisMonthMinor: null,
});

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

const openArchiveFor = async (id: string) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WithdrawalsPage />
    </QueryClientProvider>,
  );
  await screen.findByPlaceholderText("0.00");
  await waitFor(() => expect(screen.getByRole("combobox")).toBeTruthy());
  const select = screen.getByRole("combobox") as HTMLSelectElement;
  fireEvent.change(select, { target: { value: id } });
  const control = await screen.findByRole("button", { name: /^Archive / });
  fireEvent.click(control);
  const question = await screen.findByText(/This can't be undone/);
  return String(question.textContent ?? "");
};

afterEach(() => {
  cleanup();
  http.get.mockReset();
});

/**
 * The retired block renders its own archive control, and it is the only control on the page a seller
 * reaches without the picker: a row on a rail the platform no longer offers is never an option in it.
 * Same panel, same question, so the same rule has to hold there - and a case driven through the
 * picker cannot see it, because the picker never renders that row.
 */
const renderRetired = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WithdrawalsPage />
    </QueryClientProvider>,
  );
  await screen.findByPlaceholderText("0.00");
  return screen.findByText(/retired/);
};

describe("the archive question carries the whole identity, not the picker's fitted one", () => {
  it("names the selected row in full, so two names sharing a prefix are two questions", async () => {
    serve([row("savings", "instant_bank", SAVINGS), row("tax", "manual_bank_transfer", TAX)]);

    const said = await openArchiveFor("savings");

    // The whole identity, not a fitted prefix of it: the tail is what tells these two apart, and it
    // is the tail the picker's budget cuts off.
    expect(said).toContain(SAVINGS);
    expect(said).not.toContain("…");
    expect(said).not.toContain(TAX);
  });

  it("does the same for the other row, so neither is the special case", async () => {
    serve([row("savings", "instant_bank", SAVINGS), row("tax", "manual_bank_transfer", TAX)]);

    const said = await openArchiveFor("tax");

    expect(said).toContain(TAX);
    expect(said).not.toContain("…");
    expect(said).not.toContain(SAVINGS);
  });

  it("leaves the holder name off a row whose identity collides with nothing", async () => {
    // The other half of the rescue, and the half that decides whether a rescue happens at all. Two
    // rows with different names and different accounts are plainly two rows; appending the holder
    // name to them adds a word to the step that cannot be undone and tells the reader nothing. The
    // three cases above are all pairs the rescue was written for, so every one of them stays green
    // when the holder name is appended unconditionally - measured, which is why this case exists:
    // it is the one that asserts the plain form.
    serve([row("savings", "instant_bank", SAVINGS), row("current", "manual_bank_transfer", CURRENT)]);

    const said = await openArchiveFor("savings");

    // The identity as the page builds it for the panel: the name the seller wrote, then the mask.
    expect(said).toContain(`${SAVINGS} · ${MASK}`);
    // And no holder name after it, because nothing had to be told apart.
    expect(said).not.toContain("Ahmed Hassan");
  });

  it("names the whole identity on a retired row too, which the picker never lists", async () => {
    // `stripe_connect` is the retired rail: the row renders in the amber block at the top of the
    // page with its own archive control, and the picker cannot reach it.
    // The block's filter is the capability, not the type name: `state: "unsupported"` is what puts
    // a row in the retired list, and `stripe_connect` is the rail that carries it.
    serve([
      { ...row("retired", "stripe_connect", SAVINGS), capability: { state: "unsupported", payable: false, reason: null } },
    ]);

    await renderRetired();
    const control = await screen.findByRole("button", { name: /^Archive / });
    fireEvent.click(control);
    const question = await screen.findByText(/This can't be undone/);
    const said = String(question.textContent ?? "");

    expect(said).toContain(SAVINGS);
    expect(said).not.toContain("…");
  });
});
