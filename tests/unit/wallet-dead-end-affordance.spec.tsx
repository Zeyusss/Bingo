/**
 * @jest-environment jsdom
 */
// The panel tells a seller to retry. For one refusal that is a false promise: a balance whose
// figures could not be read fails the same way until the rows are repaired, so "Try again in a
// moment" asks for the one action that cannot work. The panel is shared with genuinely transient
// failures, so the branch is per code rather than per screen - and these cases pin both sides of
// it, because a fix that removes the retry for everything would be the same mistake pointing the
// other way.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/withdrawals",
}));
jest.mock("react-hot-toast", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import React from "react";
import { render, waitFor, cleanup, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

const refuse = (status: number, body: Record<string, unknown>) => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.reject({ response: { status, data: body, headers: {} } });
    }
    return Promise.resolve({ data: { destinations: [], withdrawals: [] } });
  });
};

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)),
  );
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("offers support rather than a retry when the balance could not be priced", async () => {
  refuse(409, {
    status: "error",
    message: "Part of your balance could not be read, so we cannot price a withdrawal.",
    code: "WALLET_FIGURES_UNREADABLE",
  });

  const { container } = renderPage();

  await waitFor(() =>
    expect(screen.getByText(/Part of your balance could not be read/)).toBeTruthy(),
  );
  // The promise the cut exists to remove: retrying cannot clear this.
  expect(screen.queryByText(/Try again in a moment\./)).toBeNull();
  expect(screen.queryByText(/^Try again$/)).toBeNull();
  // The words say what to do. There is no control, because seller-ui has no support route:
  // `/contact` is user-ui's, so a link here would be a 404 dressed as a way out. The assertion is
  // that no anchor is rendered at all, rather than that some href string matches - a href check
  // passes just as well when the destination does not exist, which is the mistake this case made
  // in its first form.
  // The reason travels with the code: this one is the balance's, and it says so.
  expect(screen.getByText(/Waiting will not clear this\. Contact support and tell them your balance could not be priced\./)).toBeTruthy();
  // The whole render, not a subtree: the early return draws only this panel, so any anchor here
  // is one the panel put on the screen.
  expect(container.querySelectorAll("a[href]").length).toBe(0);
});

it("keeps the retry for a failure that a retry can clear", async () => {
  refuse(503, { status: "error", message: "We could not load your withdrawals just now." });

  renderPage();

  await waitFor(() => expect(screen.getByText(/^Try again$/)).toBeTruthy());
  expect(screen.getByText(/Try again in a moment\./)).toBeTruthy();
  expect(screen.queryByText(/Waiting will not clear this/)).toBeNull();
});

it("does not treat a code it has never seen as a dead end", async () => {
  // Per-code, not per-status and not "any error with a code": an unknown code is a transient
  // failure until someone says otherwise.
  refuse(409, {
    status: "error",
    message: "Something changed underneath this request.",
    code: "SOME_FUTURE_CODE",
  });

  renderPage();

  await waitFor(() => expect(screen.getByText(/^Try again$/)).toBeTruthy());
  expect(screen.queryByText(/Waiting will not clear this/)).toBeNull();
});

it("treats a corrupt row the same way, because retrying it cannot work either", async () => {
  // The shared middleware's Prisma P2023 branch: a stored value the client cannot convert. The same
  // reasoning as the balance guard - the data is broken, so the retry is the one action that cannot
  // succeed - and the sentence the seller reads is the middleware's, not this panel's.
  // The middleware answers this branch 500, because a corrupt row is our fault rather than the
  // caller's. The panel's decision is on the code, not the status, which is the point of the case.
  refuse(500, {
    status: "error",
    message:
      "Something on our side could not be read, so this could not be completed. Nothing has changed on your account.",
    code: "RECORD_UNREADABLE",
  });

  renderPage();

  await waitFor(() =>
    expect(screen.getByText(/Something on our side could not be read/)).toBeTruthy(),
  );
  expect(screen.queryByText(/Try again in a moment\./)).toBeNull();
  expect(screen.queryByText(/^Try again$/)).toBeNull();
  // The reason must not name the balance here: a corrupt row can come from any of the three reads
  // on this page, and the balance may have been read perfectly well.
  expect(
    screen.getByText(
      /Waiting will not clear this\. Contact support and tell them something on our side could not be read\./,
    ),
  ).toBeTruthy();
  expect(screen.queryByText(/your balance could not be priced/)).toBeNull();
});
