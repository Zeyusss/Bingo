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
//
// FIXTURE REACHABILITY, and the rule this file learned the hard way: an arm is only worth having if a
// writer produces the literal it sets. A map whose arms rest on literals nothing writes measures the
// fixtures, not the system - and it looks like coverage, which is worse than a gap. Two states in this
// file are not written to the order column at all, and each is carried where its writer puts it:
//
//   manual_settled  the three writes are `order_cases.update` (case-decision.ts:1013,1204,1478);
//                   `refund-status-list.ts` says in its own words that nothing writes it to the
//                   orders collection. Carried on the case, which is the path `refundStatusInForce`
//                   exists for, so the order's own column is empty on that arm.
//   failed          no write of `refundStatus: "failed"` exists in apps/ or packages/. The reachable
//                   form is the payload flag `refundFailed` (orders.ts:5767,7507), derived from a
//                   case's `"failed"` (case-decision.ts:2669) or from `providerRefusalOf`
//                   (refund-refusal.ts:70-81, stamped in settle-pending-refund.ts).
//
// Every other arm and its writer:
//   refunded        seller-ledger-write.ts:1449, product-line-totals.ts:224, settle-pending-refund.ts:407,
//                   orders.ts:3075
//   pending         order-refund-record.ts:508, order-cancel.ts:462, refund-obligations.ts:313,
//                   orders.ts:8366,8454
//   unverified      order-refund-record.ts:156
//   manual          case-decision.ts:2744
//   manual_pending  case-decision.ts:1554,1577, case-refund-reinstated.ts:513,579, cases.ts:2708
//   disputed        chargeback-order-writes.ts:264,320
//   plain-paid      the payment path sets `status: "Paid"`
//   cash-paid       payment-method.ts:18 (`CASH_ON_DELIVERY`, `CHANNELS.COD`)
//
// The case below - "rests every arm on a literal a writer produces" - is that rule as a check rather
// than a comment: reverting `failed` to an order-column literal, or `manual_settled` to one, reds it.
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

