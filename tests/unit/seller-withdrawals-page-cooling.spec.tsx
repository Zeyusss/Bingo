/**
 * @jest-environment jsdom
 */
// A destination added or changed today cannot be paid for a day, and the page used to say
// nothing about it: the dropdown offered it like any other, the amount field invited a figure,
// and the only statement about the wait arrived as a 400 after the seller had typed one. The
// rule is the request route's; what this renders is that the screen states it in the two places
// a seller looks - the option they pick and the sentence under the field - and names the hour
// rather than "cannot be paid yet", which is a fact nobody can act on.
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

import React from "react";
import { fireEvent, render, waitFor, cleanup, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

// The opening time is relative to now so the sentence's "in N hours" and the label agree
// whatever day the suite runs on.
const OPENS_AT = new Date(Date.now() + 23 * 60 * 60 * 1000).toISOString();

const serve = (
  withdrawalsOpen = true,
  verifiedStatus = "verified",
  cooling = true,
  capability: { state: string; payable: boolean; reason: string | null } = {
    state: "live",
    payable: true,
    reason: null,
  },
  holdDays: number | null = null,
) => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          wallet: {
            currency: "EGP",
            availableMinor: 300_000,
            pendingRequestMinor: 0,
            withdrawalsOpen,
          },
        },
      });
    }
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({
        data: {
          destinations: [
            {
              id: "dest-1",
              type: "bank_card",
              masked: "•••• 4321",
              holderName: "Zeyad Ali",
              verifiedStatus,
              payableAfter: cooling ? OPENS_AT : null,
              capability,
              sentTodayMinor: 0,
              sentThisMonthMinor: 0,
            },
          ],
          holdDays,
        },
      });
    }
    return Promise.resolve({ data: { withdrawals: [] } });
  });
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("marks a destination that is still cooling, in the option and above the field, with the hour it opens", async () => {
  serve();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)));

  // The option carries the destination and nothing after it. It used to carry "opens in 23
  // hours" as well, which is 295px of text in a 289px control at 1024: a native select clips it
  // with no ellipsis, so the hour arrived as "opens in 23 ho" and read as a typo. The hour is
  // said below the field instead, in the sentence that can wrap.
  await waitFor(() => expect(screen.getByRole("option", { name: /4321/ })).toBeTruthy());
  const option = screen.getByRole("option", { name: /4321/ });
  // The rail is named for both forms it accepts, so the option and the field below it
  // agree: it used to read "Bank card" over a field asking for an account number.
  expect(option.textContent).toContain("Bank card or account · •••• 4321");
  expect(option.textContent).not.toMatch(/opens/i);
  expect(option.textContent).not.toMatch(/hours?/);

  // And the field states the rule and the instant, neither of which repeats the option.
  const wait = screen.getByText(/cannot be paid out yet/);
  expect(wait.textContent).toMatch(/It opens on \d{1,2} \w+ \d{4} at \d{2}:\d{2}/);

  // Nothing can be asked for on it, so the button is not offered as a way forward - even with
  // an amount typed, which is the state the seller reaches after reading the sentence above.
  fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "3000" } });
  const button = screen.getByRole("button", { name: /request withdrawal/i }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
});

// #1721 removed the state suffix from the option and moved it into the two lines under the
// field - and then gated those lines on `open`, so on a build where withdrawals are closed the
// seller read the destination's name and nothing about its state. The state of the account is a
// fact about the account, not about the panel, so it is printed either way. This case is the
// closed-panel one for the cooling half: withdrawalsOpen false with a destination inside its
// cooling period. The other half - an account that has not been checked - is the case below,
// because `destinationVerificationWait` answers null for a verified destination, so a verified
// fixture can never render that sentence and a re-gate on it would go unseen.
it("hands the platform's hold to the add form, in the days the setting speaks", async () => {
  // The form's own sentence is the last place the unit change has to reach, and it is the one a
  // seller reads before adding anything. It used to divide a client constant by sixty and say
  // "120 hours" whatever an admin had set; the figure now travels with the list, so this case
  // fails if the page stops passing it or the form goes back to hours.
  serve(true, "verified", true, undefined, 12);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)));

  fireEvent.click(await screen.findByText("Add a payout destination"));

  await waitFor(() =>
    expect(screen.getByText(/cannot be paid for 12 days after it is added/)).toBeTruthy(),
  );
  expect(screen.queryByText(/hours after it is added/)).toBeNull();
});

it("prints the cooling sentence and its opening hour while withdrawals are closed", async () => {
  serve(false);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)));

  await waitFor(() => expect(screen.getByRole("option", { name: /4321/ })).toBeTruthy());
  // The cooling sentence is the one the panel used to hide, and the hour it opens with it.
  const wait = await screen.findByText(/cannot be paid out yet/);
  expect(wait.textContent).toMatch(/It opens on \d{1,2} \w+ \d{4} at \d{2}:\d{2}/);
  // The option still carries the identity only: the fix is not the suffix coming back.
  const option = screen.getByRole("option", { name: /4321/ });
  expect(option.textContent).not.toMatch(/cannot be paid/);
  expect(option.textContent).not.toMatch(/not checked/);
});
// The half the fixture above cannot reach: `destinationVerificationWait` answers null for a
// verified destination, so the cooling case would stay green if the wait line went back behind
// `open`. This destination is unverified and not cooling, which leaves exactly one sentence on
// the page - the one that says the account has not been checked - with the panel closed.
it("says a destination is not checked yet even while withdrawals are closed", async () => {
  serve(false, "pending", false);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)));

  await waitFor(() => expect(screen.getByRole("option", { name: /4321/ })).toBeTruthy());
  const unchecked = await screen.findByText(/This account has not been checked yet/);
  expect(unchecked.textContent).toContain("The platform checks the name on the account");
  // The request route's sentence ends "Nothing is lost: your request is in the queue", and on
  // this page that is false twice over: no request has been made, and the list below says so.
  // Pinned as a pair, so re-using the route's sentence here reds instead of reading fine.
  expect(unchecked.textContent).not.toMatch(/your request is in the queue/);
  expect(screen.getByText(/Nothing yet/)).toBeTruthy();
  // Nothing is cooling here, so the sentence above is the only state line and this case cannot
  // pass on the cooling line's behalf.
  expect(screen.queryByText(/cannot be paid out yet/)).toBeNull();
  // The option still carries the identity only: the fix is not the suffix coming back.
  const option = screen.getByRole("option", { name: /4321/ });
  expect(option.textContent).not.toMatch(/not checked/);
});

// A rail we have no account on is not holding the money for a name check. Before this, the
// wait sentence printed above the capability reason, so the seller read "wait for the check"
// and "this rail cannot be paid yet" as two causes for one hold.
it("does not blame the name check on a rail we have no account on", async () => {
  serve(false, "pending", false, {
    state: "needs_account",
    payable: false,
    reason: "We have no account on this rail yet, so nothing can be sent to it.",
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)));

  await waitFor(() => expect(screen.getByRole("option", { name: /4321/ })).toBeTruthy());
  // The rail's own reason is the sentence, and it is on the page.
  expect(await screen.findByText(/We have no account on this rail yet/)).toBeTruthy();
  // The name check is not what is holding this money, so it is not claimed as the cause.
  expect(screen.queryByText(/has not been checked yet/)).toBeNull();
});
