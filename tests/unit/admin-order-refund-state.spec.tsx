/**
 * @jest-environment jsdom
 */
// Row 1360: the admin order detail never printed the refund state.
//
// The payload has carried `refundStatus` all along (ORDER_LINE_VIEW, every audience),
// and the page used it only to decide whether "Paid" is green and whether the total is
// called "Total Paid". So an order the provider refunded, one with a refund in flight
// and one with the buyer's bank pulling the money back all rendered the same yellow
// "Paid" and the same total: an admin could not tell them apart without leaving the page.
//
// The words are not written here. `refundLabelFor` in packages/utils/refund-copy.ts is
// the label the buyer's own order list prints, so the admin screen says the same thing
// about the same money.
import React from "react";
import { render, screen, cleanup } from "@testing-library/react";

jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);
const getMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), put: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
}));

import OrderPage from "../../apps/admin-ui/src/app/order/[id]/page";
import { refundLabelFor } from "../../packages/utils/refund-copy";
// The money's format comes from the module the card itself uses, so these specs assert
// the committed figure is printed, not a string copied out of the page.
import { formatEgp } from "../../apps/admin-ui/src/utils/format-currency";

afterEach(cleanup);

const order = (extra: any = {}) => ({
  id: "o1",
  status: "Paid",
  // The fold the detail payload always carries, and the word the status row prints: the column is
  // no longer what that row reads (a page that prints it can say Paid on an order the list prints
  // as Cancelled). A fixture without these prints Unknown, which is the row's answer when the fold
  // could not be read - not what these cases are about.
  state: { status: "Paid" },
  stateKnown: true,
  deliveryStatus: "Ordered",
  total: 500,
  discountAmount: 0,
  createdAt: "2026-12-01T10:00:00Z",
  items: [],
  ...extra,
  // The headline the detail payload carries and the status row prints - the same word the dashboard
  // badge and the buyer's pages print. Derived from the fixture's own refund state, because the
  // payload derives it from the order: a refunded order's headline is the refund word, not "Paid",
  // which is the column the refund never moves.
  orderHeadline: extra.orderHeadline ?? {
    label: extra.refundStatus ? refundLabelFor(extra.refundStatus as any) : "Paid",
  },
});

const statusRow = () =>
  screen.getByText("Order status:").parentElement?.textContent ?? "";

const mountWith = async (extra: any = {}) => {
  getMock.mockResolvedValue({ data: { order: order(extra) } });
  render(React.createElement(OrderPage));
  await screen.findByText("Order status:");
};

// The refund row: the label, and the word printed beside it.
const refundRow = () => {
  const label = screen.queryByText("Refund:");
  if (!label) return null;
  const row = label.parentElement as HTMLElement;
  return { label, row, word: row.children[1] as HTMLElement };
};

describe("the admin order detail reads the mark from both homes", () => {
  // The mark has two homes and this card read one of them. The payload carries the fold -
  // `get-order-details` returns `state.unattributedAt` - and the page's own type did not declare it,
  // so a mark that lived only in the log was invisible here and the card drew no refund row at all.
  // The row is the evidence: an admin who cannot see a refund must not be told there is none.

  it("draws the refund row when only the fold carries the mark", async () => {
    await mountWith({ state: { status: "Paid", unattributedAt: "2026-12-24T12:05:00.936Z" } });

    const row = refundRow();
    expect(row).not.toBeNull();
    // Money moved and the row cannot say how much: the word that says the state is the missing
    // part, rather than the whole record being absent.
    expect(row!.word.textContent).toBe("state not recorded");
  });

  it("draws no refund row when neither home carries the mark", async () => {
    await mountWith({});

    expect(refundRow()).toBeNull();
  });

  it("still draws it when the column carries the mark, which is the arm that already worked", async () => {
    await mountWith({ refundUnattributedAt: "2026-12-24T12:05:00.936Z" });

    expect(refundRow()!.word.textContent).toBe("state not recorded");
  });
});

