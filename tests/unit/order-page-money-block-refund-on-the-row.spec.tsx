/**
 * @jest-environment jsdom
 */
// The money block on a row whose refund the log never saw.
//
// The order page was captured live on 12 Dec 2026 on order 6b1a6dc03744edfe4feb93e6: a whole
// 500 EGP refund settled on a card order, the refund line reading "It has been issued to your
// payment method", and directly above it "Total Paid 500.00 EGP". One screen, two answers about
// the same money, and the false one read like a receipt.
//
// The cause is that a refund settled on the row - a provider refund, a hand payout, a figure a
// case recorded - never enters the order's event log. The fold therefore still reads `paid`
// with nothing refunded, and the block printed the fold. The refund sentence under the figures
// already read the row; the figures beside it did not.
//
// Every case below is a row the fold cannot see a refund on, so the payload is the one the
// buyer's detail route really sends: `state.moneyState` "paid" with `refundedMinor` 0, and the
// refund recorded in `refundStatus` / `refundSettledMinor`.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

const mockOrderId = "64b7f0f0f0f0f0f0f0f0f0f0";
jest.mock("next/navigation", () => ({
  useParams: () => ({ orderId: mockOrderId }),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => (
    <a href={typeof href === "string" ? href : "#"} {...rest}>
      {children}
    </a>
  ),
}));
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
  toast: { success: jest.fn(), error: jest.fn() },
}));
jest.mock("@packages/utils/currency", () => ({
  toMinorUnits: (value: number) => Math.round(Number(value) * 100),
  formatEgp: (value: number) => `${value} EGP`,
}));

const getMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: jest.fn(), put: jest.fn() },
}));

import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";
import {
  PART_REFUND_STATE_SENTENCE,
  REFUND_PENDING_SENTENCE,
  partialRefundNote,
  refundLineFor,
  refundedAmountUnrecordedSentence,
} from "../../packages/utils/refund-copy";
import { formatDay } from "../../packages/utils/date";
import { PAYMENT_LINE, paymentFiguresOf, paymentLineOf } from "../../packages/utils/payment-copy";
import { refundViewOf } from "../../apps/user-ui/src/shared/refund-status";

const CREATED_AT = "2026-12-01T10:00:00Z";
// How the buyer paid: the block prints it on the cost line now, on every state (row B), so it no
// longer leads the list as a paragraph of its own.
const COST_LINE = (method = "Credit Card", label = "Total Paid:") => `${label} 500 EGP (${method})`;

/**
 * A placed, paid order whose log holds `payment_settled` alone: the fold the buyer's route
 * folds out of it says the shop has the money and nothing has gone back, whatever the row's
 * own refund columns say.
 */
const order = (row: {
  refundStatus: string | null;
  refundSettledMinor: number;
  /** The fold's own refund figure, when the log recorded one and the row lags behind it. */
  foldRefundedMinor?: number;
  /** The fold's money state, when the log recorded the refund the row has not caught up with. */
  foldMoneyState?: string;
  /** How the money went back, when the row says. Absent means the card wording. */
  refundMethod?: "card" | "cash";
  /** The row's own committed figure, which is what a promise of further money is measured from. */
  rowRefundedMinor?: number;
}) => ({
  id: mockOrderId,
  status: "Paid",
  deliveryStatus: "Placed",
  paymentMethod: "Credit Card",
  total: 500,
  refundStatus: row.refundStatus,
  refundSettledMinor: row.refundSettledMinor,
  ...(row.rowRefundedMinor === undefined ? {} : { refundedMinor: row.rowRefundedMinor }),
  ...(row.refundMethod ? { refundMethod: row.refundMethod } : {}),
  items: [],
  createdAt: CREATED_AT,
  state: {
    status: "Paid",
    deliveryStatus: "Placed",
    moneyState: row.foldMoneyState ?? "paid",
    headline: row.foldMoneyState === "refunded" ? "refunded" : "placed",
    paymentTerms: "prepaid",
    problemOpen: false,
    problemResolved: false,
    caseOpen: false,
    refundedMinor: row.foldRefundedMinor ?? 0,
    unknownKinds: [],
  },
});

const route = (payload: any) =>
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) {
      throw Object.assign(new Error("no case"), { response: { status: 404 } });
    }
    if (String(url).includes("/help-request/")) {
      return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    }
    return { data: { order: payload } };
  });

/** Every paragraph of a block, whitespace collapsed the way the browser renders it. */
const paragraphs = (testId: string): string[] =>
  Array.from(screen.getByTestId(testId).querySelectorAll("p")).map((p) =>
    (p.textContent ?? "").replace(/\s+/g, " ").trim(),
  );

const DATE_LINE = `Date : ${formatDay(CREATED_AT)}`;

/** The partial sentence the block prints: the view's state form, which names no figure. */
const partialRefundStateLine = () => PART_REFUND_STATE_SENTENCE;

afterEach(cleanup);

