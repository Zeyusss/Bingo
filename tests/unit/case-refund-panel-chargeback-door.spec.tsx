/**
 * @jest-environment jsdom
 */
// The refund door on a payment under a chargeback.
//
// The route already refuses a refund on a disputed payment at three layers (case-rules, the
// case-decision re-read, and the refund record's own write), and the buyer already reads why. What
// was wrong was the screen: `refundableMinor` was the order's total less what a refund had committed,
// and a chargeback was not an input at all - so a payment the bank was holding, and one the bank had
// already taken back, both read as fully refundable and the operator was offered a control whose only
// outcome was a refusal after the click.
//
// Two facts shut it, and they are different facts: `refundStatus: "disputed"` is a dispute still with
// the bank, and `chargebackLostAt` is a loss - the close clears the status in the same transaction, so
// the timestamp is what separates the two. Both are on the order page's own read already; this panel
// simply was not given them.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);
const getMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => getMock(...args),
    post: jest.fn(),
    put: jest.fn(),
  },
}));

import CaseRefundPanel from "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel";

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

/** An undecided case: the state in which the refund form is offered at all. */
const openCase = () => ({
  id: "case-1",
  status: "open",
  type: "not_received",
  openedAt: "2026-12-09T06:00:00.000Z",
  decidedAt: null,
  decisionOutcome: null,
});

const body = () => ({ data: { case: openCase(), refundSettledMinor: null, refundSettledBaseMinor: null } });

const mount = (extra: { refundStatus?: string | null; chargebackLostAt?: string | null } = {}) =>
  render(
    <CaseRefundPanel
      orderId="order-1"
      orderRef="Order ORD-1"
      orderStatus="Paid"
      orderTotalMinor={125000}
      orderRefundedMinor={0}
      paymentRefundStatus={extra.refundStatus ?? null}
      paymentChargebackLostAt={extra.chargebackLostAt ?? null}
      orderLines={[]}
    />
  );

it("offers the form on an ordinary payment, so the cases below measure the chargeback", async () => {
  // The control. Without it, a tree that never offered the form would pass both cases under it.
  getMock.mockResolvedValue(body());
  mount();
  await waitFor(() => expect(screen.getByText("Refund the buyer")).toBeTruthy());
});

it("does not offer the form while the bank's chargeback is open, and says why", async () => {
  getMock.mockResolvedValue(body());
  mount({ refundStatus: "disputed" });

  await waitFor(() =>
    expect(screen.getByText(/A chargeback is open on this payment, so a refund cannot be issued/)).toBeTruthy()
  );
  // The block says what it can do, and the amount field the refund would be typed into is not there.
  expect(screen.queryByText("Refund the buyer")).toBeNull();
  expect(screen.getByText("No refund on this payment")).toBeTruthy();
  expect(screen.queryByPlaceholderText("0.00")).toBeNull();
  // And the intro above the block does not promise a refund either: it printed "a refund of the
  // buyer's money is recorded from this screen" on every undecided case, which on this payment is a
  // sentence about a door that is shut.
  expect(screen.queryByText(/A refund of the buyer's money is recorded from this screen/)).toBeNull();
});

it("does not offer it after the chargeback was lost, and says that instead", async () => {
  // A loss clears the refund status in the same transaction, so this row carries the timestamp and no
  // "disputed" status - which is why the two arms are read separately.
  getMock.mockResolvedValue(body());
  mount({ refundStatus: null, chargebackLostAt: "2026-12-12T09:00:00.000Z" });

  await waitFor(() =>
    expect(screen.getByText(/The bank has already taken this payment back on a chargeback/)).toBeTruthy()
  );
  expect(screen.queryByText("Refund the buyer")).toBeNull();
  expect(screen.queryByPlaceholderText("0.00")).toBeNull();
});
