/**
 * @jest-environment jsdom
 */
// The payments page's two calls, driven through the page rather than through the helper.
//
// No spec mounted this page before, and `stripe-connect-status.spec.ts` is the server's own reader -
// it does not render anything. The status read is on mount, so the rig is a mock and a render: the
// page used to print `err?.response?.data?.message || "…Try again in a moment."`, and a dead end that
// arrived without words printed the retry line.
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(""),
}));
jest.mock("axios", () => ({ __esModule: true, default: { get: jest.fn(), post: jest.fn() } }));

import { render, screen, cleanup, waitFor } from "@testing-library/react";
import axios from "axios";
import PaymentsSettingsPage from "../../apps/seller-ui/src/app/(routes)/settings/payments/page";
import { RECORD_UNREADABLE_MESSAGE } from "@packages/error-handler/unreadable-record";

const http = axios as any;

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("prints the package's sentence when the status read is a dead end with no words", async () => {
  http.get.mockRejectedValue({ response: { status: 409, data: { code: "RECORD_UNREADABLE" } } });

  render(<PaymentsSettingsPage />);

  await waitFor(() =>
    expect(screen.getByText(new RegExp(RECORD_UNREADABLE_MESSAGE.slice(0, 40)))).toBeTruthy(),
  );
  // The page's own fallback is gone: it would say "Try again in a moment" about a refusal a retry
  // cannot clear.
  expect(screen.queryByText(/Try again in a moment/)).toBeNull();
});

it("still prints the route's own sentence when it wrote one", async () => {
  http.get.mockRejectedValue({
    response: { status: 503, data: { message: "Stripe is not answering right now." } },
  });

  render(<PaymentsSettingsPage />);

  await waitFor(() => expect(screen.getByText("Stripe is not answering right now.")).toBeTruthy());
});