it("does not tell a buyer they paid money that came back in full", async () => {
  // The live row: 500.00 EGP refunded and settled, against a 500.00 EGP order.
  route(order({ refundStatus: "refunded", refundSettledMinor: 50000 }));

  render(<OrderPage />);
  await screen.findByTestId("status-block");

  const money = paragraphs("money-block");
  expect(money).toEqual([
    COST_LINE(),
    "Refunded 500 EGP",
    `Refund: ${refundLineFor("refunded", "card", { moneyBack: true })}`,
    DATE_LINE,
  ]);
  // This case used to assert that "Total Paid" is absent - the old block kept its own version of
  // the label question and answered "Order total" the moment money came back. `orderTotalLabel`
  // answers the other way from the same fact, and #2125 moved the question into the module: a
  // refund is proof the order took money, so the cost line reads "Total Paid:" whatever the status
  // says now, and the line under it says how much of it came back. Two facts, one screen, and
  // neither is a claim that the money is still with the shop.
  expect(money[0]).toBe(COST_LINE());
  expect(money).toContain("Refunded 500 EGP");
});

it("prints what came back on a part, and leaves the arithmetic sentence to the page", async () => {
  // This case used to be the boundary the block stopped at: on a part refund it printed the total
  // and the sentence, and no figure of its own. That boundary is gone - the block prints the money
  // that moved and the money that has not, on a part as on a whole - so what it pins now is the
  // split: the figures are the block's, the sentence and the statement window are the page's, and
  // the same two numbers do not appear in both places.
  route(order({ refundStatus: null, refundSettledMinor: 15000 }));

  render(<OrderPage />);
  await screen.findByTestId("status-block");

  expect(paragraphs("money-block")).toEqual([
    COST_LINE(),
    "Refunded 150 EGP",
    // No remainder line: this row records no obligation to return the rest of the order, and the
    // block prints the remainder only for a debt the row records.
    `Refund: ${partialRefundStateLine()}`,
    partialRefundNote,
    DATE_LINE,
  ]);
});

it("keeps Total Paid when the status and the settled figure disagree about a part", async () => {
  // The two inputs to the block are the refund state and the settled figure, and they can
  // disagree: here the row's status still says the whole refund settled while the figure that
  // actually moved is 150.00 of 500.00. The figure wins, because it is the one that says how
  // much came back - so the block stays on the partial side and does not take the buyer's
  // "Total Paid" away from an order they paid the rest of.
  route(order({ refundStatus: "refunded", refundSettledMinor: 15000 }));

  render(<OrderPage />);
  await screen.findByTestId("status-block");

  const money = paragraphs("money-block");
  // The cost line carries the method and reads "Total Paid:", because the order did take money and
  // the buyer paid the rest of it. The figure this case is about is the one under it: the settled
  // 150.00 prints as returned, because the figure that moved outranks the status word - and the
  // remainder prints under the word that promises nothing, since this row records no obligation.
  expect(money).toContain(COST_LINE());
  expect(money).toContain("Refunded 150 EGP");
  expect(money.some((line) => line.startsWith("Still with the shop"))).toBe(false);
  expect(money.some((line) => line.startsWith("Order total"))).toBe(false);
});

it("silences the paid sentence on the same rule the figures use", () => {
  // The sentence layer and the figure layer judge one input. A status that says the whole
  // refund settled over a figure that is only part of the order is not a whole: the sentence
  // stays, because the buyer did pay the rest. This is the assertion that would have caught the
  // two layers judging it differently.
  const state = { moneyState: "paid" as const, headline: "placed" as const, paymentTerms: "prepaid" as const };

  expect(
    paymentLineOf({ ...state, delivery: "not_arrived" }, {
      refundView: { kind: "status", status: "refunded" },
      settledMinor: 15000,
      totalMajor: 500,
    })
  ).toBe(PAYMENT_LINE.paidInProgress);

  expect(
    paymentLineOf({ ...state, delivery: "not_arrived" }, {
      refundView: { kind: "status", status: "refunded" },
      settledMinor: 50000,
      totalMajor: 500,
    })
  ).toBeNull();
});

it("still says Total Paid while the refund has not come back", async () => {
  // The guard on the other side: a refund the provider has not settled leaves the money with
  // the shop, so the buyer did pay and the figure is theirs. Only a refund that came back
  // takes the claim away.
  route(order({ refundStatus: "pending", refundSettledMinor: 0 }));

  render(<OrderPage />);
  await screen.findByTestId("status-block");

  // No outstanding figure here: that label is chosen from the fold's money state, and this
  // row's fold says `paid`. What this case pins is the claim itself, which stays while the
  // money has not moved.
  expect(paragraphs("money-block")).toEqual([
    COST_LINE(),
    `Refund: ${refundLineFor("pending")}`,
    DATE_LINE,
  ]);
});

it("leaves a paid order with no refund alone", async () => {
  route(order({ refundStatus: null, refundSettledMinor: 0 }));

  render(<OrderPage />);
  await screen.findByTestId("status-block");

  expect(paragraphs("money-block")).toEqual([COST_LINE(), DATE_LINE]);
});

