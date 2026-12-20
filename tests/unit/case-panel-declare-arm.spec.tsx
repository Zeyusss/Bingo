/**
 * @jest-environment jsdom
 */
// Two things about the declare arm, both from the UI reviewer's reading of the case panel.
//
// 1. The route asked for "a sentence" and the check asked for three characters - the same three the
//    client enabled the button with - so "ok." recorded a declaration on a row whose own label asks
//    what was checked and why. Both ends now read one rule from `@packages/utils/case-note`.
// 2. The field on screen has to belong to the button you are about to press. The settle reference
//    used to be visible before anything was pressed, with the declare control below it, so someone
//    who came to declare a non-payout could type a bank reference and watch it become irrelevant
//    while the note they needed was empty. The declare control now sits above the settle block.
import React from "react";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";

jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);
const getMock = jest.fn();
const postMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...a: any[]) => getMock(...a), post: (...a: any[]) => postMock(...a), put: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
}));

import CaseRefundPanel from "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel";
import { PAYOUT_NOTE_MIN_CHARS, payoutNoteIsASentence } from "@packages/utils/case-note";

// A decided hand case whose payout nobody recorded, which is the row the declare arm exists for.
const overdueCase = {
  id: "case-1",
  refundStatus: "manual_pending",
  decisionAmountMinor: 50000,
  refundOwedMinor: 50000,
  decidedAt: "2026-12-09T06:00:00.000Z",
  handPayoutOverdueAt: "2026-12-11T06:00:00.000Z",
};

const draw = async () => {
  getMock.mockResolvedValue({
    data: { case: overdueCase, refundSettledMinor: null, refundSettledBaseMinor: null, orderRefundStatus: "refunded" },
  });
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "No payout was recorded" })).toBeTruthy());
};

afterEach(() => {
  cleanup();
  getMock.mockReset();
  postMock.mockReset();
});

it("will not declare on three characters", async () => {
  await draw();
  fireEvent.click(screen.getByRole("button", { name: "No payout was recorded" }));

  const note = document.getElementById("no-payout-note") as HTMLInputElement;
  expect(note).toBeTruthy();
  const declare = screen.getByRole("button", { name: /Declare that no payout was recorded/ }) as HTMLButtonElement;

  // The mutation that decides this case: put `< 3` back and "ok." enables the button.
  fireEvent.change(note, { target: { value: "ok." } });
  expect(declare.disabled).toBe(true);

  // A real sentence enables it, and the help text says the number it is counting against.
  fireEvent.change(note, { target: { value: "Stripe shows no payout on this decision." } });
  expect(declare.disabled).toBe(false);
  expect(document.body.textContent).toContain(`at least ${PAYOUT_NOTE_MIN_CHARS} characters`);
});

it("counts the same rule the route refuses under", () => {
  // One rule, two ends: this is the predicate the route reads, so a note the button accepts cannot
  // be a note the route refuses.
  expect(payoutNoteIsASentence("ok.")).toBe(false);
  expect(payoutNoteIsASentence("   n/a   ")).toBe(false);
  expect(payoutNoteIsASentence("Stripe shows no payout")).toBe(true);
});

it("puts the declare control above the settle field, so the field belongs to the arm below it", async () => {
  await draw();
  const declareButton = screen.getByRole("button", { name: "No payout was recorded" });
  const settleField = document.getElementById("settle-reference");

  expect(settleField).toBeTruthy();
  // `compareDocumentPosition`: FOLLOWING means the declare control comes first in the document.
  const position = declareButton.compareDocumentPosition(settleField as Node);
  expect(position & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