describe("the admin order detail prints the refund state", () => {
  it("says a refunded order was refunded, instead of only a yellow Paid", async () => {
    await mountWith({ refundStatus: "refunded" });
    const row = refundRow();
    expect(row).not.toBeNull();
    expect(row!.word.textContent).toBe("Refund issued");
    // The status line says it too, and this is the cut that changed that. It used to print the
    // fold's raw status, which a refund never moves - so this row said Paid directly above a
    // Refund row saying the money went back. It now prints the headline's label, which is the
    // word the dashboard badge and the buyer's pages print, and for a refunded order that word
    // is the refund one. Asserted as the word, not as "not Paid": a case that only refuses the
    // old value would pass on anything else that appeared there.
    expect(statusRow()).toContain("Refund issued");
  });

  it("says a refund is in flight", async () => {
    await mountWith({ refundStatus: "pending" });
    expect(refundRow()!.word.textContent).toBe("Refund pending");
  });

  it("says the bank is taking the money back", async () => {
    await mountWith({ refundStatus: "disputed" });
    expect(refundRow()!.word.textContent).toBe("Payment disputed");
  });

  it("says a hand refund is owed, and that one was paid", async () => {
    await mountWith({ refundStatus: "manual" });
    expect(refundRow()!.word.textContent).toBe(refundLabelFor("manual"));
    cleanup();
    await mountWith({ refundStatus: "manual_pending" });
    expect(refundRow()!.word.textContent).toBe("Refund by hand");
    cleanup();
    await mountWith({ refundStatus: "manual_settled" });
    expect(refundRow()!.word.textContent).toBe("Refund paid by hand");
    cleanup();
    await mountWith({ refundStatus: "failed" });
    expect(refundRow()!.word.textContent).toBe("Refund failed");
  });

  it("prints a state the copy module does not know rather than printing nothing", async () => {
    // The defect this row is about is silence. A value nobody wrote a label for is
    // still a state an admin has to be able to see, and the raw token is the only
    // true word for it - guessing one would be the guess this screen must not make.
    await mountWith({ refundStatus: "skipped" });
    expect(refundRow()!.word.textContent).toBe("skipped");
  });

  it("prints no refund row on an order that was never refunded", async () => {
    await mountWith();
    expect(screen.getByText("Order status:")).toBeTruthy();
    expect(refundRow()).toBeNull();
    expect(screen.getByText("Total Paid:")).toBeTruthy();
  });

  it("uses the shared label module rather than a second set of words", async () => {
    // Every state the buyer's list can print, printed here in the same words: a
    // second vocabulary for the same money is the drift this row exists to avoid.
    const states = ["refunded", "pending", "manual", "manual_pending", "manual_settled", "failed", "disputed"];
    for (const state of states) {
      await mountWith({ refundStatus: state });
      expect(refundRow()!.word.textContent).toBe(refundLabelFor(state as any));
      cleanup();
    }
  });
});

// The amount row: the label, and the figure printed beside it.
const amountRow = () => {
  const label = screen.queryByText("Refunded:");
  if (!label) return null;
  const row = label.parentElement as HTMLElement;
  return { label, row, amount: row.children[1] as HTMLElement };
};

describe("the admin order detail prints what a refund committed", () => {
  it("prints the committed figure, in the card's own money format", async () => {
    await mountWith({ refundStatus: "refunded", refundedMinor: 25000 });
    // The figure and what it is: `refundedMinor` is the commitment, and nothing here has
    // settled, so the row says that rather than reading as 250.00 that came back.
    expect(amountRow()!.amount.textContent).toBe(`${formatEgp(250)} committed, nothing settled`);
  });

  it("tells a half refund from a full one on the same gross total", async () => {
    // Both of these orders are 500.00 EGP, both read Paid, both say a refund was issued.
    // The figure is the only thing on the page that separates half the order coming back
    // from all of it, which is the whole reason the field is here.
    await mountWith({ refundStatus: "refunded", refundedMinor: 25000 });
    const half = amountRow()!.amount.textContent;
    cleanup();
    await mountWith({ refundStatus: "refunded", refundedMinor: 50000 });
    const full = amountRow()!.amount.textContent;
    expect(half).not.toBe(full);
    expect(full).toBe(`${formatEgp(500)} committed, nothing settled`);
  });

  it("prints the committed figure and not the order total when the two differ", async () => {
    await mountWith({ refundStatus: "refunded", total: 900, refundedMinor: 25000 });
    expect(amountRow()!.amount.textContent).toBe(`${formatEgp(250)} committed, nothing settled`);
  });

  it("says no amount is recorded when nothing has come back yet", async () => {
    // The row is drawn for every order, because a row that disappears cannot be told from
    // an order where nothing came back - the admin reads the same silence either way. It
    // says which one it is instead: no figure, and no figure invented from the total.
    await mountWith({ refundStatus: "pending" });
    expect(amountRow()!.amount.textContent).toBe("None recorded on the order");
    cleanup();
    await mountWith({ refundStatus: "refunded", refundedMinor: 0 });
    expect(amountRow()!.amount.textContent).toBe("None recorded on the order");
  });

  it("prints the loss word and no amount on a lost chargeback", async () => {
    // The money the bank took is not a refund: `closeLostChargeback` writes no refunded
    // amount on purpose, so the figure that stays is the reconciliation queue's record.
    // A page that filled this row from the order total would be inventing it - and the
    // row says so in words rather than disappearing, the same rule the case above reads.
    await mountWith({ refundStatus: null, chargebackLostAt: "2026-12-04T09:00:00Z" });
    expect(refundRow()!.word.textContent).toBe("Chargeback lost");
    expect(amountRow()!.amount.textContent).toBe("None recorded on the order");
  });
});

