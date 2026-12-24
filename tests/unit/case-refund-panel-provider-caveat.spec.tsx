/**
 * @jest-environment jsdom
 */
// The panel prices a hand payout and offers "I paid this by hand". On a refund the
// provider refused, the sentence that tells a person to check the provider before
// sending anything was printed at the top of the order page and nowhere near this
// control - and on the arm where the provider refused the refund STATE CHECK rather
// than the send, the sentence that WAS printed here and on the orders list said "the
// money has not moved", which nobody knows on that arm.
//
// Two things are held here: the panel prints the server's sentence when the order
// carries one and prints nothing when it does not, and the sentence itself no longer
// claims the money has not moved.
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
import { PROVIDER_REFUSED_REFUND_OPERATOR_LINE } from "../../packages/utils/operator-refund-copy";

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

const handCase = () => ({
  id: "case-1",
  refundStatus: "manual_pending",
  decisionAmountMinor: 125000,
  refundOwedMinor: 125000,
  decidedAt: "2026-12-09T06:00:00.000Z",
});

const body = () => ({
  data: { case: handCase(), refundSettledMinor: null, refundSettledBaseMinor: null },
});

const mount = (paymentCaveat?: string | null) =>
  render(
    <CaseRefundPanel
      orderId="order-1"
      orderRef="Order ORD-1"
      orderStatus="Cancelled"
      orderTotalMinor={125000}
      orderRefundedMinor={125000}
      orderLines={[]}
      paymentCaveat={paymentCaveat}
    />
  );

it("prints the refusal sentence in the panel that prices the payout", async () => {
  getMock.mockResolvedValue(body());

  mount(PROVIDER_REFUSED_REFUND_OPERATOR_LINE);

  const line = await screen.findByText(PROVIDER_REFUSED_REFUND_OPERATOR_LINE);
  // In this panel and not only at the top of the page: the sentence sits in the same
  // section that offers the payout, which is the fact that matters - a person about to
  // send money reads the warning without leaving the control.
  const section = line.closest("section");
  expect(section).not.toBeNull();
  expect(section?.textContent ?? "").toContain("I paid this by hand");
  expect(section?.textContent ?? "").toContain(PROVIDER_REFUSED_REFUND_OPERATOR_LINE);
});

it("prints nothing when the order carries no refusal", async () => {
  getMock.mockResolvedValue(body());

  mount(null);

  // The control is drawn, so the absence below is the sentence's absence and not a
  // screen that failed to load.
  await waitFor(() => expect(screen.getByText("I paid this by hand")).toBeTruthy());
  expect(screen.queryByText(PROVIDER_REFUSED_REFUND_OPERATOR_LINE)).toBeNull();
});

it("does not claim the money has not moved, because one column carries both refusals", () => {
  // `refundProviderRefusedAt` is written when the provider refuses the refund STATE
  // CHECK (nothing was asked, so nobody knows whether a refund exists) and when it
  // refuses the SEND (nothing moved and nothing will). A sentence that says the money
  // has not moved is false on the first, and beside a payout control it is the double
  // payment the whole warning exists to prevent.
  expect(PROVIDER_REFUSED_REFUND_OPERATOR_LINE).not.toMatch(/money has not moved/i);
  expect(PROVIDER_REFUSED_REFUND_OPERATOR_LINE).toMatch(/check the provider/i);
  expect(PROVIDER_REFUSED_REFUND_OPERATOR_LINE).toMatch(/pays the buyer twice/i);
  expect(PROVIDER_REFUSED_REFUND_OPERATOR_LINE).toMatch(/nothing automatic will send it/i);
});
