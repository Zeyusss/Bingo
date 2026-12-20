/**
 * @jest-environment jsdom
 */
// Row 1519: the queue's reference field was required in fact and unmarked on screen.
//
// The button is disabled by `needsReference` - the route's own rule, true whenever the row still
// owes money, whatever its kind. The label suffix was keyed on the row's kind instead
// (`settleKind === "pay_by_hand"`), so a confirm-first row that owes a figure had a field it could
// not be recorded without, with no "(required)" on it and a help sentence that read as though it
// might be optional. One condition, asked twice, answered differently.
//
// Both halves are pinned below: marked and blocked on the row that owes a figure, unmarked and
// pressable on the row that owes none.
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

// A confirm-first row that still owes a figure: the kind is not "pay_by_hand", and the money says
// the reference is required.
const confirmFirstOwing = {
  id: "o1",
  orderNumber: "ORD-1224",
  status: "Paid",
  paymentMethod: "card",
  total: 50000,
  refundStatus: "pending",
  refundNote: "The provider has not settled this refund.",
  canSettle: true,
  canConfirmProvider: true,
  // "Confirm first", not "provider only": this is the arm that asks for a reference and is not the
  // hand-payout kind, which is exactly the row the label was keyed on.
  settleKind: "confirm_provider_first",
  needsReference: true,
  refundOwedMinor: 50000,
  refundStillOwedMinor: 50000,
  createdAt: "2026-12-10T10:00:00Z",
  refundLastAttemptAt: "2026-12-18T10:00:00Z",
  user: { name: "Nour Adel", email: "nour.adel@example.com" },
  shop: { name: "Cairo Makers" },
};

// The same row with nothing owed: nothing to record a reference for.
const confirmFirstOwingNothing = { ...confirmFirstOwing, id: "o2", needsReference: false, refundOwedMinor: 0, refundStillOwedMinor: 0 };

const serve = (row: any) => {
  getMock.mockResolvedValue({ data: { success: true, orders: [row], totalPages: 1, page: 1 } });
};

const openTheDialog = async (buttonName: RegExp) => {
  await waitFor(() => expect(screen.getByRole("button", { name: buttonName })).toBeTruthy());
  fireEvent.click(screen.getByRole("button", { name: buttonName }));
  await waitFor(() => expect(screen.getByLabelText(/Transfer or receipt reference/)).toBeTruthy());
};

afterEach(cleanup);
beforeEach(() => getMock.mockReset());

it("marks the field required, and refuses the click, on a row that owes a figure", async () => {
  serve(confirmFirstOwing);
  render(React.createElement(RefundsPage));
  await openTheDialog(/Confirm, then record it/);

  // The label says required because the button says required: one predicate, not the row's kind.
  const label = document.querySelector('label[for="settle-reference"]');
  expect(label?.textContent).toContain("(required)");
  // The mutation that decides this case: put the kind back in the label and this fails.
  const record = screen.getByRole("button", { name: /Record it/ }) as HTMLButtonElement;
  expect(record.disabled).toBe(true);
  // And the help text says the same thing the control does.
  expect(document.body.textContent).toContain("cannot be recorded without one");
});

it("marks nothing and allows the click on a row that owes nothing", async () => {
  serve(confirmFirstOwingNothing);
  render(React.createElement(RefundsPage));
  await openTheDialog(/Confirm, then record it/);

  const label = document.querySelector('label[for="settle-reference"]');
  expect(label?.textContent).not.toContain("(required)");
  const record = screen.getByRole("button", { name: /Record it/ }) as HTMLButtonElement;
  expect(record.disabled).toBe(false);
  // The sentence no longer claims the route would refuse.
  expect(document.body.textContent).not.toContain("cannot be recorded without one");
});