describe("a lost chargeback is not a dispute still in flight", () => {
  it("names the loss on the row the close actually leaves: no refund status at all", async () => {
    // The lost-chargeback close writes chargebackLostAt and clears refundStatus to null in the
    // same transaction (reconciliation.ts:836-853), so this is the row an ordinary loss leaves.
    // Reading the status first printed no refund row for it at all - the silence this screen
    // exists to end.
    await mountWith({ refundStatus: null, chargebackLostAt: "2026-12-04T09:00:00Z" });
    const row = refundRow();
    expect(row).not.toBeNull();
    expect(row!.word.textContent).toBe("Chargeback lost");
  });

  it("names it on a plain disputed row too, which the close leaves as disputed", async () => {
    // The legacy shape: a row closed before row 1102 added the clear on 8 December still
    // carries "disputed" beside its loss, so the screen must name the loss on it too rather
    // than read the status first.
    await mountWith({ refundStatus: "disputed", chargebackLostAt: "2026-12-04T09:00:00Z" });
    expect(refundRow()!.word.textContent).toBe("Chargeback lost");
  });

  it("leaves a dispute with no loss recorded as a dispute", async () => {
    await mountWith({ refundStatus: "disputed" });
    expect(refundRow()!.word.textContent).toBe("Payment disputed");
  });

  it("reads the loss off the field, not off a truthy-looking string", async () => {
    await mountWith({ refundStatus: "disputed", chargebackLostAt: null });
    expect(refundRow()!.word.textContent).toBe("Payment disputed");
    cleanup();
    await mountWith({ refundStatus: null, chargebackLostAt: null });
    expect(refundRow()).toBeNull();
  });

  it("lets the loss outrank a refund state the row also carries", async () => {
    // A refund that settled and a chargeback that was then lost can sit on one row; the loss
    // is the later fact about the money, and the seller's card says the same. Reading the
    // status first is what would print "Refund issued" over money the bank took.
    await mountWith({ refundStatus: "refunded", chargebackLostAt: "2026-12-04T09:00:00Z" });
    expect(refundRow()!.word.textContent).toBe("Chargeback lost");
  });
});

/* ------------------------------------------------------------------------------------------- *
 * The refused record and the money row tell one story.
 *
 * An order the provider refunded whose settled column was never filled printed the refusal line
 * "it already records a settled refund" one line above the card's own money row, "Refunded: None
 * recorded on the order" - the same block asserting a figure and denying it. The refusal line knows
 * the state that refused the write and nothing about the amount, so it states the state now and
 * leaves the figure to the row that carries it.
 *
 * Both lines are asserted in the same case on purpose: a case that only pinned the new sentence
 * would stay green while the row above it drifted back into a figure, or into none.
 * ------------------------------------------------------------------------------------------- */
describe("the refused record and the money row tell one story", () => {
  const refusedSettledRefund = {
    at: "2026-12-24T12:05:00.936Z",
    amountMinor: 50_000,
    refundOutcome: "refunded",
    reason: "settled_elsewhere",
    refusedStatus: "refunded",
  };

  const refusalLine = () =>
    screen.getByTestId("refund-record-refusals").querySelector("p")?.textContent ?? "";
  const moneyRow = () => screen.getByText("Refunded:").parentElement?.textContent ?? "";

  it("on a refunded order with no settled figure, the sentence claims no figure the row denies", async () => {
    await mountWith({ refundStatus: "refunded", refundRecordRefusals: [refusedSettledRefund] });

    // The state the case exists for: refunded, and the settled column was never filled.
    expect(moneyRow()).toContain("None recorded on the order");
    // So the line above it may not say the order records a settled refund.
    expect(refusalLine()).toContain("it is already marked refunded");
    expect(refusalLine()).not.toContain("settled refund");
  });

  it("says the same thing on a refunded order that does carry the figure", async () => {
    await mountWith({
      refundStatus: "refunded",
      refundedMinor: 50_000,
      refundSettledMinor: 50_000,
      refundRecordRefusals: [refusedSettledRefund],
    });

    // One sentence for both shapes, because the line cannot tell them apart: the figure is the
    // money row's to say, and here it says one.
    expect(moneyRow()).toContain("500.00");
    expect(refusalLine()).toContain("it is already marked refunded");
  });
});
