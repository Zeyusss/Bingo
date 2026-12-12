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
import { partialRefundNote, partialRefundSentence, refundLineFor } from "../../packages/utils/refund-copy";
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
}) => ({
  id: mockOrderId,
  status: "Paid",
  deliveryStatus: "Placed",
  paymentMethod: "Credit Card",
  total: 500,
  refundStatus: row.refundStatus,
  refundSettledMinor: row.refundSettledMinor,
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
    `Refund: ${refundLineFor("refunded", "card")}`,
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
    paymentLineOf(state, {
      refundView: { kind: "status", status: "refunded" },
      settledMinor: 15000,
      totalMajor: 500,
    })
  ).toBe(PAYMENT_LINE.paidInProgress);

  expect(
    paymentLineOf(state, {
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
    `Refund: ${refundLineFor("refunded", "card")}`,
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