// The two callers of `settledReachesTotal` still differ either side of it, deliberately: the
// block reads the larger of the fold's figure and the row's and answers "whole" when no figure
// was sent, and the resolver reads the row's figure alone and refuses to claim a whole nobody
// stated. A comment saying so is a note; these two cases are the pin, one per direction, and
// they red when somebody changes one side of it.
describe("the block and the refund resolver differ where a figure is missing", () => {
  it("no settled figure sent: the block says whole, the resolver does not", () => {
    const row = { status: "Paid", paymentMethod: "Credit Card", total: 500, refundStatus: "refunded" };
    expect(refundViewOf(row).kind).toBe("status");

    const figures = paymentFiguresOf({
      state: { moneyState: "paid", refundedMinor: 0 },
      totalMajor: 500,
      moneyArrived: true,
      refundView: { kind: "status", status: "refunded" },
      settledMinor: 0,
    });
    expect(figures.map((f) => f.label)).toEqual(["Order total"]);
  });

  it("the fold recorded the refund and the row did not: the block says whole, the resolver does not", () => {
    const row = { status: "Paid", paymentMethod: "Credit Card", total: 500, refundStatus: "refunded", refundSettledMinor: 0 };
    expect(refundViewOf(row).kind).toBe("status");

    const figures = paymentFiguresOf({
      state: { moneyState: "refunded", refundedMinor: 50000 },
      totalMajor: 500,
      moneyArrived: true,
      refundView: { kind: "status", status: "refunded" },
      settledMinor: 0,
    });
    expect(figures.map((f) => f.label)).toEqual(["Order total", "Refunded"]);
  });
});

it("says whole when the status does, even with no settled figure sent", async () => {
  // The first of the two shapes where the block and the resolver deliberately differ: the row's
  // status says the whole refund settled and no settled figure was ever sent, so the status is
  // the only evidence the block has. It does not invent a figure for it.
  route(order({ refundStatus: "refunded", refundSettledMinor: 0 }));

  render(<OrderPage />);
  await screen.findByTestId("status-block");

  expect(paragraphs("money-block")).toEqual([
    COST_LINE(),
    // The third sentence: the column says the refund was issued, and no figure sizes it, so the
    // page says exactly that and points the buyer at their own bank. Not the completion sentence,
    // which would claim a whole nobody can measure, and not the processing one, which would
    // contradict the status word beside it.
    `Refund: ${refundedAmountUnrecordedSentence()}`,
    DATE_LINE,
  ]);
});

it("prints no figure for a refund the log recorded and the row has not", async () => {
  // THE LIMIT, PINNED. The log recorded the whole refund and the row's settled column is still
  // zero. The block reads the row's own figures and never the projection, so it prints no refund
  // figure at all here: a block that reached for the fold would make the page right while leaving
  // the writer that failed to stamp the column wrong and invisible. The sentence beside it still
  // says what the state says, in the state's own words.
  //
  // This case used to assert "Refunded 500 EGP" on this row, which was the old block reading the
  // fold's figure - the exact reach this limit exists to stop. If a production row is ever in this
  // shape, the fix is the writer, not this block.
  route(
    order({
      refundStatus: "refunded",
      refundSettledMinor: 0,
      foldMoneyState: "refunded",
      foldRefundedMinor: 50000,
    })
  );

  render(<OrderPage />);
  await screen.findByTestId("status-block");

  expect(paragraphs("money-block")).toEqual([COST_LINE(), DATE_LINE]);
  expect(paragraphs("money-block").some((line) => line.startsWith("Refunded "))).toBe(false);
  // And the absence is honest: the status block still tells the buyer what the log says happened.
  expect(screen.getByTestId("status-block").textContent ?? "").not.toBe("");
});

it("says a part came back when the status says refunded over a settled figure short of the total", async () => {
  // The row the live drive found after this cut landed: the money block labelled its figure
  // from the settled amount (a part, so "Total Paid" stayed) while the refund sentence was
  // chosen from the status alone ("refunded", so it said the refund had been issued). Two
  // inputs, two answers, one block, and the buyer could not tell whether 150 or 500 left the
  // shop. The sentence now reads the same figure the label does, so a row is a part in both.
  route(order({ refundStatus: "refunded", refundSettledMinor: 15000 }));

  render(<OrderPage />);
  await screen.findByTestId("status-block");

  expect(paragraphs("money-block")).toEqual([
    COST_LINE(),
    "Refunded 150 EGP",
    `Refund: ${partialRefundStateLine()}`,
    partialRefundNote,
    DATE_LINE,
  ]);
});

