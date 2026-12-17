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
import { render, screen, cleanup } from "@testing-library/react";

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
  partialRefundNote,
  partialRefundSentence,
  refundLineFor,
  refundedAmountUnrecordedSentence,
} from "../../packages/utils/refund-copy";
import { formatDay } from "../../packages/utils/date";
import { PAYMENT_LINE, paymentFiguresOf, paymentLineOf } from "../../packages/utils/payment-copy";
import { refundViewOf } from "../../apps/user-ui/src/shared/refund-status";

const CREATED_AT = "2026-12-01T10:00:00Z";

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

afterEach(cleanup);

it("does not tell a buyer they paid money that came back in full", async () => {
  // The live row: 500.00 EGP refunded and settled, against a 500.00 EGP order.
  route(order({ refundStatus: "refunded", refundSettledMinor: 50000 }));

  render(<OrderPage />);
  await screen.findByTestId("status-block");

  const money = paragraphs("money-block");
  expect(money).toEqual([
    "Order total 500 EGP",
    "Refunded 500 EGP",
    `Refund: ${refundLineFor("refunded", "card", { moneyBack: true })}`,
    DATE_LINE,
  ]);
  // The claim itself, named: "Total Paid" is what a receipt says, and the money is not paid.
  expect(money.join(" ")).not.toContain("Total Paid");
});

it("leaves a part that came back to the partial sentence that already owns it", async () => {
  // The boundary this cut stops at, written down so it is a decision and not an omission. A
  // partial refund is not the ruled shape: the buyer did pay the rest, so the total is true of
  // it, and the page's own partial sentence carries the arithmetic ("150.00 EGP of 500.00 EGP
  // has been refunded"). order-page-partial-refund-line.spec.tsx pins that, and this case keeps
  // the two from drifting: the money block changes for a whole refund and not for a part.
  route(order({ refundStatus: null, refundSettledMinor: 15000 }));

  render(<OrderPage />);
  await screen.findByTestId("status-block");

  expect(paragraphs("money-block")).toEqual([
    "Total Paid 500 EGP",
    `Refund: ${partialRefundSentence("150 EGP", "500 EGP")}`,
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
  expect(money[0]).toBe("Total Paid 500 EGP");
  expect(money).not.toContain("Refunded 150 EGP");
  expect(money).not.toContain("Order total 500 EGP");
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
    "Total Paid 500 EGP",
    `Refund: ${refundLineFor("pending")}`,
    DATE_LINE,
  ]);
});

it("leaves a paid order with no refund alone", async () => {
  route(order({ refundStatus: null, refundSettledMinor: 0 }));

  render(<OrderPage />);
  await screen.findByTestId("status-block");

  expect(paragraphs("money-block")).toEqual(["Total Paid 500 EGP", DATE_LINE]);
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
    "Order total 500 EGP",
    // The third sentence: the column says the refund was issued, and no figure sizes it, so the
    // page says exactly that and points the buyer at their own bank. Not the completion sentence,
    // which would claim a whole nobody can measure, and not the processing one, which would
    // contradict the status word beside it.
    `Refund: ${refundedAmountUnrecordedSentence()}`,
    DATE_LINE,
  ]);
});

