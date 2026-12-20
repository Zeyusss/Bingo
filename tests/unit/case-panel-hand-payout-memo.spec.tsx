/**
 * @jest-environment jsdom
 */
// The order's hand-refund memo on the panel, in the three states the read can answer.
//
// The memo is written on the ORDER's ledger row (`settleManualOrderRefund`, the `unverifiedAcknowledged`
// arm) and that row carries no case, so it cannot answer "was this case's payer claim paid". The panel
// prints it as its own line, beside the payout sentence and not inside it - a memo under that sentence
// would attribute an order's hand refund to a case, which is the misattribution row 2617 exists for.
//
// The middle case is the one that keeps the screen honest: an ordinary hand settle writes no memo, so
// `none` prints nothing. A screen that said "no memo was recorded" would turn the ordinary case into an
// accusation, and the negative assertion here is on the line itself rather than on a value the fixture
// never carried - the first case shows the same screen printing it when it is there.
import React from "react";
import { render, screen, waitFor, cleanup } from "@testing-library/react";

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

const THE_MEMO =
  "Hand refund on a refund the provider could not be read for: the provider was read at settle time and reported no refund on this order.";

const body = (extra: any = {}) => ({
  data: {
    case: {
      id: "case-1",
      refundStatus: "manual_settled",
      decisionAmountMinor: 125_000,
      refundOwedMinor: null,
      decidedAt: "2026-12-09T06:00:00.000Z",
    },
    refundSettledMinor: 125_000,
    refundSettledBaseMinor: 125_000,
    ...extra,
  },
});

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

const open = async (payload: any) => {
  getMock.mockResolvedValue(payload);
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(getMock).toHaveBeenCalled());
};

describe("the order's hand-refund memo on the case panel", () => {
  it("prints what the settle recorded about the provider read", async () => {
    await open(body({ handPayoutMemo: { state: "recorded", memo: THE_MEMO } }));

    const line = await screen.findByText(/A hand refund was recorded on this order/);
    // The sentence names the order and carries the memo, rather than claiming this case paid.
    expect(line.textContent).toContain(THE_MEMO);
    expect(line.textContent).not.toMatch(/this case/i);
  });

  it("prints nothing when the hand refund left no memo, because that is the ordinary settle", async () => {
    await open(body({ handPayoutMemo: { state: "none" } }));

    await waitFor(() => expect(getMock).toHaveBeenCalled());
    expect(screen.queryByText(/A hand refund was recorded on this order/)).toBeNull();
    // And not the failure sentence either: absence is not a failure, so neither line is the answer.
    expect(screen.queryByText(/could not be read/)).toBeNull();
  });

  it("treats a state this build does not name as a failed read, not as silence", async () => {
    // The reviewer's thin place: the union is closed by convention and nothing enforces it, so a
    // server that grows a fourth state meaning "the read failed" would have rendered as nothing at
    // all. Silence is the answer to a server that does not send the field; an answer this build
    // cannot read is a read that did not reach the screen.
    await open(body({ handPayoutMemo: { state: "some_state_from_a_later_build" } }));

    const line = await screen.findByText(/could not be read\. Reload to try again\./);
    expect(line).toBeTruthy();
    // And not the ordinary-row silence: the memo line is absent, the failure sentence is present.
    expect(screen.queryByText(/A hand refund was recorded on this order/)).toBeNull();
  });

  it("says the record could not be read rather than printing the ordinary row over it", async () => {
    await open(body({ handPayoutMemo: { state: "read_failed" } }));

    const line = await screen.findByText(/What the provider said when this refund was paid by hand could not be read\. Reload to try again\./);
    expect(line).toBeTruthy();
    expect(screen.queryByText(/A hand refund was recorded on this order/)).toBeNull();
  });
});