// A hand payout is not a statement. The waiting-time line under a partial sentence promises a
// window "in your bank or wallet", and cash in hand - or a settle by our team rather than
// through the provider - never shows on one. Three times this afternoon a route-blind note
// produced a false promise, so both routes are pinned here rather than reasoned about.
describe("a partial that came back by hand carries no statement window", () => {
  it("manual settle: the amount prints, the bank sentence does not", async () => {
    route(order({ refundStatus: "manual_settled", refundSettledMinor: 15000 }));

    render(<OrderPage />);
    await screen.findByTestId("status-block");

    expect(paragraphs("money-block")).toEqual([
      COST_LINE(),
      "Refunded 150 EGP",
      `Refund: ${partialRefundStateLine()}`,
      DATE_LINE,
    ]);
  });

  it("cash refund on a card order: the amount prints, the bank sentence does not", async () => {
    route(order({ refundStatus: "refunded", refundSettledMinor: 15000, refundMethod: "cash" }));

    render(<OrderPage />);
    await screen.findByTestId("status-block");

    expect(paragraphs("money-block")).toEqual([
      COST_LINE(),
      "Refunded 150 EGP",
      `Refund: ${partialRefundStateLine()}`,
      DATE_LINE,
    ]);
  });

  it("carries no note on a cash refund that has no status at all", () => {
    // The pre-existing no-status arm (partialRefundOf) has its own cash guard, and until this
    // case nothing red it: eleven specs import the view and not one drove a cash refund through
    // that arm. It is a copy guard rather than a money one - the failure it prevents is a bank
    // window promised on cash in hand - which is exactly the kind of line a tidy pass deletes
    // when nothing holds it.
    const view = refundViewOf({
      status: "Paid",
      paymentMethod: "Credit Card",
      total: 500,
      refundStatus: null,
      refundSettledMinor: 15000,
      refundMethod: "cash",
    });
    expect(view.kind).toBe("partial");
    expect(view.kind === "partial" && view.note).toBeNull();
  });

  it("and the view itself carries no note for either route", () => {
    const manual = refundViewOf({ status: "Paid", paymentMethod: "Credit Card", total: 500, refundStatus: "manual_settled", refundSettledMinor: 15000 });
    const cash = refundViewOf({ status: "Paid", paymentMethod: "Credit Card", total: 500, refundStatus: "refunded", refundSettledMinor: 15000, refundMethod: "cash" });
    expect(manual.kind === "partial" && manual.note).toBeNull();
    expect(cash.kind === "partial" && cash.note).toBeNull();
    // The card route keeps it, so the guard is the route and not the kind. The kind is pinned
    // first: `card.kind === "partial" && card.note` alone would read false, not null, if the
    // row stopped being a partial view at all.
    const card = refundViewOf({ status: "Paid", paymentMethod: "Credit Card", total: 500, refundStatus: "refunded", refundSettledMinor: 15000 });
    expect(card.kind).toBe("partial");
    expect(card.kind === "partial" && card.note).not.toBeNull();
  });
});

// A cash-on-delivery order, in the two shapes the block can meet it in: with a folded state to
// speak for the money, and without one. The total is deliberately not a round number, because a
// case that asserts a wildcard around the amount passes just as well against a hardcoded figure.
const CASH_TOTAL = 437.25;

const cashOrderWithoutState = (deliveryStatus: string | null) => ({
  id: mockOrderId,
  status: "Pending",
  deliveryStatus,
  paymentMethod: "Cash on Delivery",
  total: CASH_TOTAL,
  refundStatus: null,
  refundSettledMinor: 0,
  items: [],
  createdAt: CREATED_AT,
  state: null,
});

const cashOrderWithState = (deliveryStatus: string | null) => ({
  ...cashOrderWithoutState(deliveryStatus),
  state: {
    status: "Pending",
    deliveryStatus,
    moneyState: "unpaid",
    headline: "placed",
    paymentTerms: "cod",
    problemOpen: false,
    problemResolved: false,
    caseOpen: false,
    refundedMinor: 0,
    unknownKinds: [],
  },
});

it("tells a cash buyer the exact figure while the parcel is still coming", async () => {
  // The no-state arm. The exact string, so a hardcoded "250.00 EGP" or a dropped formatter reds
  // here rather than reading as a pass against a wildcard.
  route(cashOrderWithoutState("Ordered"));

  render(<OrderPage />);
  await screen.findByTestId("money-block");

  expect(paragraphs("money-block")).toContain("You'll pay the courier 437.25 EGP when it arrives.");
});

it("says the cash was not recorded as collected when the parcel has already arrived", async () => {
  // The same arm, one column different: the page reads `deliveryStatus === "Delivered"` itself,
  // so replacing that expression with a fixed "not_arrived" has to red this case.
  route(cashOrderWithoutState("Delivered"));

  render(<OrderPage />);
  await screen.findByTestId("money-block");

  expect(paragraphs("money-block")).toContain(
    "You still owe the courier 437.25 EGP in cash: the payment has not been recorded as collected.",
  );
});

