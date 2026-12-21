/**
 * @jest-environment jsdom
 */
// The buyer is shown the state's own refund sentence, on every in-flight state and on a settled one.
//
// This file replaces the case that used to live here, which asserted the absence of a completion
// line ("X of this order has been refunded to your payment method") on every hand-payout arm. That
// line could never print: `refundInFlight` accepts manual, manual_pending, pending and unverified,
// the hand family covers the first two and `refundStateUnconfirmed` the other two, so every state it
// needed was caught by one of its own guards. The line is removed with those guards, and a case
// asserting that a sentence cannot print is a case that outlives the sentence - which is what this
// one did for a day.
//
// What is left worth pinning is the sentence a buyer actually reads. The completion claim is
// asserted absent once, as a guard against re-adding it to this arm, and the rest is the state
// sentence: present, and the module's own words rather than a second copy written on the page.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

const mockOrderId = "64b7f0f0f0f0f0f0f0f0f0f2";
jest.mock("next/navigation", () => ({ useParams: () => ({ orderId: mockOrderId }) }));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => (
    <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a>
  ),
}));
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
  toast: { success: jest.fn(), error: jest.fn() },
}));

const getMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: jest.fn(), put: jest.fn() },
}));

import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";
import { refundViewOf } from "../../packages/utils/refund-status";

const CREATED_AT = "2026-12-01T10:00:00Z";
// A settled figure above zero: the removed line needed it, and a settled state's sentence reads it.
const SETTLED = 15000;
const COMPLETION_CLAIM = "has been refunded to your payment method";

const orderWith = (row: { refundStatus: string | null }) => ({
  id: mockOrderId,
  status: "Paid",
  deliveryStatus: "Placed",
  paymentMethod: "Credit Card",
  total: 500,
  refundStatus: row.refundStatus,
  refundSettledMinor: SETTLED,
  items: [],
  createdAt: CREATED_AT,
  state: {
    status: "Paid",
    deliveryStatus: "Placed",
    moneyState: "paid",
    headline: "placed",
    paymentTerms: "prepaid",
    problemOpen: false,
    problemResolved: false,
    caseOpen: false,
    refundedMinor: 0,
    unknownKinds: [],
  },
});

// The state on the order's own column, which is the arm the page reads a refund sentence from: with
// a settled figure and no status the view answers `settled` and the state's sentence never appears.
const routeWithStatus = (refundStatus: string) =>
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) {
      return { data: { case: null } };
    }
    if (String(url).includes("/help-request/")) {
      return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    }
    return { data: { order: orderWith({ refundStatus }) } };
  });

const pageText = () => (document.body.textContent ?? "").replace(/\s+/g, " ");

const renderFor = async (state: string) => {
  routeWithStatus(state);
  render(<OrderPage />);
  await waitFor(() => expect(screen.getByText("Order Items")).toBeTruthy());
  await new Promise((resolve) => setTimeout(resolve, 40));
  return pageText();
};

afterEach(cleanup);

const expectedLine = (refundStatus: string): string | null => {
  const order = orderWith({ refundStatus });
  const view = refundViewOf(
    { ...order, refundStatus, state: order.state ?? null } as any,
    {} as any,
  );
  return view.kind === "silent" ? null : String(view.line ?? "") || null;
};

describe("the buyer reads the state's own refund sentence", () => {
  for (const state of ["manual", "manual_pending", "pending", "unverified"]) {
    it(`prints the ${state} sentence while the refund is in flight, and no completion claim`, async () => {
      const page = await renderFor(state);

      // The module's own words for this state, derived the way the page derives them - not a second
      // copy written here, and not a guess at which arm of the copy the state lands on.
      const line = expectedLine(state);
      expect(line).not.toBeNull();
      expect(page).toContain(line as string);
      // The claim removed with its guards: a completion sentence on an in-flight arm is false at the
      // one moment it would print, which is why it is not given a state to print on.
      expect(page).not.toContain(COMPLETION_CLAIM);
    });
  }

  it("prints the settled sentence once the refund has gone back", async () => {
    // No status on the column and settled money on the row: the view answers with the partial
    // state and the figure, which is the one arm where the page may say the money came back.
    routeWithStatus(null as any);
    render(<OrderPage />);
    await waitFor(() => expect(screen.getByText("Order Items")).toBeTruthy());
    await new Promise((resolve) => setTimeout(resolve, 40));

    const page = pageText();
    // The figures are the block's lines now, and the sentence is the state form: the two numbers
    // this used to read inside one sentence are printed once each, under the labels that name
    // them, and the sentence under them says which state the refund is in.
    expect(page).toContain("Refunded 150.00 EGP");
    expect(page).toContain("Part of this order has been refunded.");
    // And the removed completion claim is still nowhere: it said the money went back "to your
    // payment method", which is a different and stronger sentence than the settled one above.
    expect(page).not.toContain(COMPLETION_CLAIM);
  });
});
