/**
 * @jest-environment jsdom
 */
// The buyer's reopen note on the admin's screen, and the photos that come with it.
//
// The route has taken up to six photos with the ask since it was built, and the panel printed the
// count only when there was one: a note saying "the crack is worse, see the photo" with no photo
// attached read exactly like a note with no evidence line at all, on the one screen where the
// decision is made. The absence is a fact the operator decides on, so it is printed.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);
const getMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: jest.fn(), put: jest.fn() },
}));

import CaseRefundPanel from "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel";

const decidedCase = {
  id: "case-1",
  status: "decided",
  type: "not_received",
  openedAt: "2026-12-09T06:00:00.000Z",
  decidedAt: "2026-12-20T10:00:00.000Z",
  decisionOutcome: "no_refund",
  reasonCode: "not_enough_evidence",
};

const serve = (photoCount: number) =>
  getMock.mockResolvedValue({
    data: {
      case: decidedCase,
      events: [],
      photos: [],
      refundSettledMinor: null,
      refundSettledBaseMinor: null,
      // The server's own answer to "can this be reopened", which the panel draws before any click.
      reopen: { available: false, refusal: null },
      reopenRequest: {
        request: {
          status: "requested",
          note: "The crack got worse. See the photo.",
          requestedAt: "2026-12-21T10:00:00.000Z",
          photoCount,
          windowEndsAt: "2026-12-27T10:00:00.000Z",
          refusalReason: null,
        },
        window: { startsAt: "2026-12-20T10:00:00.000Z", endsAt: "2026-12-27T10:00:00.000Z" },
        canRequest: false,
        refusalSentence: null,
      },
    },
  });

const mount = () =>
  render(
    <CaseRefundPanel
      orderId="order-1"
      orderRef="Order ORD-1"
      orderStatus="Paid"
      orderTotalMinor={125000}
      orderRefundedMinor={0}
      paymentRefundStatus={null}
      paymentChargebackLostAt={null}
      orderLines={[]}
    />,
  );

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

it("prints the absence of photos, so a note with no evidence is not read as one with evidence", async () => {
  serve(0);
  mount();

  await waitFor(() => expect(screen.getByText(/See the photo\./)).toBeTruthy());
  expect(screen.getByText(/no photos attached/)).toBeTruthy();
  expect(screen.queryByText(/\d+ photo\(s\)/)).toBeNull();
});

it("prints the count when there are photos, which is the line it already had", async () => {
  serve(3);
  mount();

  await waitFor(() => expect(screen.getByText(/3 photo\(s\)/)).toBeTruthy());
  expect(screen.queryByText(/no photos attached/)).toBeNull();
});