it("says the cash was not collected on a delivered cash order that has a log", async () => {
  // The arm with a state, pinned for the same shape as the no-state arm above: a cash order is
  // `unpaid` until the receipt is confirmed, so a delivered one reaches the cod branch and gets
  // the not-collected sentence. This is why the log arm needs no change for the cut that follows:
  // it never had the Pending gate, and hoisting its cod branch above the unpaid arm would print
  // "not recorded as collected" on a cash order whose receipt WAS confirmed.
  route(cashOrderWithState("Delivered"));

  render(<OrderPage />);
  await screen.findByTestId("money-block");

  // The arm with a state prints it as the payment line, so the paragraph carries the label.
  expect(paragraphs("money-block")).toContain(
    "Payment You still owe the courier 437.25 EGP in cash: the payment has not been recorded as collected.",
  );
});

it("says the cash is owed on a delivered cash order whose status word is not Pending", async () => {
  // The shape found on a live stack: the status column carries a delivery word, so a gate on
  // `status === "Pending"` dropped the line entirely and the buyer saw a delivered parcel, a
  // cash payment method and a total with nothing saying the cash was still owed. The gate reads
  // the record now, so the status word cannot silence it.
  route({ ...cashOrderWithoutState("Delivered"), status: "Delivered" });

  render(<OrderPage />);
  await screen.findByTestId("money-block");

  expect(paragraphs("money-block")).toContain(
    "You still owe the courier 437.25 EGP in cash: the payment has not been recorded as collected.",
  );
});

it("puts the same figure on both lines and says which way each one points", async () => {
  // The state this row exists for: a partly settled cash order, where the block says what the
  // buyer still has to hand the courier and the refund line under it says what is still coming
  // back, and both are the total less what settled - the same figure twice, in opposite
  // directions. It read "437.25 EGP has not been recorded as collected" above "437.25 EGP has not
  // come back yet" with nothing saying whose money each one is. The direction words are the fix,
  // so they are what this case holds: reverting either sentence reds it.
  // A cash order whose refund is partly settled while its payment record still reads unpaid -
  // the fold never saw the refund, which is the whole reason the two lines can appear together.
  route({
    ...cashOrderWithState("Delivered"),
    refundStatus: "refunded",
    refundedMinor: 20000,
    refundSettledMinor: 10000,
  });

  render(<OrderPage />);
  await screen.findByTestId("money-block");

  expect(paragraphs("money-block").join(" ")).toContain(
    "You still owe the courier 337.25 EGP in cash",
  );
  // The direction words are this case's subject. The finishing line that used to be asserted here
  // is now its own case, because a row in this state - the refund settled short of the total, the
  // refundStatus saying refunded and nothing committed and unpaid - is a row the sentence must NOT
  // appear on, and holding that assertion here would have made this case the only pin on a promise
  // it was never written for.
  expect(screen.queryByTestId("refund-finishing")).toBeNull();
});

it("keeps the pending caution, and claims nothing on money nobody has confirmed", async () => {
  // A `pending` row with a settled figure is exactly the shape this page may not turn into a
  // completion claim. `refundSettledMinor` is the only refund figure the buyer's detail route sends
  // (orders.ts ORDER_BUYER_REFUND_VIEW), and a settled figure beside a state that has not confirmed
  // the money is a caution, not a receipt: "150 EGP of this order has been refunded to your payment
  // method" beside a block that still says the money is not back is two surfaces disagreeing about
  // one payment inside one block.
  route({ ...cashOrderWithState("Delivered"), refundStatus: "pending", refundSettledMinor: 15000 });

  render(<OrderPage />);
  await screen.findByTestId("money-block");

  // The cash line stays on this fixture, because the two directions on one row are what the page
  // has to keep apart: cash the buyer still owes, and money the shop has already returned.
  expect(paragraphs("money-block").join(" ")).toContain(
    "You still owe the courier 287.25 EGP in cash",
  );
  // No completion claim stands in its place. On this row the refund resolver is silent by design -
  // it is a cash order, and nothing about a refund went through the platform - so what the block
  // must NOT do is speak for it: the cash line is the only money sentence on the row.
  const whole = (screen.getByTestId("money-block").textContent ?? "").replace(/\s+/g, " ");
  expect(screen.queryByTestId("refund-finishing")).toBeNull();
  expect(whole).not.toContain("has been refunded to your payment method");
});

it("prints the pending caution, and neither the settled figure nor a remainder", async () => {
  // 500.00 order, 150.00 settled, state pending. Neither number belongs in prose here: the settled
  // figure would be a completion claim on unconfirmed money, and the remainder over the total
  // (350.00) is a figure this payload does not carry - the number the old wording was written to
  // avoid. What prints is the caution.
  route(order({ refundStatus: "pending", refundSettledMinor: 15000 }));

  render(<OrderPage />);
  await screen.findByTestId("money-block");

  const whole = (screen.getByTestId("money-block").textContent ?? "").replace(/\s+/g, " ");
  expect(whole).toContain(REFUND_PENDING_SENTENCE);
  expect(screen.queryByTestId("refund-finishing")).toBeNull();
  expect(whole).not.toContain("150 EGP of this order has been refunded");
  expect(whole).not.toContain("350");
});