const open = async (order: Record<string, unknown>, caseBody?: Record<string, unknown>) => {
  serve([
    { path: "/order/api/get-order-details/", body: { order } },
    // A row whose refund state lives on the case serves one - that is the reachable home of
    // `manual_settled`, which no writer puts on an order. Every other row answers 404, because most
    // orders have no case and the page's own arm for that is silence rather than a sentence.
    caseBody
      ? { path: "/order/api/cases/", body: caseBody }
      : { path: "/order/api/cases/", status: 404, body: {} },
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
  // The case carries this state; the order's column is empty on the arm. No writer sets
  // `manual_settled` on an order - all three writes are `order_cases.update` - so a fixture that put
  // it there would be a payload no server sends.
  manual_settled: orderRow({ refundedMinor: TOTAL_MINOR, refundSettledMinor: TOTAL_MINOR }),
  // The derived payload flag, not the column: nothing writes `refundStatus: "failed"` to an order.
  failed: orderRow({ refundFailed: true, refundedMinor: TOTAL_MINOR }),
  disputed: orderRow({ refundStatus: "disputed", refundedMinor: TOTAL_MINOR }),
};

it("has a fixture for every refund state the product exports", () => {
  // The list is the product's runtime twin of its own union, not a copy kept in this spec.
  expectMatrixCovers(REFUND_STATES, MATRIX);
});

/** The states no writer puts on the order column, and the home the writer does put them in. */
const CARRIED_ELSEWHERE: Partial<Record<(typeof REFUND_STATES)[number], Record<string, unknown>>> = {
  manual_settled: { case: { refundStatus: "manual_settled" } },
};

describe.each([...REFUND_STATES])("%s", (state) => {
  it("prints the money block, and no server token", async () => {
    await open(MATRIX[state], CARRIED_ELSEWHERE[state]);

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

/* ------------------------------------------------------------------------------------------- *
 * The rule: an arm is only worth having if a writer produces the literal it sets.
 *
 * The lost map had thirteen arms and one of them - `refundStatus: "failed"` on the order column -
 * rested on a value nothing writes, so it measured a state the system cannot reach and looked like
 * coverage. This case is that lesson as a check rather than a comment.
 * ------------------------------------------------------------------------------------------- */

/** The states a writer sets on the ORDER column, each with the write that does it. */
const ORDER_COLUMN_WRITERS: Record<string, string> = {
  refunded: "seller-ledger-write.ts:1449, product-line-totals.ts:224, settle-pending-refund.ts:407, orders.ts:3075",
  pending: "order-refund-record.ts:508, order-cancel.ts:462, refund-obligations.ts:313, orders.ts:8366,8454",
  unverified: "order-refund-record.ts:156",
  manual: "case-decision.ts:2744",
  manual_pending: "case-decision.ts:1554,1577, case-refund-reinstated.ts:513,579, cases.ts:2708",
  disputed: "chargeback-order-writes.ts:264,320",
};

it("rests every arm on a literal a writer produces", () => {
  const carried = new Set(Object.keys(CARRIED_ELSEWHERE));

  for (const [state, row] of Object.entries(MATRIX)) {
    const onTheColumn = (row as { refundStatus?: unknown }).refundStatus;
    if (onTheColumn === undefined) {
      // A row that carries no state of its own has to say where the state lives instead - on the
      // case, or in the payload's derived flag. A fixture that simply dropped the state would pass
      // every other case here by rendering the silent arm, which is the failure this file exists for.
      const elsewhere = carried.has(state) || (row as { refundFailed?: unknown }).refundFailed === true;
      expect({ state, carriedElsewhere: elsewhere }).toEqual({ state, carriedElsewhere: true });
      continue;
    }
    expect({ state, writerOnTheOrderColumn: state in ORDER_COLUMN_WRITERS }).toEqual({
      state,
      writerOnTheOrderColumn: true,
    });
  }
});

it("never puts a case-only or derived state on the order column", () => {
  // `manual_settled` is written by three `order_cases.update` calls and by nothing on an order;
  // `failed` is a payload flag derived from a case or a provider refusal. Both are reachable, and
  // neither is reachable HERE - which is the difference between a fixture and a wish.
  for (const state of ["manual_settled", "failed"]) {
    expect({ state, onTheOrderColumn: (MATRIX as Record<string, { refundStatus?: unknown }>)[state].refundStatus }).toEqual({
      state,
      onTheOrderColumn: undefined,
    });
  }
});

/* ------------------------------------------------------------------------------------------- *
 * The arms that carry no refund at all, and the zero figure.
 *
 * These are the states a buyer meets most often, and the map this file replaces had them; losing
 * them would leave the common case to the browser.
 * ------------------------------------------------------------------------------------------- */

describe("the arms with no refund in them", () => {
  it("prints the cost line and no refund sentence on a paid card order", async () => {
    await open(orderRow());

    FIGURE(TOTAL_MINOR, (minor) => formatEgp(minor / 100));
    // The two sentences a row with no refund must never print: one promises a sweep, the other a debt.
    expect(text()).not.toContain(REFUND_PENDING_SENTENCE);
    expect(text()).not.toContain(HAND_REFUND_OWED_SENTENCE);
    ABSENCE();
  });

  it("prints the cost line and no refund sentence on a cash order, because nothing went through the platform", async () => {
    await open(orderRow({ paymentMethod: "cod", status: "Pending" }));

    FIGURE(TOTAL_MINOR, (minor) => formatEgp(minor / 100));
    expect(text()).not.toContain(REFUND_PENDING_SENTENCE);
    ABSENCE();
  });

  it("says a refund is recorded but unconfirmed when the state carries no figure", async () => {
    // `product-line-totals.ts:224` writes `refundStatus: "refunded"` and writes no figure with it, so
    // this is a row a writer produces: the column says the money is back and nothing on the row says
    // how much came back. The block answers with the unconfirmed sentence rather than the word
    // "Refunded", because a record that cannot price the money has not shown it moved - and a page
    // that printed "Refunded" here would tell a buyer their money is back on the strength of a column
    // the block's own docblock says is a commitment, not a receipt.
    await open(orderRow({ refundStatus: "refunded", refundedMinor: 0, refundSettledMinor: 0 }));

    PRESENCE("cannot confirm it has reached");
    expect(text()).not.toContain("Refunded");
    ABSENCE();
  });
});
