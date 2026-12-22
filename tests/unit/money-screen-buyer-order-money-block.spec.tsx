/**
 * @jest-environment jsdom
 */
// The buyer's order page money block, mounted as the page mounts it, and read for what it says.
//
// The block is the only money screen a customer sees. It is also the one whose three-line cap and
// remainder sentence are exactly the kind of thing a refactor breaks silently: the labels and the
// figures come out of `buyerMoneyBlockOf` (packages/utils/buyer-money-block.ts) in one switch, and
// nothing until now rendered the page to check that the words a buyer reads came out of that switch.
//
// FIXTURE PROVENANCE
//   endpoint:  GET /order/api/get-order-details/:orderId   (the page's own mount effect)
//              GET /order/api/cases/:orderId               (read only for a cash order, or a card
//                                                           order with no refund state of its own)
//   taken at:  master d9b63bb8, 2026-12-22
//   shaped by: the page's own readers. Every figure below is a column on the buyer's detail payload
//              (`total` in EGP, `refundedMinor` and `refundSettledMinor` in piastres), which is what
//              `buyerMoneyBlockOf`'s own docblock says it reads. There is no server view function for
//              this payload yet; when one appears, this fixture is rebuilt from it in the same change.
//
// WHAT THIS CANNOT SEE: layout, spacing, truncation, colour, focus order, whether the order route
// authorises anyone, and anything about the server's real payload. No pixels. It is a copy-and-figure
// instrument, and the block still needs a browser pass before anyone claims it looks right.
import React from "react";
import { waitFor } from "@testing-library/react";

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

jest.mock("next/navigation", () =>
  require("../helpers/money-screen").nextNavigation({ orderId: ORDER_ID }),
);
jest.mock("next/link", () => ({
  __esModule: true,
  default: require("../helpers/money-screen").nextLink,
}));
jest.mock("react-hot-toast", () => {
  const toast = require("../helpers/money-screen").toastDouble;
  return { __esModule: true, default: toast, toast };
});
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: require("../helpers/money-screen").moneyAxios,
}));

import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";
import { formatEgp } from "../../packages/utils/currency";
import {
  HAND_REFUND_OWED_SENTENCE,
  REFUND_STATES,
  REFUND_PENDING_SENTENCE,
} from "../../packages/utils/refund-copy";
import { EMPTY_BUYER_SUPPORT } from "../../packages/utils/order-support";
import {
  ABSENCE,
  FIGURE,
  MEANING,
  PRESENCE,
  expectMatrixCovers,
  mountMoneyScreen,
  resetMoneyScreen,
  serve,
  text,
} from "../helpers/money-screen";

/** The order's total in piastres, so every figure in this file is in one unit. */
const TOTAL_MINOR = 50000;

/**
 * One order, in one refund state.
 *
 * `total` is the only column on this payload in EGP; the two refund figures are in piastres, which is
 * what the block's docblock says it reads and what the writers store.
 */
const orderRow = (
  extra: Record<string, unknown> = {},
): {
  id: string; status: string; paymentMethod: string; total: number; discountAmount: number;
  items: never[]; createdAt: string; orderSupport: Record<string, unknown>;
  /** The two refund columns the matrix sets, in piastres. Optional: a state may carry neither. */
  refundedMinor?: number;
  refundSettledMinor?: number;
} => ({
  id: ORDER_ID,
  status: "Paid",
  paymentMethod: "card",
  total: TOTAL_MINOR / 100,
  discountAmount: 0,
  items: [],
  createdAt: "2026-12-01T10:00:00.000Z",
  orderSupport: { action: "none", ...EMPTY_BUYER_SUPPORT },
  ...extra,
});

const open = async (order: Record<string, unknown>) => {
  serve([
    { path: "/order/api/get-order-details/", body: { order } },
    // The case read answers 404 on the rows that ask: most orders have no case, and the page's own
    // arm for that is silence rather than a sentence.
    { path: "/order/api/cases/", status: 404, body: {} },
  ]);
  mountMoneyScreen(React.createElement(OrderPage));
  // The page renders a spinner until the order read answers, so the cost line is the first thing
  // that proves the block is on screen at all - it prints in every state of the block's switch.
  await waitFor(() => expect(text()).toContain(formatEgp(TOTAL_MINOR / 100)));
};

afterEach(resetMoneyScreen);

/* ------------------------------------------------------------------------------------------- *
 * The matrix, derived from the product.
 * ------------------------------------------------------------------------------------------- */

