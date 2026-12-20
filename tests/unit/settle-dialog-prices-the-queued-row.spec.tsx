/**
 * @jest-environment jsdom
 */
// The settle dialog had two states where the row has three.
//
// `refundOutstanding` answers null for a queued row (manual, manual_pending, pending) with no
// recorded cap, and its own comment says that is not "nothing owed". The dialog read the false that
// `settleNeedsReference` folds that null into as "nothing is owed on this row", dropped the
// "(required)" and enabled the button - and the route, which prices the row at settle time, refused
// with `owedMinor > 0 && !reference`. The click discovered the money, and the copy had said there
// was none.
//
// Three arms are pinned here: a figure above zero keeps the refusal sentence and the disabled
// button; a known zero keeps what it had; and the unpriceable row keeps the button live with a
// sentence that says the figure is worked out when it is recorded.
import React from "react";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";

jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children }: any) => React.createElement("a", { href }, children),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => ({ get: () => null }),
}));
const getMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: jest.fn(), patch: jest.fn() },
}));

import RefundsPage from "../../apps/admin-ui/src/app/dashboard/refunds/page";

const base = {
  id: "o1",
  orderNumber: "ORD-1224",
  status: "Paid",
  paymentMethod: "card",
  total: 50000,
  refundNote: "A person has to send this refund.",
  canSettle: true,
  settleKind: "pay_by_hand" as const,
  createdAt: "2026-12-10T10:00:00Z",
  user: { name: "Nour Adel", email: "nour.adel@example.com" },
  shop: { name: "Cairo Makers" },
};

// A queued row with no recorded cap: the arm the dialog could not price.
const unpriceable = { ...base, refundStatus: "manual_pending", refundOwedMinor: null };
// A queued row whose cap is above zero.
const owing = { ...base, refundStatus: "manual_pending", refundOwedMinor: 50000, refundStillOwedMinor: 50000 };
// A row where the money is already back, so nothing is owed and nothing needs a reference.
// `total` is major and `refundedMinor` is minor in this row shape: 500.00 EGP paid, 500.00 back.
const nothingOwed = { ...base, refundStatus: "refunded", total: 500, refundedMinor: 50000, refundOwedMinor: 0 };

const openDialog = async (row: any) => {
  getMock.mockResolvedValue({ data: { success: true, orders: [row], totalPages: 1, page: 1 } });
  render(React.createElement(RefundsPage));
  await waitFor(() => expect(screen.getByRole("button", { name: /Record a hand payout/ })).toBeTruthy());
  fireEvent.click(screen.getByRole("button", { name: /Record a hand payout/ }));
  await waitFor(() => expect(document.querySelector("#settle-reference")).toBeTruthy());
};

const label = () => document.querySelector('label[for="settle-reference"]')?.textContent ?? "";
const submit = () => screen.getByRole("button", { name: /Record it/ }) as HTMLButtonElement;

afterEach(cleanup);
beforeEach(() => getMock.mockReset());

it("says the figure is priced when it is recorded, on a row this screen cannot price", async () => {
  await openDialog(unpriceable);

  // No "(required)": the screen cannot know. The button stays live, because blocking here would
  // refuse an action the route would allow.
  expect(label()).not.toContain("(required)");
  expect(submit().disabled).toBe(false);
  // And the sentence says what actually happens, rather than the false "nothing is owed".
  expect(document.body.textContent).toContain("the figure is worked out when it is recorded");
  expect(document.body.textContent).not.toContain("Nothing is owed on this row");
});

it("keeps the refusal sentence and the disabled button when the row records a figure", async () => {
  await openDialog(owing);

  expect(label()).toContain("(required)");
  expect(submit().disabled).toBe(true);
  expect(document.body.textContent).toContain("cannot be recorded without one");
});

it("keeps the plain sentence when the money is already back", async () => {
  await openDialog(nothingOwed);

  expect(label()).not.toContain("(required)");
  expect(submit().disabled).toBe(false);
  expect(document.body.textContent).toContain("Nothing is owed on this row");
  expect(document.body.textContent).not.toContain("the figure is worked out when it is recorded");
});
