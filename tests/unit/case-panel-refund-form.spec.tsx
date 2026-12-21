/**
 * @jest-environment jsdom
 */
// The refund of the buyer's money, which the panel could not record at all.
//
// POST /order/api/cases/:id/decision has always taken an outcome, an amount and the
// lines it gives back, and nothing in the dashboard rendered it: the panel's only
// decisions were the two closes that pay nobody. So a case whose buyer was owed money
// could be read and could not be paid.
//
// Three things are held to here because they are money: the sentence before the click
// says what will happen and nothing says it happened until the route has answered; a
// refusal is printed in the route's own words, which is where the ceiling is stated;
// and a case the route will not decide does not draw the form at all.
import React from "react";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";

const getMock = jest.fn();
const postMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => getMock(...args),
    post: (...args: any[]) => postMock(...args),
  },
}));

import CaseRefundPanel, { asCaseId, caseRowOf, type CaseRow } from "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel";
import { formatEgp } from "../../apps/admin-ui/src/utils/format-currency";
import { orderTotalMinorOf } from "@packages/utils/order-total-minor";

afterEach(() => {
  cleanup();
  getMock.mockReset();
  postMock.mockReset();
});

const caseRow = (over: Record<string, any> = {}) => ({
  id: "case-1",
  status: "open",
  refundStatus: null,
  decidedAt: null,
  decisionAmountMinor: null,
  type: "damaged",
  openedAt: new Date(Date.now() - 72 * 3_600_000).toISOString(),
  adminRequestDueAt: null,
  sellerAnsweredAt: null,
  ...over,
});

const payload = (over: Record<string, any> = {}) => ({
  data: {
    case: caseRow(over),
    events: [],
    photos: [],
    handPayoutBlocked: null,
    refundSettledMinor: null,
    refundSettledBaseMinor: null,
    refundSettledAt: null,
    orderRefundStatus: null,
    orderStamp: { status: "Paid" },
    reopen: null,
    role: "admin",
  },
});

const mount = async (data: any, props: Record<string, any> = {}) => {
  getMock.mockResolvedValue(data);
  render(
    React.createElement(CaseRefundPanel, {
      orderId: "order-1",
      orderRef: "Order #aaaaaa",
      orderStatus: "Paid",
      orderTotalMinor: 50000,
      orderRefundedMinor: 0,
      ...props,
    })
  );
  await screen.findByText("Order #aaaaaa");
};

// Three facts used to share one sentence here, and two of them were false. The remainder is
// what decides whether a refund is offered; the order's total is what decides which of these
// is true. A zero-total order never had anything go back, and an order with no usable total
// cannot be spoken about at all.
const NOTHING_TO_REFUND = {
  unknown:
    "This screen was not given the order's total, so it cannot say whether anything is left to refund. The two closes that pay nobody are what it can record.",
  zero:
    "This order's total is zero, so nothing was charged and there is nothing for a refund to give back. The two closes that pay nobody are the decisions this screen can record.",
  refunded:
    "Nothing is left to refund on this order: everything the buyer paid has already gone back, so the two closes that pay nobody are the decisions this screen can record.",
};

