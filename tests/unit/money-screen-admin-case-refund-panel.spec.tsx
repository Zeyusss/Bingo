/**
 * @jest-environment jsdom
 */
// The admin case refund panel, mounted as the page mounts it, and read for what it says.
//
// This is the first screen on the money-screen harness (tests/helpers/money-screen.ts). It is here
// because the panel is where a person decides and then sends money, and until now nothing rendered
// it: the arithmetic around it has tests, the panel itself had none, and every defect found on it
// this month was found by opening it.
//
// FIXTURE PROVENANCE
//   endpoint:  GET /order/api/cases/:orderId
//   read at:   CaseRefundPanel.tsx's own mount effect (the panel sets every field below from it)
//   taken at:  master d9b63bb8, 2026-12-22
//   shaped by: `caseRowOf` in the panel file, which is the product's own boundary for this payload -
//              the case row below is what that function is given, not what a screen happens to read.
//   When this endpoint gains a view function that shapes the payload, this fixture is rebuilt from it
//   in the same change, and this line is what says the fixture predates it.
//
// WHAT THIS CANNOT SEE: layout, spacing, truncation, colour, focus order, whether the route guard
// lets an admin in, and anything about the server's real payload. No pixels. It is a copy-and-figure
// instrument, and the panel still needs a browser pass before anyone claims it looks right.
import React from "react";
import { waitFor } from "@testing-library/react";

jest.mock("next/navigation", () => require("../helpers/money-screen").nextNavigation({ id: "o1" }));
jest.mock("next/link", () => ({
  __esModule: true,
  default: require("../helpers/money-screen").nextLink,
}));
jest.mock("react-hot-toast", () => {
  const toast = require("../helpers/money-screen").toastDouble;
  return { __esModule: true, default: toast, toast };
});
// The step-up hook, mocked rather than provided: a money action on this screen runs inside
// `withStepUp(stepUpPrompt, ...)`, and the real prompt throws for a context no spec mounts.
jest.mock("apps/admin-ui/src/utils/adminStepUp", () => ({
  __esModule: true,
  stepUpPrompt: require("../helpers/money-screen").stepUpDouble.prompt,
  withStepUp: (_prompt: unknown, run: () => Promise<unknown>) =>
    require("../helpers/money-screen").stepUpDouble.withStepUp(_prompt, run),
}));
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: require("../helpers/money-screen").moneyAxios,
}));

import CaseRefundPanel from "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel";
import { casePanelRefundWord } from "../../apps/admin-ui/src/utils/order-refund-state";
import { formatEgp } from "../../apps/admin-ui/src/utils/format-currency";
import { REFUND_STATES } from "../../packages/utils/refund-copy";
import {
  ABSENCE,
  FIGURE,
  MEANING,
  PRESENCE,
  definitionCell,
  expectMatrixCovers,
  mountMoneyScreen,
  resetMoneyScreen,
  serve,
  text,
} from "../helpers/money-screen";

const DECISION_MINOR = 125000;

/**
 * A decided case, in one refund state.
 *
 * `decisionAmountMinor` is what the settle route prices from, and `decidedAt` is what tells the panel
 * a row written before the base existed is a row the decision has already moved money on. A decided
 * case always carries both, so every state below carries both.
 */
const caseRow = (refundStatus: string, extra: Record<string, unknown> = {}) => ({
  id: "case-1",
  status: "decided",
  type: "not_received",
  refundStatus,
  decisionOutcome: "refund",
  decisionAmountMinor: DECISION_MINOR,
  refundOwedMinor: DECISION_MINOR,
  decidedAt: "2026-12-09T06:00:00.000Z",
  openedAt: "2026-12-05T09:00:00.000Z",
  ...extra,
});

/**
 * The route's body: the case, and the figures the panel prices from - which live on the order and
 * are therefore beside `case`, not inside it. Nothing returned on the order and no base recorded, so
 * the whole decision is still owed: that is the row a hand payout is recorded on.
 */
const panelBody = (caseDocument: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  case: caseDocument,
  events: [],
  photos: [],
  refundSettledMinor: null,
  refundSettledBaseMinor: null,
  refundSettledAt: null,
  orderRefundedMinor: null,
  orderRefundOwedMinor: null,
  orderRefundStatus: null,
  ...extra,
});

const open = async (body: Record<string, unknown>) => {
  serve([{ path: "/order/api/cases/", body }]);
  mountMoneyScreen(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "ORD-1042" }));
  // The panel's own read is what draws anything at all, so every case waits on the card's heading.
  await waitFor(() => expect(document.querySelector("h2")).not.toBeNull());
};

afterEach(resetMoneyScreen);

/* ------------------------------------------------------------------------------------------- *
 * The matrix, derived from the product.
 * ------------------------------------------------------------------------------------------- */

