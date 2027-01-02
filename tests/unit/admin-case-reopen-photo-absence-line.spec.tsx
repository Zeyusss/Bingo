/**
 * @jest-environment jsdom
 */
// The buyer's reopen note on the admin's screen, and the photos that come with it.
//
// The route has taken up to six photos with the ask since it was built, and the panel printed the
// count only when there was one: a note saying "the crack is worse, see the photo" with no photo
// attached read exactly like a note with no evidence line at all, on the one screen where the
// decision is made. The absence is a fact the operator decides on, so it is printed.
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";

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
import { OPERATOR_REOPEN_REFUSAL_UNREACHED } from "@packages/utils/operator-cancel-copy";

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

it("draws the buyer's request photos as links an admin can open, not as a count", async () => {
  // The same photos the line counts, openable. A count tells the decider how much evidence exists
  // and nothing about it, and this screen is where the decision is made.
  const links = ["https://signed.example/case_photos/r1.webp?expires=600", "https://signed.example/case_photos/r2.webp?expires=600"];
  getMock.mockResolvedValue({
    data: {
      case: decidedCase,
      events: [],
      photos: [],
      refundSettledMinor: null,
      refundSettledBaseMinor: null,
      reopen: { available: false, refusal: null },
      reopenRequest: {
        request: {
          status: "requested",
          note: "The crack got worse. See the photo.",
          requestedAt: "2026-12-21T10:00:00.000Z",
          photoCount: 2,
          photos: links,
          windowEndsAt: "2026-12-27T10:00:00.000Z",
          refusalReason: null,
        },
        window: { startsAt: "2026-12-20T10:00:00.000Z", endsAt: "2026-12-27T10:00:00.000Z" },
        canRequest: false,
        refusalSentence: null,
      },
    },
  });
  mount();

  await waitFor(() => expect(screen.getByText(/2 photo\(s\)/)).toBeTruthy());
  for (const [index, link] of links.entries()) {
    const anchor = screen.getByAltText(new RegExp(`Photo ${index + 1} of 2, attached to the buyer's request`)).closest("a");
    expect(anchor?.getAttribute("href")).toBe(link);
    expect(anchor?.getAttribute("target")).toBe("_blank");
  }
});

it("says an unreached refusal may have landed, in the copy module's words", async () => {
  // The refusal has no server sentence when the answer never comes back, so the screen writes one -
  // and the one it wrote promised "nothing was changed", which is the reassurance this tree's copy
  // doctrine forbids: an unreached request may have landed. The sentence now lives in the operator
  // copy module beside the cancel's, and this pins the wiring rather than the words.
  const post = jest.fn().mockRejectedValue({ response: { data: {} } });
  getMock.mockResolvedValue({
    data: {
      case: decidedCase,
      events: [],
      photos: [],
      refundSettledMinor: null,
      refundSettledBaseMinor: null,
      reopen: { available: true, refusal: null },
      reopenRequest: {
        request: {
          status: "requested",
          note: "The crack got worse.",
          requestedAt: "2026-12-21T10:00:00.000Z",
          photoCount: 0,
          photos: [],
          windowEndsAt: "2026-12-27T10:00:00.000Z",
          refusalReason: null,
        },
        window: { startsAt: "2026-12-20T10:00:00.000Z", endsAt: "2026-12-27T10:00:00.000Z" },
        canRequest: false,
        refusalSentence: null,
      },
    },
  });
  // The panel's own post, replaced for this case only.
  const axios = require("apps/admin-ui/src/utils/axiosInstance").default;
  axios.post = post;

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

  const field = await screen.findByLabelText(/Why not reopen it\?/);
  fireEvent.change(field, { target: { value: "The photos do not show new damage." } });
  fireEvent.click(screen.getByRole("button", { name: /Refuse the request/i }));

  await waitFor(() => expect(screen.getByText(OPERATOR_REOPEN_REFUSAL_UNREACHED)).toBeTruthy());
  expect(screen.queryByText(/nothing was changed/i)).toBeNull();
});

it("prints the count when there are photos, which is the line it already had", async () => {
  serve(3);
  mount();

  await waitFor(() => expect(screen.getByText(/3 photo\(s\)/)).toBeTruthy());
  expect(screen.queryByText(/no photos attached/)).toBeNull();
});