it("says whole when the log recorded the refund and the row lags behind it", async () => {
  // The second shape, which the helper could not express until it could set the fold's figure
  // apart from the row's: the log recorded the whole refund, the row's settled figure is still
  // zero, and the resolver - which reads the row alone - says not whole. The block prints the
  // refund the log recorded.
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

  expect(paragraphs("money-block")).toEqual([
    "Order total 500 EGP",
    "Refunded 500 EGP",
    DATE_LINE,
  ]);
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
    "Total Paid 500 EGP",
    `Refund: ${partialRefundSentence("150 EGP", "500 EGP")}`,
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
      "Total Paid 500 EGP",
      `Refund: ${partialRefundSentence("150 EGP", "500 EGP")}`,
      DATE_LINE,
    ]);
  });

  it("cash refund on a card order: the amount prints, the bank sentence does not", async () => {
    route(order({ refundStatus: "refunded", refundSettledMinor: 15000, refundMethod: "cash" }));

    render(<OrderPage />);
    await screen.findByTestId("status-block");

    expect(paragraphs("money-block")).toEqual([
      "Total Paid 500 EGP",
      `Refund: ${partialRefundSentence("150 EGP", "500 EGP")}`,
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

it("promises the rest only when a payment is committed and unpaid", async () => {
  // The promise the row exists for, and the one row state that can make it true: the order's
  // refund state says money is held and not settled. Everything else the page can show - a partial
  // decision whose case is decided, a hand clear on a case still awaiting the seller - is an
  // arithmetic remainder, and the page prints the two figures without promising a third payment.
  route({
    ...cashOrderWithState("Delivered"),
    refundStatus: "manual_pending",
    refundedMinor: 20000,
    refundSettledMinor: 10000,
  });

  render(<OrderPage />);
  await screen.findByTestId("money-block");

  // Both lines on one fixture, because the pair is the defect this row was written for: the cash
  // the buyer still owes and the refund still to come, the same figure in opposite directions.
  // The split moved the direction words to their own case, which left no single fixture holding
  // the two together - so they are held here, on the row that also pins the promise.
  expect(paragraphs("money-block").join(" ")).toContain(
    "You still owe the courier 337.25 EGP in cash",
  );
  const finishing = (screen.getByTestId("refund-finishing").textContent ?? "")
    .replace(/\s+/g, " ")
    .trim();
  // 200.00 committed and 100.00 settled, so 100.00 is the money in flight - not the 337.25 the
  // remainder over the total would give.
  expect(finishing).toBe(
    "We are finishing your refund: 100 EGP of the 200 EGP is still to be paid to you.",
  );
});

describe("the figure the promise prints is the money committed and unpaid", () => {
  // The mixed row: part of the order committed, part of that settled, and a part nobody agreed to
  // refund at all. Every one of these printed the wrong number while the sentence read the
  // remainder over the total, which is why the fixtures have to carry both figures.
  it("prints what is committed and unpaid, not the remainder over the total", async () => {
    route(order({ refundStatus: "pending", refundSettledMinor: 15000, rowRefundedMinor: 30000 }));

    render(<OrderPage />);
    await screen.findByTestId("money-block");

    const finishing = (screen.getByTestId("refund-finishing").textContent ?? "")
      .replace(/\s+/g, " ")
      .trim();
    // 300.00 committed, 150.00 settled. The remainder over the total would have been 350.00.
    expect(finishing).toBe(
      "We are finishing your refund: 150 EGP of the 300 EGP is still to be paid to you.",
    );
  });

  it("prints the whole committed figure when nothing has settled", async () => {
    route(order({ refundStatus: "manual_pending", refundSettledMinor: null as any, rowRefundedMinor: 30000 }));

    render(<OrderPage />);
    await screen.findByTestId("money-block");

    const finishing = (screen.getByTestId("refund-finishing").textContent ?? "")
      .replace(/\s+/g, " ")
      .trim();
    // 300.00 committed and nothing settled, so all 300.00 is in flight. Reading the committed
    // figure as "money already back" gave 200.00 here, understating the payment by 100.00.
    expect(finishing).toBe(
      "We are finishing your refund: 300 EGP is still to be paid to you.",
    );
  });

  it("still prints it when the state says money came back and the settled figure is zero", async () => {
    route(
      order({
        refundStatus: "unverified",
        refundSettledMinor: 0,
        rowRefundedMinor: 30000,
        foldMoneyState: "partly_refunded",
      }),
    );

    render(<OrderPage />);
    await screen.findByTestId("money-block");

    // The arm that suppressed the line here answered "the state says money came back and no figure
    // records how much" - a question about the money that already moved. The promise is about the
    // money that has not moved, so 300.00 committed and nothing settled prints.
    const finishing = (screen.getByTestId("refund-finishing").textContent ?? "")
      .replace(/\s+/g, " ")
      .trim();
    expect(finishing).toBe(
      "We are finishing your refund: 300 EGP is still to be paid to you.",
    );
  });

  it("names the committed refund only when something has settled", async () => {
    // The phrase selection rather than the figure: with nothing settled there is no "rest" of
    // anything the buyer has seen, so the sentence names one number; with something settled the
    // figure is a remainder of the committed refund, so the commitment is named beside it and
    // cannot be read as the rest of the order. Collapsing either branch into the other reds this,
    // and so does dropping the second interpolation.
    route(order({ refundStatus: "manual_pending", refundSettledMinor: 0, rowRefundedMinor: 30000 }));
    render(<OrderPage />);
    await screen.findByTestId("money-block");
    expect((screen.getByTestId("refund-finishing").textContent ?? "").replace(/\s+/g, " ").trim()).toBe(
      "We are finishing your refund: 300 EGP is still to be paid to you.",
    );

    cleanup();
    route(order({ refundStatus: "manual_pending", refundSettledMinor: 15000, rowRefundedMinor: 30000 }));
    render(<OrderPage />);
    await screen.findByTestId("money-block");
    expect((screen.getByTestId("refund-finishing").textContent ?? "").replace(/\s+/g, " ").trim()).toBe(
      "We are finishing your refund: 150 EGP of the 300 EGP is still to be paid to you.",
    );
  });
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
      refundSettledMinor: 50000,
      foldMoneyState: "refund_pending",
      foldRefundedMinor: 50000,
    })
  );

  render(<OrderPage />);
  await screen.findByTestId("status-block");

  const money = paragraphs("money-block");
  expect(money).toContain("Refund owed 500 EGP");
  expect(money.join(" ")).not.toContain("Refunded 500 EGP");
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
  route(order({ refundStatus: "manual_pending", refundSettledMinor: 50000 }));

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

it("does not print Refunded over a refund the sentence says has not come back", async () => {
  // The label used to be chosen by `refundHandPaid`, which knows one window, so every other
  // refundStatus printed "Refunded" four lines above a sentence saying the money had not been
  // confirmed. It is chosen from the row's own status now, from the words the outstanding figure
  // already uses. The headline is not in this: on these rows the fold cannot see the refund at all.
  route(order({ refundStatus: "pending", refundSettledMinor: 50000 }));
  render(<OrderPage />);
  await screen.findByTestId("money-block");
  expect(paragraphs("money-block").join(" ")).not.toContain("Refunded");
  expect(paragraphs("money-block").join(" ")).toContain("Not yet back 500 EGP");
  cleanup();

  route(order({ refundStatus: "unverified", refundSettledMinor: 50000 }));
  render(<OrderPage />);
  await screen.findByTestId("money-block");
  expect(paragraphs("money-block").join(" ")).toContain("Not confirmed back 500 EGP");
  expect(paragraphs("money-block").join(" ")).not.toContain("Refunded");
  cleanup();

  // The window whose sentence admits it may still be with the provider or a person may settle it:
  // the label claims neither, because a label may never be more certain than the sentence under it.
  route(order({ refundStatus: "manual", refundSettledMinor: 50000 }));
  render(<OrderPage />);
  await screen.findByTestId("money-block");
  expect(paragraphs("money-block").join(" ")).toContain("Not confirmed back 500 EGP");
  expect(paragraphs("money-block").join(" ")).not.toContain("Refunded");
  cleanup();

  // And a completed refund still says so, which is what keeps this from being a blanket rename.
  route(order({ refundStatus: "refunded", refundSettledMinor: 50000 }));
  render(<OrderPage />);
  await screen.findByTestId("money-block");
  expect(paragraphs("money-block").join(" ")).toContain("Refunded 500 EGP");
});