// One fixture per state a row can hold. Completeness is held in `packages/utils/refund-copy.ts`:
// a state added to the union and not to `REFUND_STATES` stops compiling at `RefundStatesAreComplete`.
// Typing this against the union is what demanded a fixture for `manual_refused`, which no writer
// stores - the admin panel reads a case row's own status and can never see a derived state.
const MATRIX: Record<(typeof REFUND_STATES)[number], Record<string, unknown>> = {
  refunded: caseRow("refunded"),
  pending: caseRow("pending"),
  unverified: caseRow("unverified"),
  manual: caseRow("manual"),
  manual_pending: caseRow("manual_pending"),
  manual_settled: caseRow("manual_settled"),
  failed: caseRow("failed"),
  disputed: caseRow("disputed"),
};

it("has a fixture for every refund state the product exports", () => {
  // The list is the product's runtime twin of its own union, not a copy kept in this spec: a state
  // added to `REFUND_STATES` without a fixture reds here, and the fix is a fixture.
  expectMatrixCovers(REFUND_STATES, MATRIX);
});

describe.each([...REFUND_STATES])("%s", (state) => {
  it("prints a state the person can read, and no server token", async () => {
    await open(panelBody(MATRIX[state]));

    // FIGURE-class in kind: the word is the shared reader's, not a literal typed here. A panel whose
    // cell disagrees with the reader the order list also uses is the row 2617 defect.
    expect(definitionCell("Refund state")).toBe(casePanelRefundWord(state));
    ABSENCE();
  });
});

/* ------------------------------------------------------------------------------------------- *
 * MEANING: one word that tells two states apart.
 * ------------------------------------------------------------------------------------------- */

it("says a hand refund is owed, not that it was paid", async () => {
  await open(panelBody(caseRow("manual_pending")));

  // The defect this prevents: a decided hand refund that nobody has paid yet reading "Refund paid by
  // hand", which is money a person then does not send. The two words are one cell apart in the
  // product's vocabulary and the whole point of the state is that they are not interchangeable.
  MEANING("Refund by hand", "Refund paid by hand");
});

it("says a refund the provider refused is owed by a person, not that it is pending", async () => {
  await open(panelBody(caseRow("failed")));

  // The defect this prevents: "pending" standing in for "failed". A failed automatic refund is money
  // nobody is sending until a person does, and a word that reads as a queue item hides that.
  MEANING("Refund failed", "Refund pending");
});

/* ------------------------------------------------------------------------------------------- *
 * PRESENCE: the controls a state must offer.
 * ------------------------------------------------------------------------------------------- */

it("still offers the hand payout when the refund status arrives padded", async () => {
  // Register row 3622, and this is the sharpest assertion on the screen. The panel decides whether a
  // row is waiting on a hand payout by comparing `row.refundStatus` to "manual_pending" - a raw
  // comparison, so a value the server pads with whitespace failed it, and the whole hand-payout block
  // was not drawn: no reference field, no button, no way to record that the money went out. The
  // operator's only route to recording a hand payout is this form.
  //
  // A case that asserted only the state word would pass with the form missing, which is why the
  // assertion is on the controls and not on the sentence above them.
  await open(panelBody(caseRow(" manual_pending ")));

  PRESENCE("Transfer or receipt reference");
  PRESENCE("I paid this by hand");
  // And the figure the person is about to send, still priced off the decision rather than blanked.
  FIGURE(DECISION_MINOR, (minor) => formatEgp(minor / 100));
  ABSENCE();
});

it("offers no hand payout on a row whose refund the provider already returned", async () => {
  // The other side of the same gate: a decided row the provider settled is closed from this screen,
  // and offering "I paid this by hand" over money that already went back pays the buyer twice.
  // The fixture is the close-only arm, and the case's own status is what puts the panel there:
  // `closeOnly` needs `waiting`, which is false the moment the case is not `manual_pending`. With
  // the case `refunded` this row took the decided arm and printed the paragraph above the control
  // instead of the control itself - an assertion true of the product and false of the fixture.
  await open(
    panelBody(caseRow("manual_pending"), {
      refundSettledMinor: DECISION_MINOR,
      refundSettledBaseMinor: 0,
      orderRefundStatus: "refunded",
    }),
  );

  PRESENCE("Close without a hand payout");
  expect(text()).not.toContain("I paid this by hand");
});

/* ------------------------------------------------------------------------------------------- *
 * FIGURE: the number a person is about to send.
 * ------------------------------------------------------------------------------------------- */

it("prices the payout from the decision the fixture records", async () => {
  const fixture = caseRow("manual_pending");
  await open(panelBody(fixture));

  // Computed from the fixture's own field and formatted by the page's own formatter - the admin app's
  // `formatEgp`, re-exported from the shared currency module. A literal "1,250.00 EGP" here would be
  // a second source of truth for a figure that moves money.
  const expected = formatEgp(Number(fixture.decisionAmountMinor) / 100);
  expect(definitionCell("Amount to pay the buyer")).toBe(expected);
  FIGURE(Number(fixture.decisionAmountMinor), (minor) => formatEgp(minor / 100));
});
