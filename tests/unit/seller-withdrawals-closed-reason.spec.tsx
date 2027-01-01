/**
 * @jest-environment jsdom
 */
// The closed withdrawals panel says what it can see, and never claims nothing is held.
//
// It used to read "the button below turns on the day payouts open". There is no such day:
// withdrawals were gated on a constant set to false with nothing in the tree that could turn it on -
// it is the admin dashboard's setting now (`currentWithdrawalsOpen()`), so the page states the state
// while it is shut rather than promising a day. So the page promised a seller a day that the product cannot reach, on the page where their
// money is. It then printed the route's own refusal, which fixed the day and introduced a second
// defect: that refusal ends "Nothing has been requested and nothing has been held", which is true
// of one attempt and false of an account. A case hold comes from the ledger, not from a
// withdrawal request, so the balance card directly above the panel can read "450.00 EGP is on
// hold while we settle a case" while the panel promises nothing is held. The constant keeps its
// sentence for the refusal; the panel now prints its own, and the cases below hold it to that.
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
import { render, waitFor, cleanup, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import { WITHDRAWALS_CLOSED_REASON } from "@packages/utils/seller-payout-destinations";
import { CLOSED_PANEL_SENTENCE } from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";
import { formatEgp } from "@packages/utils/currency";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

const renderPage = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, refetchOnMount: false } },
  });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)),
  );
};

beforeEach(() => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          // The server says withdrawals are closed, which is what a shut switch makes it say.
          wallet: { currency: "EGP", withdrawalsOpen: false, availableMinor: 45000, owedMinor: 0, pendingRequestMinor: 0 },
        },
      });
    }
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({
        data: { success: true, destinations: [], rails: [], coolingMinutes: 1440 },
      });
    }
    return Promise.resolve({ data: { success: true, withdrawals: [] } });
  });
});
afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("prints the panel's own sentence, promises no day, and does not print the route's refusal", async () => {
  renderPage();

  await waitFor(() => expect(screen.getByText(CLOSED_PANEL_SENTENCE)).toBeTruthy());

  // The sentence that was there before is gone from the rendered page.
  expect(document.body.textContent).not.toMatch(/the day payouts open/i);
  // What is there is about what the figure means, not a day it turns on.
  expect(document.body.textContent).toMatch(/balance recorded so far/i);
  // The refusal keeps its words for the refusal. This assertion is the one that stops the
  // panel quietly printing them again: "Nothing has been requested and nothing has been
  // held" is a claim about the whole account, and this screen cannot make it.
  expect(document.body.textContent).not.toContain(WITHDRAWALS_CLOSED_REASON);
});

it("does not promise a future balance beside the disabled amount field", async () => {
  renderPage();
  await screen.findByText(CLOSED_PANEL_SENTENCE);

  expect(screen.getByText("You can enter an amount once withdrawals open.")).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/balance they will open on|nothing is lost by waiting/i);
});

// The amount line's closed arm is not only copy: it is the arm that stops the chain falling
// through to the ceiling module's offer. With the gate closed and a destination that can be paid,
// the module still computes a ceiling from the balance - it knows nothing about the gate - so
// removing the arm printed "You can withdraw up to 450.00 EGP right now." directly under the panel
// saying "You can't request a withdrawal yet." That was measured by deleting the arm and rendering
// this state, not inferred from the chain, and this case is what makes the next deletion of it fail
// loudly instead of quietly.
it("offers no ceiling on a closed gate, even with a destination that can be paid", async () => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          wallet: {
            currency: "EGP",
            withdrawalsOpen: false,
            availableMinor: 45000,
            owedMinor: 0,
            heldMinor: 0,
            pendingRequestMinor: 0,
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
              masked: "\u2022\u2022\u2022\u2022 4321",
              holderName: "Zeyad Ali",
              verifiedStatus: "verified",
              payableAfter: null,
              capability: "ready",
              sentTodayMinor: 0,
              sentThisMonthMinor: 0,
            },
          ],
          rails: [],
          coolingMinutes: 1440,
        },
      });
    }
    return Promise.resolve({ data: { success: true, withdrawals: [] } });
  });

  renderPage();

  // The panel and the field's own line are both there: this is a rendered screen, not a blank one.
  await waitFor(() => expect(screen.getByText(CLOSED_PANEL_SENTENCE)).toBeTruthy());
  expect(screen.getByText("You can enter an amount once withdrawals open.")).toBeTruthy();
  // And the offer the module would make on this balance is not.
  expect(screen.queryByText(/You can (?:ask for|withdraw) up to/)).toBeNull();
});

// The failure this cut exists for, driven with the state that produced it: a case hold on the
// account while withdrawals are closed. The page says both things, and the panel must not
// promise that nothing is held while the card above it names the amount that is.
it("does not claim nothing is held while a case hold is on the account", async () => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          wallet: {
            currency: "EGP",
            withdrawalsOpen: false,
            availableMinor: 0,
            owedMinor: 45000,
            heldMinor: 45000,
            pendingRequestMinor: 0,
          },
        },
      });
    }
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({
        data: { success: true, destinations: [], rails: [], coolingMinutes: 1440 },
      });
    }
    return Promise.resolve({ data: { success: true, withdrawals: [] } });
  });

  renderPage();

  await waitFor(() => expect(document.body.textContent).toMatch(/is on hold while we settle a case/i));
  expect(document.body.textContent).not.toMatch(/nothing has been held/i);
});