describe("the refund form", () => {
  it("names the figure the route will send, before anything is clicked", async () => {
    await mount(payload());
    expect(screen.getByText("Refund the buyer")).toBeTruthy();
    expect(screen.getByText(new RegExp(`This refunds the rest of the order, ${formatEgp(500)}`))).toBeTruthy();
    expect(screen.getByText(`Refund ${formatEgp(500)} to the buyer`)).toBeTruthy();
  });

  it("prices what is left of the order, not the order's total", async () => {
    await mount(payload(), { orderRefundedMinor: 20000 });
    expect(screen.getByText(`Refund ${formatEgp(300)} to the buyer`)).toBeTruthy();
  });

  it("says nothing happened until the route answers", async () => {
    await mount(payload());
    fireEvent.click(screen.getByText(`Refund ${formatEgp(500)} to the buyer`));
    // The confirmation names the money, the order, what happens to the shop's ledger and the
    // case, and it is all in the future: the money has not moved yet. It used to say the
    // refund "takes the same amount off the shop's balance", which the decision path does not
    // do - it re-syncs the seller ledger from the order's state (case-decision.ts:714), and on
    // an order the platform part-funded the two figures are not the same.
    expect(
      screen.getByText(
        new RegExp(
          `This sends ${formatEgp(500)} back to the buyer on Order #aaaaaa for everything on the order, and decides the case\\. Recording it re-prices the shop's ledger for this order from the order's state, which is not always the refund amount`
        )
      )
    ).toBeTruthy();
    expect(screen.queryByText(/takes the same amount off the shop's balance/)).toBeNull();
    expect(screen.queryByText(/The refund was recorded/)).toBeNull();
    expect(postMock).not.toHaveBeenCalled();
  });

  it("sends the decision with the case's own reason and reports the record, not the promise", async () => {
    await mount(payload());
    postMock.mockResolvedValue({ data: { ok: true } });
    // The re-read after a full refund answers with the case the route just decided. This
    // fixture used to keep decidedAt null - a state the route cannot return - and that is
    // what hid the confirmation: the form unmounts when the case is decided, and the note
    // went with it.
    getMock.mockResolvedValue(
      payload({
        status: "decided",
        decidedAt: new Date().toISOString(),
        decisionOutcome: "full_refund",
        decisionAmountMinor: 50000,
      })
    );
    fireEvent.click(screen.getByText(`Refund ${formatEgp(500)} to the buyer`));
    fireEvent.click(screen.getByText(`Yes, refund ${formatEgp(500)}`));

    await waitFor(() => expect(screen.getByText(/The refund was recorded on this case/)).toBeTruthy());
    expect(postMock.mock.calls[0][0]).toBe("/order/api/cases/case-1/decision");
    expect(postMock.mock.calls[0][1]).toEqual({ outcome: "full_refund", reasonCode: "damaged" });
  });

  it("says the refund was recorded when the re-read fails, not that it was not", async () => {
    await mount(payload());
    // The money has moved: the POST resolved. Only the read that follows it fails.
    postMock.mockResolvedValue({ data: { ok: true } });
    getMock.mockRejectedValue({ response: { status: 500 } });
    fireEvent.click(screen.getByText(`Refund ${formatEgp(500)} to the buyer`));
    fireEvent.click(screen.getByText(`Yes, refund ${formatEgp(500)}`));

    expect(
      await screen.findByText(/The refund was recorded on this case, and the case could not be re-read/)
    ).toBeTruthy();
    // The sentence for a failed write must not be printed over a refund that landed. It was,
    // because the write and the re-read shared one try block, and "this screen cannot tell
    // whether the request reached the server" is false of a read that failed after it did.
    expect(screen.queryByText(/The refund was not recorded/)).toBeNull();
  });

  it("names the figure the route recorded, not the one this page worked out before the click", async () => {
    await mount(payload());
    postMock.mockResolvedValue({ data: { ok: true } });
    // Another refund landed between the read and the click: the page's own figure is 500,
    // the decision the route wrote is 120. The sentence may only name the second.
    getMock.mockResolvedValue(
      payload({
        status: "decided",
        decidedAt: new Date().toISOString(),
        decisionOutcome: "full_refund",
        decisionAmountMinor: 12000,
      })
    );
    fireEvent.click(screen.getByText(`Refund ${formatEgp(500)} to the buyer`));
    fireEvent.click(screen.getByText(`Yes, refund ${formatEgp(500)}`));

    await waitFor(() =>
      expect(
        screen.getByText(new RegExp(`The refund was recorded on this case. ${formatEgp(120)}`))
      ).toBeTruthy()
    );
    expect(screen.queryByText(new RegExp(`recorded on this case. ${formatEgp(500)}`))).toBeNull();
  });

  it("prints the route's refusal as the route worded it", async () => {
    await mount(payload());
    const refusal =
      "This order has 120.00 EGP left to refund, so a partial refund cannot be more than that.";
    postMock.mockRejectedValue({ response: { data: { message: refusal } } });
    fireEvent.click(screen.getByText(`Refund ${formatEgp(500)} to the buyer`));
    fireEvent.click(screen.getByText(`Yes, refund ${formatEgp(500)}`));

    expect(await screen.findByText(refusal)).toBeTruthy();
    expect(screen.queryByText(/The refund was recorded/)).toBeNull();
  });

  it("ends the confirmation when the route refuses, so the screen stops arguing with itself", async () => {
    await mount(payload());
    const refusal =
      "This order has 120.00 EGP left to refund, so a partial refund cannot be more than that.";
    postMock.mockRejectedValue({ response: { data: { message: refusal } } });
    fireEvent.click(screen.getByText(`Refund ${formatEgp(500)} to the buyer`));
    fireEvent.click(screen.getByText(`Yes, refund ${formatEgp(500)}`));

    expect(await screen.findByText(refusal)).toBeTruthy();
    // The step that asked for the click is over. It used to stay on screen under the refusal,
    // still saying the refund sends 500.00 EGP back and decides the case, beside a route that
    // had just said there was less than that left to give back.
    expect(screen.queryByText(/This sends .* back to the buyer/)).toBeNull();
    expect(screen.queryByText(`Yes, refund ${formatEgp(500)}`)).toBeNull();
    // The figure and the way back in are still there: a refusal is not a form reset.
    expect(screen.getByText(`Refund ${formatEgp(500)} to the buyer`)).toBeTruthy();
    expect(postMock).toHaveBeenCalledTimes(1);
  });

  it("says the money has gone back when the order is fully refunded", async () => {
    await mount(payload(), { orderRefundedMinor: 50000 });
    // The sentence is printed in both places the screen speaks about the remainder, and they
    // say the same thing.
    // Once, not twice. The same sentence used to print under the title as well, so the
    // panel said it in two places on one screen; the occurrence under "Refund the buyer"
    // is the one that stayed, because that is where the control is.
    expect(screen.getAllByText(NOTHING_TO_REFUND.refunded, { exact: false })).toHaveLength(1);
    expect(screen.queryByText(NOTHING_TO_REFUND.zero, { exact: false })).toBeNull();
    expect(screen.queryByText(NOTHING_TO_REFUND.unknown, { exact: false })).toBeNull();
    expect(screen.queryByText(/Refund .* to the buyer/)).toBeNull();
  });

  it("says nothing was charged when the order's total is zero", async () => {
    // A genuine zero-total order: nothing was ever paid, so nothing can have gone back.
    await mount(payload(), { orderTotalMinor: 0, orderRefundedMinor: 0 });
    expect(screen.getAllByText(NOTHING_TO_REFUND.zero, { exact: false })).toHaveLength(1);
    expect(screen.queryByText(NOTHING_TO_REFUND.refunded, { exact: false })).toBeNull();
    expect(screen.queryByText(NOTHING_TO_REFUND.unknown, { exact: false })).toBeNull();
    expect(screen.queryByText(/Refund .* to the buyer/)).toBeNull();
  });
});

describe("a case the route will not decide", () => {
  it("draws no refund form on a decided case", async () => {
    await mount(payload({ status: "decided", decidedAt: new Date().toISOString(), decisionOutcome: "no_refund" }));
    expect(screen.queryByText("Refund the buyer")).toBeNull();
    expect(screen.queryByText(/to the buyer$/)).toBeNull();
  });

  it("draws no refund form on a closed case", async () => {
    await mount(payload({ status: "closed" }));
    expect(screen.queryByText("Refund the buyer")).toBeNull();
  });

  it("draws no refund form when the total it was handed is not a number", async () => {
    // What the page actually passes for a total it cannot read: Number(order.total) is NaN,
    // so the malformed read arrives as NaN rather than as an absence.
    await mount(payload(), { orderTotalMinor: Number.NaN, orderRefundedMinor: 0 });
    expect(screen.queryByText(/Refund .* to the buyer/)).toBeNull();
    expect(screen.queryByText(/The amount that goes back for those lines/)).toBeNull();
  });

  it("does not price a null total as zero, which is the one absence Number() hides", async () => {
    // What the page does with the read, not what it does with a number: `Number(null)` is 0,
    // so a null total reached the form as a total of zero and it printed "nothing was
    // charged" about an order nobody had priced. undefined was already NaN; null was not.
    expect(orderTotalMinorOf(null)).toBeNaN();
    expect(orderTotalMinorOf(undefined)).toBeNaN();
    expect(orderTotalMinorOf(Number.NaN)).toBeNaN();
    expect(orderTotalMinorOf("")).toBeNaN();
    expect(orderTotalMinorOf(500)).toBe(50000);
    expect(orderTotalMinorOf("12.5")).toBe(1250);
  });

  it("says it was given no total when the page hands over NaN for a null read", async () => {
    await mount(payload(), { orderTotalMinor: orderTotalMinorOf(null), orderRefundedMinor: 0 });
    expect(screen.getAllByText(NOTHING_TO_REFUND.unknown, { exact: false })).toHaveLength(1);
    expect(screen.queryByText(NOTHING_TO_REFUND.zero, { exact: false })).toBeNull();
    expect(screen.queryByText(/Refund .* to the buyer/)).toBeNull();
  });

  it("does not say nothing is left to refund when it could not read the total", async () => {
    await mount(payload(), { orderTotalMinor: Number.NaN, orderRefundedMinor: 0 });
    // The remainder is not zero here, it is unknown, and the sentence that says the buyer's
    // money has already gone back is a claim this screen is in no position to make.
    expect(screen.getAllByText(NOTHING_TO_REFUND.unknown, { exact: false })).toHaveLength(1);
    expect(screen.queryByText(NOTHING_TO_REFUND.refunded, { exact: false })).toBeNull();
    expect(screen.queryByText(NOTHING_TO_REFUND.zero, { exact: false })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The case id is branded, and this is where a gate can see it.
//
// `caseWrite` takes `Pick<CaseRow, "id">`. That made a bare string unrepresentable, but
// `CaseRow.id` was a plain `string`, so `caseWrite({ id: orderId }, "decision")` compiled: an
// order id is a string too. The only thing catching that shape was an executed case whose
// fixture separates the two ids, which a seventh action added through the helper need not have.
// With `CaseRow.id` branded a `CaseId`, the object literal is a compile error.
//
// ts-jest runs with `isolatedModules` and does not typecheck, so these two lines are held by the
// specs typecheck rather than by jest: remove the brand and the `@ts-expect-error` becomes
// unused, which that gate refuses.
// ---------------------------------------------------------------------------
// @ts-expect-error an order id is a string, and a string is not a CaseId
const rowFromAnOrderId: Pick<CaseRow, "id"> = { id: "order-1" };
const rowFromACaseId: Pick<CaseRow, "id"> = { id: asCaseId("case-1") };

it("brands the case id, so an order id in a case slot does not compile", () => {
  expect(rowFromACaseId.id).toBe("case-1");
  // The line above exists only to be refused. If it ever compiles, the specs typecheck reds on
  // the unused `@ts-expect-error` rather than this assertion mattering.
  expect(rowFromAnOrderId.id).toBe("order-1");
});

it("brands the id at the panel's read, and the brand is compile-time only", () => {
  // The read's payload is `any`, so the brand cannot reach into it on its own: caseRowOf is the
  // one place it is applied, and every server row the panel stores goes through it. What it does
  // at runtime is exactly nothing - the id comes back as the same string - which is the honest
  // statement of what this cut buys: the wrong id cannot be *written* in this file, and nothing
  // here refuses one at runtime.
  const row = caseRowOf({ id: "case-1", status: "open" });
  expect(row?.id).toBe("case-1");
  expect(typeof row?.id).toBe("string");
  expect(row?.status).toBe("open");
  // A payload that is not a row is not one: null, a non-object, or an id that is missing, blank
  // or not a string. Branding any of those would invent a case id out of nothing.
  expect(caseRowOf(null)).toBeNull();
  expect(caseRowOf(undefined)).toBeNull();
  expect(caseRowOf("case-1")).toBeNull();
  expect(caseRowOf({ status: "open" })).toBeNull();
  expect(caseRowOf({ id: "   ", status: "open" })).toBeNull();
  expect(caseRowOf({ id: "", status: "open" })).toBeNull();
  expect(caseRowOf({ id: 123, status: "open" })).toBeNull();
  expect(caseRowOf({ id: { $oid: "case-1" }, status: "open" })).toBeNull();
});

it("keeps the row it had when a refresh answers with something that is not a row", () => {
  // The refresh paths write `caseRowOf(next) ?? row`, so a rejected payload has to fall back to
  // the row on screen rather than clear it: a poll that answers a shape this panel cannot read
  // is not evidence that the case is gone.
  const current = caseRowOf({ id: "case-1", status: "open" });
  expect(caseRowOf({ id: "" }) ?? current).toBe(current);
  expect(caseRowOf(null) ?? current).toBe(current);
  expect(caseRowOf({ id: "case-1", status: "decided" }) ?? current).not.toBe(current);
});

describe("a case row that reaches the panel with its padding intact", () => {
  // The panel reads the status in eight places - `grep -c 'row\.refundStatus'` over it returns 8,
  // three comparisons and five that print it - and one comparison already trimmed while the one
  // above it did not: a padded `manual_pending` missed the hand-payout arm,
  // so the reference field and the "I paid this by hand" control were not drawn at all on a case
  // whose buyer is being told the money will be paid by hand. Normalising where the row arrives is
  // what makes every comparison and every printed word agree again.
  it("keeps the hand-payout form on a padded manual_pending row", async () => {
    for (const status of ["manual_pending", "  manual_pending  "]) {
      getMock.mockResolvedValueOnce(
        payload({
          refundStatus: status,
          status: "decided",
          decisionAmountMinor: 125000,
          decidedAt: new Date().toISOString(),
        }),
      );
      render(<CaseRefundPanel orderId="order-1" orderRef="ORD-1" />);
      await screen.findAllByText(/Refund by hand/i);
      // The visible half and the real half: the word, and the control the operator records the
      // payment with. A case asserting only the word would pass with the form still missing.
      expect(screen.getByRole("button", { name: /I paid this by hand/i })).toBeTruthy();
      expect(screen.getByPlaceholderText(/Bank, wallet or receipt it came from/i)).toBeTruthy();
      cleanup();
    }
  });
});