it("says nothing when the refund is committed and nothing has settled", async () => {
  // The row the buyer's route really sends for a decided-but-unpaid refund: the state says money
  // is in flight and the settled figure is zero, with the commitment withheld. There is no amount
  // to report, so there is no sentence - a zero here would read as "nothing more is coming", a
  // claim about the remainder this page has no right to make.
  route(order({ refundStatus: "manual_pending", refundSettledMinor: 0, rowRefundedMinor: 30000 }));

  render(<OrderPage />);
  await screen.findByTestId("money-block");

  expect(screen.queryByTestId("refund-finishing")).toBeNull();
});

it("keeps the hand-payout sentence and does not claim the payment method", async () => {
  // The row that made this line stand down: a hand payout in flight with money on the row. The
  // money did not come back through the payment method - a person pays it - so the amount sentence
  // would be false beside "The money is still owed to you". The hand sentence keeps the row and
  // this line stays absent.
  route(order({ refundStatus: "manual_pending", refundSettledMinor: 15000 }));

  render(<OrderPage />);
  await screen.findByTestId("money-block");

  expect(screen.queryByTestId("refund-finishing")).toBeNull();
  // The row is not left silent: the refund arm's own sentence already carries the amount, the
  // remainder and the fact that a person pays it, which is more than this line could say.
  const whole = (screen.getByTestId("money-block").textContent ?? "").replace(/\s+/g, " ");
  expect(whole).not.toContain("has been refunded to your payment method");
  expect(whole).toContain("our team pays these back by hand");
});

it("says nothing once the refund has completed", async () => {
  // Settled money on a refund the state calls finished is the refund line's subject, not this
  // one's: the line exists for money still moving, and two sentences about the same completed
  // refund would be the page answering its own question twice.
  route(order({ refundStatus: "refunded", refundSettledMinor: 10000 }));

  render(<OrderPage />);
  await screen.findByTestId("money-block");

  expect(screen.queryByTestId("refund-finishing")).toBeNull();
});