// The other direction, so the case above is not one that passes on a page that never loaded:
// with the wallet reporting withdrawals open, the refusal is not on the page at all.
it("does not print the closed reason when the wallet says withdrawals are open", async () => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          wallet: { currency: "EGP", withdrawalsOpen: true, availableMinor: 45000, owedMinor: 0, pendingRequestMinor: 0 },
        },
      });
    }
    return Promise.resolve({
      data: { success: true, destinations: [], rails: [], coolingMinutes: 1440, withdrawals: [] },
    });
  });

  renderPage();

  // The wallet has landed: the balance is drawn rather than the loading dash.
  await screen.findAllByText(formatEgp(45000 / 100));
  expect(screen.queryByText(WITHDRAWALS_CLOSED_REASON)).toBeNull();
  // And the panel's own sentence is not drawn either. Mutation 3 on the review opened the
  // guard and every case stayed green, which meant nothing pinned the sentence to the closed
  // state at all: a sentence about not being able to withdraw, on a screen that can.
  expect(screen.queryByText(CLOSED_PANEL_SENTENCE)).toBeNull();
});

// The sentence is a rule about the screen, so it is the same bytes in every money state a
// seller can be in. Five of them, because the old sentence was true in three and false in two,
// and no pair of states can tell you which of those it is.
const walletFor =
  (over: Record<string, any>) =>
  (url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          wallet: {
            currency: "EGP",
            withdrawalsOpen: false,
            availableMinor: 45000,
            owedMinor: 0,
            heldMinor: 0,
            refundReservedMinor: 0,
            pendingRequestMinor: 0,
            ...over,
          },
        },
      });
    }
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({
        data: { success: true, destinations: [], rails: [], coolingMinutes: 1440 },
      });
    }
    return Promise.resolve({ data: { success: true, withdrawals: [] } });
  };

const FIVE_MONEY_STATES: Array<{ name: string; wallet: Record<string, number> }> = [
  {
    name: "healthy: the figure is everything available",
    wallet: { availableMinor: 45000, owedMinor: 0, heldMinor: 0, refundReservedMinor: 0 },
  },
  {
    name: "a case hold and no shortfall",
    wallet: { availableMinor: 0, owedMinor: 0, heldMinor: 45000, refundReservedMinor: 0 },
  },
  {
    name: "reserved refunds and no shortfall",
    wallet: { availableMinor: 0, owedMinor: 0, heldMinor: 0, refundReservedMinor: 10000 },
  },
  {
    name: "a shortfall the hold covers",
    wallet: { availableMinor: 0, owedMinor: 45000, heldMinor: 45000, refundReservedMinor: 0 },
  },
  {
    name: "a shortfall with reserved refunds and no hold",
    wallet: { availableMinor: 0, owedMinor: 20000, heldMinor: 0, refundReservedMinor: 10000 },
  },
];

it("renders the same panel sentence in every one of the five money states", async () => {
  const seen: string[] = [];
  for (const state of FIVE_MONEY_STATES) {
    http.get.mockImplementation(walletFor({ ...state.wallet }));
    renderPage();
    const sentence = await screen.findByText(CLOSED_PANEL_SENTENCE);
    seen.push(String(sentence.textContent));
    cleanup();
  }
  expect(seen).toHaveLength(FIVE_MONEY_STATES.length);
  expect(new Set(seen).size).toBe(1);
});

// The whole string, not two substrings. The review appended a sentence that contradicted the
// rest - that the figure is everything the seller is owed and nothing sits outside it - and
// every case stayed green, because both pinned substrings were still in there. A spec that
// pins fragments a sentence can keep while saying the opposite of them pins nothing.
it("is exactly this sentence, and claims nothing about the card above it", async () => {
  expect(CLOSED_PANEL_SENTENCE).toBe(
    "You can't request a withdrawal yet. The figure above is the balance recorded so far, not a promise of what you can withdraw when withdrawals open.",
  );
  // No clause about what another element on the page does. A sentence that describes the card
  // can disagree with the card, and did: the card's reserved-refund branch is the else of
  // `owedMinor > 0`, so it never renders in a shortfall.
  expect(CLOSED_PANEL_SENTENCE).not.toMatch(/card above/i);
  expect(CLOSED_PANEL_SENTENCE).not.toMatch(/most you could be owed/i);
  expect(CLOSED_PANEL_SENTENCE).not.toMatch(/nothing has been held/i);
  expect(CLOSED_PANEL_SENTENCE).not.toMatch(/everything you.re owed/i);
});

// The state the old sentence broke in: owed 200.00 with 100.00 of reserved refunds and no
// hold. The card says nothing about the reserved refunds here, which is why a sentence
// promising "the card above names it when there is any" was false exactly where a seller needs
// the explanation most.
it("says the same sentence in the shortfall state, and promises nothing on the card's behalf", async () => {
  http.get.mockImplementation(
    walletFor({ availableMinor: 0, owedMinor: 20000, heldMinor: 0, refundReservedMinor: 10000 }),
  );
  renderPage();

  const sentence = await screen.findByText(CLOSED_PANEL_SENTENCE);
  expect(sentence.textContent).toBe(CLOSED_PANEL_SENTENCE);
  // The shortfall is on the page and explained by the amber sentence, which is about the
  // shortfall alone: the reserved-refund paragraph is suppressed while one is shown.
  expect(document.body.textContent).toMatch(/200\.00/);
  expect(document.body.textContent).not.toMatch(/card above/i);
});