// One fixture per state a ROW can hold - not per state the union names. `manual_refused` is derived
// from `manual` plus the provider's refusal stamp and no writer stores it, so a fixture for it would
// be a payload no server sends, and the case that asks about it is the derived one below.
//
// Completeness is held in `packages/utils/refund-copy.ts`: a state added to the union and not to
// `REFUND_STATES` stops compiling at `RefundStatesAreComplete`, not here. Typing this against the
// union is what demanded a `manual_refused` row here and redded the typecheck arm.
const MATRIX: Record<(typeof REFUND_STATES)[number], Record<string, unknown>> = {
  refunded: orderRow({ refundStatus: "refunded", refundedMinor: TOTAL_MINOR, refundSettledMinor: TOTAL_MINOR }),
  pending: orderRow({ refundStatus: "pending", refundedMinor: TOTAL_MINOR }),
  unverified: orderRow({ refundStatus: "unverified", refundedMinor: TOTAL_MINOR }),
  manual: orderRow({ refundStatus: "manual", refundedMinor: TOTAL_MINOR }),
  manual_pending: orderRow({ refundStatus: "manual_pending", refundedMinor: TOTAL_MINOR }),
  manual_settled: orderRow({
    refundStatus: "manual_settled",
    refundedMinor: TOTAL_MINOR,
    refundSettledMinor: TOTAL_MINOR,
  }),
  failed: orderRow({ refundStatus: "failed", refundedMinor: TOTAL_MINOR }),
  disputed: orderRow({ refundStatus: "disputed", refundedMinor: TOTAL_MINOR }),
};

it("has a fixture for every refund state the product exports", () => {
  // The list is the product's runtime twin of its own union, not a copy kept in this spec.
  expectMatrixCovers(REFUND_STATES, MATRIX);
});

describe.each([...REFUND_STATES])("%s", (state) => {
  it("prints the money block, and no server token", async () => {
    await open(MATRIX[state]);

    // FIGURE: the cost line's number is the fixture's total, through the formatter the page uses.
    FIGURE(TOTAL_MINOR, (minor) => formatEgp(minor / 100));
    ABSENCE();
  });
});

/* ------------------------------------------------------------------------------------------- *
 * MEANING: the word that tells two states apart.
 * ------------------------------------------------------------------------------------------- */

it("tells a buyer money a person still owes from money that came back", async () => {
  await open(orderRow({ refundStatus: "manual_pending", refundedMinor: TOTAL_MINOR, refundSettledMinor: 0 }));

  // The defect this prevents: "Refunded" over money that has not gone back. A hand refund is owed
  // until a person pays it, and the two words sit on the same block one line apart.
  MEANING("Refund owed", "Refunded");
});

it("tells a buyer the automatic refund failed, not that it is still being checked", async () => {
  await open(orderRow({ refundStatus: "failed", refundedMinor: TOTAL_MINOR }));

  // The defect this prevents: a failed refund printing the pending sentence, which promises a sweep
  // that is not watching this row and hides that a person has to settle it with the buyer. The second
  // argument is the copy module's own pending sentence, so the exclusion moves with the copy.
  MEANING("The automatic refund did not go through", REFUND_PENDING_SENTENCE);
});

/* ------------------------------------------------------------------------------------------- *
 * PRESENCE and FIGURE: the padded-value family, and the figure under the word.
 * ------------------------------------------------------------------------------------------- */

it("still names the debt when the refund status arrives padded", async () => {
  // The padded-value family, on the page a buyer reads. The page trims the status once through
  // `stateOf` before any reader sees it, and that trimming is the whole difference between this row
  // printing its debt and printing nothing about the money at all - which is what it did before the
  // normalisation existed. A reader added later that compares the raw column brings it back.
  const fixture = orderRow({
    refundStatus: " manual_pending ",
    refundedMinor: TOTAL_MINOR,
    refundSettledMinor: 20000,
  });
  await open(fixture);

  PRESENCE("Refund owed");
  const owedMinor = Number(fixture.refundedMinor) - Number(fixture.refundSettledMinor);
  FIGURE(owedMinor, (minor) => formatEgp(minor / 100));
  ABSENCE();
});

it("prints the money that moved, and only that, under its own label", async () => {
  // Line 2 of the block: what actually came back, not the commitment. A row whose commitment is the
  // whole order and whose settled figure is part of it must print the part.
  const fixture = orderRow({
    refundStatus: "pending",
    refundedMinor: TOTAL_MINOR,
    refundSettledMinor: 20000,
  });
  await open(fixture);

  PRESENCE("Refunded");
  FIGURE(Number(fixture.refundSettledMinor), (minor) => formatEgp(minor / 100));
});

/* ------------------------------------------------------------------------------------------- *
 * The derived state: a provider refusal, which no row holds.
 *
 * `manual_refused` is not in REFUND_STATES because nothing writes it - `refundStatusOf` derives it
 * from `manual` plus `refundProviderRefusedAt`. So the walker above cannot reach it, and without
 * this case the buyer's page could stop answering it with nothing red. The payload is the ordinary
 * `manual` row with the stamp the refusal door writes (orders.ts:6476), which is what the page
 * receives in production.
 * ------------------------------------------------------------------------------------------- */
describe("a refund the provider refused", () => {
  it("says the attempt was refused, rather than reading as a choice somebody made", async () => {
    await open(
      orderRow({
        refundStatus: "manual",
        refundedMinor: TOTAL_MINOR,
        refundProviderRefusedAt: "2026-12-20T10:00:00.000Z",
      }),
    );

    const shown = text();
    expect(shown).toMatch(/refused/i);
    expect(shown).not.toContain(HAND_REFUND_OWED_SENTENCE);
    ABSENCE();
  });
});
