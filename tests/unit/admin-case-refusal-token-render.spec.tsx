/**
 * @jest-environment jsdom
 */
// What an operator actually sees when the case screen refuses a reopen.
//
// tests/unit/admin-case-refusal-copy.spec.ts proved this by reading CaseRefundPanel.tsx: that the
// string "<code className=" was in the file, that "font-mono" was in the file, that "<RefusalText"
// appeared once. A panel that drew the code as one more word inside the paragraph - or that stopped
// drawing the refusal at all - kept every one of those green, because the strings were still in the
// file. The property those cases were protecting is that the code is drawn as a token separate from
// the sentence around it, and that the sentence is unchanged; both are things a reader sees, so both
// are asserted here on the rendered panel.
//
// The shape is copied from tests/unit/case-actor-not-recorded.spec.tsx, which mounts this panel and
// reads a word off the log line it draws.
import React from "react";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";

jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);

const getMock = jest.fn();
const postMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => getMock(...args),
    post: (...args: any[]) => postMock(...args),
    put: jest.fn(),
  },
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
}));

import CaseRefundPanel from "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel";
import { caseRefusalCopy, splitRefusalText } from "../../apps/admin-ui/src/app/order/[id]/case-refusal-copy";

const GUARD_SENTENCE =
  "Part of your balance could not be read, so we cannot price a withdrawal. Trying again will not clear it: a record behind this balance has to be repaired, so please contact support.";

const CODE = "WALLET_FIGURES_UNREADABLE";

afterEach(() => {
  cleanup();
  getMock.mockReset();
  postMock.mockReset();
});

// A decided case with the reopen control available, which is the only state that draws the button.
const decidedCase = {
  data: {
    case: {
      id: "case-1",
      refundStatus: "manual_pending",
      decisionAmountMinor: 125000,
      refundOwedMinor: 125000,
      decidedAt: "2026-12-09T06:00:00.000Z",
    },
    events: [],
    reopen: { available: true, refusal: null },
    refundSettledMinor: null,
    refundSettledBaseMinor: null,
  },
};

// Drive the reopen action and leave its refusal on screen.
const refuseTheReopen = async (message: string, code?: string) => {
  getMock.mockResolvedValue(decidedCase);
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #CASE1" }));

  fireEvent.click(await screen.findByRole("button", { name: "Reopen this case" }));
  postMock.mockRejectedValue({ response: { data: { message, code } } });
  fireEvent.click(await screen.findByRole("button", { name: "Yes, reopen the case" }));

  return screen.findByRole("alert");
};

// Property: the code is drawn as a token of its own, and the sentence around it is unchanged.
// Drives that red it, one each: (a) draw the refusal as plain text - the <code> is gone and the
// text nodes around it are one node; (b) hand the panel the sentence without the code - nothing
// tokenizes; (c) split on a substring instead of the whole code - the parts no longer rejoin to
// the message byte for byte.
it("draws the refusal's code as a token, with the sentence intact around it", async () => {
  const alert = await refuseTheReopen(GUARD_SENTENCE, CODE);

  // What the operator reads is the message it started as: the split adds nothing and drops nothing.
  const expected = caseRefusalCopy(GUARD_SENTENCE, CODE, "reopen");
  expect(alert.textContent).toBe(expected);

  const code = alert.querySelector("code");
  expect(code).not.toBeNull();
  expect(code!.textContent).toBe(CODE);
  // Exactly one token, and the identifier is not also printed in the prose around it.
  expect(alert.querySelectorAll("code")).toHaveLength(1);
  expect(expected.split(CODE)).toHaveLength(2);

  // Three children in the paragraph: the sentence before, the token, the sentence after. That is
  // what makes it a token rather than a word: the surrounding text is two separate runs, so the
  // reader can select and quote the code on its own.
  const parts = splitRefusalText(expected)!;
  const paragraph = alert;
  expect(paragraph.childNodes).toHaveLength(3);
  expect(paragraph.childNodes[0].textContent).toBe(parts.before);
  expect(paragraph.childNodes[1]).toBe(code);
  expect(paragraph.childNodes[2].textContent).toBe(parts.after);
  // The sentence that says what this screen was doing is in the part after the code, where the
  // operator reads it next to the identifier.
  expect(parts.after).toContain("when you report it");

  // No copy control on a line that is already bad news: the operator selects it like any text.
  expect(alert.querySelector("button")).toBeNull();
});

// Property: a refusal carrying no code this build knows is drawn whole, as the server sent it.
// Drive that reds it: tokenize a prefix - a message naming WALLET_FIGURES_UNREADABLE_V2 would be
// split into a code the server never sent plus "_V2" left in the prose, which is a code support
// cannot find, quoted by an operator in good faith.
it("draws no token when the refusal names no code this build knows", async () => {
  const v2 = `${GUARD_SENTENCE} The code is ${CODE}_V2.`;
  const alert = await refuseTheReopen(v2, `${CODE}_V2`);

  expect(alert.querySelector("code")).toBeNull();
  // One run of text, exactly the server's message: the unknown identifier stays in the prose.
  expect(alert.childNodes).toHaveLength(1);
  expect(alert.textContent).toBe(v2);
  expect(alert.textContent).toContain(`${CODE}_V2`);
});
