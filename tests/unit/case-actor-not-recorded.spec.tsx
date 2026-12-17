/**
 * @jest-environment jsdom
 */
// Row 2876: an entry in the admin case log whose event carries no actor - or a token this
// build does not know - printed neither a name nor the separator that introduces one, so
// the line read "12 Dec 2026, 11:00Refund settled". The date ran into the sentence with
// nothing between them, which reads as a broken render rather than as a fact about the
// record. Absent and unknown are the same fact to an admin reading the log: nobody knows
// who did it. The word for that fact is "Actor not recorded", and the case below pins both
// the word and the line the panel actually draws, because the empty fallback was invisible
// to a pure-function test that only ever asked for a known actor.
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
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
}));

import CaseRefundPanel from "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel";
import { actorWords } from "../../apps/admin-ui/src/utils/case-words";

const NOT_RECORDED = "Actor not recorded";

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

const caseBody = (events: any[]) => ({
  data: {
    case: {
      id: "case-1",
      refundStatus: "manual_pending",
      decisionAmountMinor: 125000,
      refundOwedMinor: 125000,
      decidedAt: "2026-12-09T06:00:00.000Z",
    },
    events,
    refundSettledMinor: null,
    refundSettledBaseMinor: null,
  },
});

describe("actorWords names the actor it cannot name", () => {
  it("says the actor was not recorded when the event carries none", () => {
    expect(actorWords(null)).toBe(NOT_RECORDED);
    expect(actorWords(undefined)).toBe(NOT_RECORDED);
  });

  it("says the same for a token outside the vocabulary, because the reader learns nothing more", () => {
    expect(actorWords("webhook")).toBe(NOT_RECORDED);
  });

  it("still names every actor it knows", () => {
    expect(actorWords("buyer")).toBe("Buyer");
    expect(actorWords("provider")).toBe("Payment provider");
  });
});

it("draws the word on the log line instead of running the date into the sentence", async () => {
  getMock.mockResolvedValue(
    caseBody([
      { id: "e1", kind: "case_opened", at: "2026-12-10T11:00:00.000Z", actorType: "buyer" },
      { id: "e2", kind: "refund_settled", at: "2026-12-12T11:00:00.000Z", actorType: null, amountMinor: 3000 },
    ])
  );
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #CASE1" }));
  await waitFor(() => expect(screen.getByRole("heading", { name: "Refund by hand" })).toBeTruthy());

  // The word, introduced by the separator the known actor above already uses.
  const unnamed = await screen.findByText(new RegExp(`· ${NOT_RECORDED}$`));
  expect(unnamed.textContent).toMatch(/^12 Dec 2026, 11:00 · Actor not recorded$/);
  // The known actor beside it keeps its own word, so the case pins the fallback rather
  // than a separator that appears on every line.
  expect(screen.getByText(/· Buyer$/).textContent).toMatch(/· Buyer$/);
});