it("says nothing about cash owed on a cash order that is already Paid with no timestamp", async () => {
  // The row the money reviewer refused on: cash, no log, `status: Paid`, and no
  // `deliveryConfirmedAt`. The column and its writers arrived together in #209 and there is no
  // backfill, so a cash order paid before that date is Paid with the timestamp null - and a
  // pre-chain row has no log, so it lands on this arm. Without the Paid guard it printed "not
  // recorded as collected" directly under "Total Paid": one screen, two voices, the false one
  // new.
  route({ ...cashOrderWithoutState("Delivered"), status: "Paid" });

  render(<OrderPage />);
  await screen.findByTestId("money-block");

  const said = paragraphs("money-block").join(" ");
  expect(said).not.toMatch(/cash payment has not been recorded as collected/);
  expect(said).not.toMatch(/You'll pay/);
});

it("says nothing about cash owed once the receipt is confirmed", async () => {
  // `deliveryConfirmedAt` is the column all three writers of `status: Paid` on a cash order set,
  // so it is the record that the cash was accounted for. A sentence saying it was not collected
  // over that row would be false.
  route({
    ...cashOrderWithoutState("Delivered"),
    status: "Paid",
    deliveryConfirmedAt: "2026-12-12T10:00:00.000Z",
  });

  render(<OrderPage />);
  await screen.findByTestId("money-block");

  const said = paragraphs("money-block").join(" ");
  expect(said).not.toMatch(/cash payment has not been recorded as collected/);
  expect(said).not.toMatch(/You'll pay/);
});

it("claims nothing about arrival on the arm with a state, when no event says where the parcel is", async () => {
  // The arm with a folded state maps a null deliveryStatus to `unknown`, and unknown takes the
  // sentence that claims nothing about the parcel. Flipping that mapping to "not_arrived" would
  // print the courier promise on an order nobody can say has not arrived, and reds this case.
  route(cashOrderWithState(null));

  render(<OrderPage />);
  await screen.findByTestId("money-block");

  // The block prefixes the sentence with its own label, so the assertion names the line whole.
  // `unknown` has its own sentence: it names the figure and the term and says nothing about the
  // parcel, which is neither the courier promise nor "not recorded as collected".
  expect(paragraphs("money-block")).toContain(
    "Payment You'll pay 437.25 EGP in cash on delivery.",
  );
  expect(paragraphs("money-block").join(" ")).not.toContain("when it arrives");
  expect(paragraphs("money-block").join(" ")).not.toContain("not been recorded as collected");
});

it("prints both when the headline carries no code, because not comparable is not a match", async () => {
  // A headline the server sent has no code, so the page cannot tell whether the block's sentence
  // is the same statement. Dropping one on a guess would be a missing sentence, which reads as
  // fine; printing both is the only answer that cannot hide one.
  route({
    ...cashOrderWithState("Ordered"),
    orderHeadline: { label: "Order placed", sentence: "You pay when it arrives." },
  });

  render(<OrderPage />);
  await screen.findByTestId("money-block");

  expect(paragraphs("money-block")).toContain("Payment You'll pay the courier 437.25 EGP when it arrives.");
  expect(screen.getByTestId("order-headline-sentence").textContent).toContain("You pay when it arrives.");
});

it("names the net of a settled refund, not the order's gross", async () => {
  // 437.25 major against 12345 minor settled: 313.80 is what the courier collects. Passing zero
  // here - the shape a page that reached for the wrong column would have - reds this case.
  route({ ...cashOrderWithoutState("Ordered"), refundSettledMinor: 12345 });

  render(<OrderPage />);
  await screen.findByTestId("money-block");

  // The exact figure string is pinned at the selector, where formatting is decided; here the
  // assertion is that the page hands over the settled column at all, which is what makes the
  // difference between 313.8 and 437.25 visible.
  expect(paragraphs("money-block").join(" ")).toMatch(/pay the courier 313\.8/);
  expect(paragraphs("money-block").join(" ")).not.toContain("437.25 EGP when it arrives");
});

it("prints no cash line when a settled refund covers the whole order", async () => {
  // Nothing left to collect is no sentence, not a sentence naming zero and not a negative one.
  route({ ...cashOrderWithoutState("Ordered"), refundSettledMinor: 43725 });

  render(<OrderPage />);
  await screen.findByTestId("money-block");

  expect(paragraphs("money-block").join(" ")).not.toContain("pay the courier");
  expect(paragraphs("money-block").join(" ")).not.toContain("cash payment");
});

it("claims nothing about arrival on the page's own arm when no event says where the parcel is", async () => {
  // The arm gated on status "Pending" reads the same column, and a null there is "no event says".
  // Both sentences are true of a pending order, which is why a hardcoded not_arrived survived
  // until this case existed - but the arm still must not make a claim about a parcel it cannot see.
  route(cashOrderWithoutState(null));

  render(<OrderPage />);
  await screen.findByTestId("money-block");

  expect(paragraphs("money-block")).toContain("You'll pay 437.25 EGP in cash on delivery.");
  expect(paragraphs("money-block").join(" ")).not.toContain("when it arrives");
});

// Owed is not returned. On a manual_pending hand refund the sentence above the figures says the money
// is still owed, and the block four lines under it used to print the same figure as "Refunded 500.00
// EGP" - a buyer skims the label and reads the paragraph second, so the label was the more
// load-bearing of the two. The window is the one #1904/#1905 use, read off `refundStatus`.
it("prints the figure as owed, not as returned, while a hand refund is still owed", async () => {
  route(
    order({
      refundStatus: "manual_pending",
      // 500.00 committed and 200.00 handed over: 300.00 is what a person still has to pay. The row
      // needs a commitment above the settled figure, or there is nothing left owed to label.
      rowRefundedMinor: 50000,
      refundSettledMinor: 20000,
      foldMoneyState: "refund_pending",
      foldRefundedMinor: 50000,
    })
  );

  render(<OrderPage />);
  await screen.findByTestId("status-block");

  const money = paragraphs("money-block");
  expect(money).toContain("Refund owed 300 EGP");
  expect(money.join(" ")).not.toContain("Refunded 300 EGP");
  // And the sentence that makes the label necessary is still on the page.
  expect(screen.getByText(/The money is still owed to you/)).toBeTruthy();
});

it("still prints the figure as returned once the money has gone back", async () => {
  route(order({ refundStatus: "manual_settled", refundSettledMinor: 50000 }));

  render(<OrderPage />);
  await screen.findByTestId("status-block");

  const money = paragraphs("money-block");
  expect(money).toContain("Refunded 500 EGP");
  expect(money.join(" ")).not.toContain("Refund owed");
});

// The fold disagrees with the row: `manual_pending` on the row, a settled figure at the total, and a log
// that still reads paid. Before the window reached the sentence, this block printed "Refund owed 500
// EGP" over "The refund is complete: it has gone back to your payment method" - two lines four pixels
// apart saying opposite things, which is the defect #1876 removed from the sentence and this cut put
// back one line over. The sentence and the figure now take the same window.
it("says the money is still owed over an owed figure when the row and the fold disagree", async () => {
  // The fold says the refund completed and the row says a person still owes 300.00 of it: the
  // disagreement this case is about. The figure is the commitment less what settled, and the
  // sentence and the figure both take the row's window.
  // The log still reads paid while the row says a hand payout owes the whole commitment: the
  // disagreement this case is about. Nothing has been handed over, so the whole 500.00 is owed and
  // the block prints it under the owed label.
  route(order({
    refundStatus: "manual_pending",
    rowRefundedMinor: 50000,
    refundSettledMinor: 0,
  }));

  render(<OrderPage />);
  await screen.findByTestId("status-block");

  const money = paragraphs("money-block");
  expect(money).toContain("Refund owed 500 EGP");
  expect(money.join(" ")).not.toContain("Refunded 500 EGP");
  // The sentence under it, and the completed claim it must not make.
  expect(screen.getByText(/The money is still owed to you/)).toBeTruthy();
  expect(screen.queryByText(/has gone back to your payment method/)).toBeNull();
  expect(screen.queryByText(/The refund is complete/)).toBeNull();
});

// --- The case's own refund state, which the guards did not read -----------------------------
//
// `refundInFlight` is true when the ORDER's status or the CASE's is one of the four, and the page
// fetches the case only for cash orders - so on the one path where a case exists, the case is the
// only place the hand state lives. Both guards read `order?.refundStatus` alone, so the sentence
// printed on a COD order whose case said the payout was still owed: a payment method that order
// never had, and a completion claim on money the case says has not gone back.
const routeWithCase = (payload: any, caseRefundStatus: string) =>
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) return { data: { case: { refundStatus: caseRefundStatus } } };
    if (String(url).includes("/help-request/")) return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    return { data: { order: payload } };
  });

/**
 * The page fetches the case after it renders the order, and these guards read the case. Asserting
 * before that answer lands would pass whatever the page did with it - the case's own sentence in the
 * money block is the proof it has been applied.
 */
const caseRowApplied = async () => {
  await screen.findByTestId("money-block");
  await waitFor(() => expect(screen.getByTestId("money-block").textContent ?? "").toContain("Refund:"));
};

const CASH_SETTLED_200 = () => ({
  ...cashOrderWithState("Delivered"),
  refundStatus: null,
  refundSettledMinor: 20000,
});

it("does not claim the payment method on a cash order whose case records a hand payout", async () => {
  // The ordinary row, and it needs no contradiction to reach: a COD order, a case that says a
  // person is paying part of it back by hand, part of it settled.
  routeWithCase(CASH_SETTLED_200(), "manual_pending");

  render(<OrderPage />);
  await caseRowApplied();

  const whole = (screen.getByTestId("money-block").textContent ?? "").replace(/\s+/g, " ");
  expect(screen.queryByTestId("refund-finishing")).toBeNull();
  expect(whole).not.toContain("has been refunded to your payment method");
});

it("does not claim it when the order says settled and the case says the payout is still owed", async () => {
  routeWithCase({ ...CASH_SETTLED_200(), refundStatus: "manual_settled" }, "manual_pending");

  render(<OrderPage />);
  await caseRowApplied();

  const whole = (screen.getByTestId("money-block").textContent ?? "").replace(/\s+/g, " ");
  expect(screen.queryByTestId("refund-finishing")).toBeNull();
  expect(whole).not.toContain("has been refunded to your payment method");
});

it("does not claim it when the order says refunded and the case says the payout is still owed", async () => {
  routeWithCase({ ...CASH_SETTLED_200(), refundStatus: "refunded" }, "manual_pending");

  render(<OrderPage />);
  await caseRowApplied();

  const whole = (screen.getByTestId("money-block").textContent ?? "").replace(/\s+/g, " ");
  expect(screen.queryByTestId("refund-finishing")).toBeNull();
  expect(whole).not.toContain("has been refunded to your payment method");
});

it("prints the hand sentence and no recorded figure on a card row the case has taken over", async () => {
  // The row the fourth input exists for, driven through the page rather than through the module: the
  // order's own column was closed out as refunded when the case took the money over, the case says a
  // person still owes it, and the recorded figure is a settlement of the order rather than of the
  // buyer's money. The block must print the case's sentence and **no** "Refunded" figure - the figure
  // beside that sentence is the contradiction this whole family of rows is about.
  //
  // It also pins the fetch: before the gate was widened, the page did not ask for the case on a card
  // order that carried a status, so `caseRefundStatus` was null on exactly this row and the rule
  // downstream never saw it. This case reds if that gate goes back to asking the wrong question.
  route({
    ...order({ refundStatus: "refunded", refundSettledMinor: 50000, rowRefundedMinor: 50000 }),
    orderSupport: {
      action: "view_case",
      caseState: "open",
      caseRefundStatus: "manual_pending",
      closesAt: null,
      refundLimitAt: null,
      sellerNotifiedAt: null,
      caseUnlockedAt: null,
      reportedAt: null,
    },
  });

  getMock.mockClear();
  render(<OrderPage />);
  await caseRowApplied();

  // The proof it came through the payload: the page never asked the case route for anything, because
  // the support read already carried the state. A second request here would be a case document behind
  // a rate limiter on every refunded card order, for one field of it.
  expect(getMock.mock.calls.some(([url]: any) => String(url).includes("/cases/"))).toBe(false);

  const whole = (screen.getByTestId("money-block").textContent ?? "").replace(/\s+/g, " ");
  expect(whole).not.toContain("Refunded 500");
  expect(whole).not.toContain("Refund owed");
  expect(whole).not.toContain("The refund is complete");
  expect(whole).toContain(COST_LINE());
});

it("does not claim it when the case says the provider could not be read", async () => {
  routeWithCase(CASH_SETTLED_200(), "unverified");

  render(<OrderPage />);
  await caseRowApplied();

  const whole = (screen.getByTestId("money-block").textContent ?? "").replace(/\s+/g, " ");
  expect(screen.queryByTestId("refund-finishing")).toBeNull();
  expect(whole).not.toContain("has been refunded to your payment method");
});
