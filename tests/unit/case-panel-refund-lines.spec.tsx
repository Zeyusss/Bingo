/**
 * @jest-environment jsdom
 */
// The refund of some of the lines, which the route has always taken and no screen offered.
//
// A refunding decision names the lines that came back (`lineIds`) and the amount that goes
// back for them. The route refuses a refund that names no line (`lines_required`) and one
// with no positive amount (`amount_not_positive`), so this form refuses both before the
// click: a button that fails after it is pressed is the thing it must not be.
//
// What it deliberately does not do is bound the amount per line. A line's remaining is what
// the buyer paid less what earlier decisions on the same order already allocated, and that
// lives in the stored decisions the route reads, not in the order read this page has. So the
// amount is the route's to refuse, its sentence carries the cap, and the picks and the
// amount stay on the screen when it does - a refusal that wipes the form makes a person
// rebuild a decision the server has just explained.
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

import CaseRefundPanel from "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel";
import { formatEgp } from "../../apps/admin-ui/src/utils/format-currency";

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

const LINES = [
  { id: "line-1", productId: "prod-1", title: "Linen shirt", quantity: 1, price: 300 },
  { id: "line-2", productId: "prod-2", title: "Wool socks", quantity: 2, price: 100 },
];

const mount = async (data: any, props: Record<string, any> = {}) => {
  getMock.mockResolvedValue(data);
  render(
    React.createElement(CaseRefundPanel, {
      orderId: "order-1",
      orderRef: "Order #aaaaaa",
      orderStatus: "Paid",
      orderTotalMinor: 50000,
      orderRefundedMinor: 0,
      orderLines: LINES,
      ...props,
    })
  );
  await screen.findByText("Order #aaaaaa");
};

const pickLine = (title: string) => fireEvent.click(screen.getByLabelText(title));
const typeAmount = (value: string) =>
  fireEvent.change(screen.getByLabelText(/The amount that goes back for those lines/), {
    target: { value },
  });

describe("the line picker", () => {
  it("offers each line as what it is, how many, and what it cost - never what is left on it", async () => {
    await mount(payload());
    expect(screen.getByText("Refund the lines that came back")).toBeTruthy();
    expect(screen.getByText("Linen shirt")).toBeTruthy();
    expect(screen.getByText("Wool socks")).toBeTruthy();
    expect(screen.getByText(formatEgp(300))).toBeTruthy();
    expect(screen.getByText("Quantity: 2")).toBeTruthy();
    // No figure for a line's remaining, because this read does not carry one.
    expect(screen.queryByText(/left to refund/i)).toBeNull();
    expect(screen.queryByText(/can still be refunded/i)).toBeNull();
  });

  it("waits for a line, in guidance rather than in the warning colour", async () => {
    await mount(payload());
    const guidance = screen.getByText("Pick the lines and name the amount that goes back.");
    expect(guidance).toBeTruthy();
    // A form nobody has filled in yet is not a failure: the warning colour is for a
    // refusal that came back from the route.
    expect(guidance.className).not.toMatch(/amber|red/);
    const button = screen.getByRole("button", { name: /Refund these lines to the buyer/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });

  it("waits for an amount once a line is picked, still in guidance", async () => {
    await mount(payload());
    pickLine("Linen shirt");
    const guidance = screen.getByText(
      "Name the amount that goes back for the lines you picked, above zero."
    );
    expect(guidance.className).not.toMatch(/amber|red/);
    const button = screen.getByRole("button", { name: /Refund these lines to the buyer/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });

  it("waits for a line even when an amount is already typed", async () => {
    await mount(payload());
    // The other half of the guard. Both "waits for" cases above are disabled by the amount
    // alone, since neither types one, so dropping the line half of the condition left the
    // whole suite green - and an amount with no line picked enabled the button and posted
    // lineIds: [] for the route to refuse as lines_required, which is the refusal this form
    // exists to keep off the screen.
    typeAmount("120");
    expect(screen.getByText("Pick the lines and name the amount that goes back.")).toBeTruthy();
    const button = screen.getByRole("button", { name: `Refund ${formatEgp(120)} to the buyer` }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(postMock).not.toHaveBeenCalled();
  });

  it("keeps the reason above both refunds, because both send it", async () => {
    await mount(payload());
    const reason = screen.getByLabelText(/The reason recorded on the refund/);
    const linesHeading = screen.getByText("Refund the lines that came back");
    const restHeading = screen.getByText("Refund the rest of the order");
    // Pre-order comparison: the reason control precedes both refund sections in the DOM,
    // so it cannot read as either one's field.
    expect(reason.compareDocumentPosition(linesHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(reason.compareDocumentPosition(restHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText(/Both refunds below record this reason on the decision/)).toBeTruthy();
  });

  it("puts the narrower refund first and the whole remainder second", async () => {
    await mount(payload());
    const linesHeading = screen.getByText("Refund the lines that came back");
    const restHeading = screen.getByText("Refund the rest of the order");
    expect(linesHeading.compareDocumentPosition(restHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("names the amount that will move, then sends the picked lines with it in minor units", async () => {
    await mount(payload());
    pickLine("Linen shirt");
    typeAmount("120.50");
    fireEvent.click(screen.getByText(`Refund ${formatEgp(120.5)} to the buyer`));
    // The confirmation names the money, the order, the shop's balance and the case.
    expect(
      screen.getByText(
        new RegExp(
          `This refunds ${formatEgp(120.5)} on Order #aaaaaa to the buyer for the Linen shirt`
        )
      )
    ).toBeTruthy();
    expect(postMock).not.toHaveBeenCalled();

    postMock.mockResolvedValue({ data: { ok: true } });
    // The re-read answers with the case the route just decided, which is the only state it
    // can return.
    getMock.mockResolvedValue(
      payload({
        status: "decided",
        decidedAt: new Date().toISOString(),
        decisionOutcome: "partial_refund",
        decisionAmountMinor: 12050,
      })
    );
    fireEvent.click(screen.getByText(`Yes, refund ${formatEgp(120.5)}`));

    await waitFor(() => expect(screen.getByText(/The refund was recorded on this case/)).toBeTruthy());
    expect(postMock.mock.calls[0][0]).toBe("/order/api/cases/case-1/decision");
    expect(postMock.mock.calls[0][1]).toEqual({
      outcome: "partial_refund",
      amountMinor: 12050,
      lineIds: ["line-1"],
      reasonCode: "damaged",
    });
  });

  it("names the item when one line is picked, and the first name plus the count when more are", async () => {
    await mount(payload());
    pickLine("Linen shirt");
    pickLine("Wool socks");
    typeAmount("350");
    fireEvent.click(screen.getByText(`Refund ${formatEgp(350)} to the buyer`));
    expect(
      screen.getByText(new RegExp(`to the buyer for the Linen shirt and one more line`))
    ).toBeTruthy();

    // Three picked: the first name and the count of the rest.
    cleanup();
    await mount(payload(), {
      orderLines: [...LINES, { id: "line-3", productId: "prod-3", title: "Leather belt", quantity: 1, price: 150 }],
    });
    pickLine("Linen shirt");
    pickLine("Wool socks");
    pickLine("Leather belt");
    typeAmount("350");
    fireEvent.click(screen.getByText(`Refund ${formatEgp(350)} to the buyer`));
    expect(
      screen.getByText(new RegExp(`to the buyer for the Linen shirt and 2 more lines`))
    ).toBeTruthy();
  });

  it("sends every line that was picked, not just the last one", async () => {
    await mount(payload());
    pickLine("Linen shirt");
    pickLine("Wool socks");
    typeAmount("350");
    fireEvent.click(screen.getByText(`Refund ${formatEgp(350)} to the buyer`));
    postMock.mockResolvedValue({ data: { ok: true } });
    getMock.mockResolvedValue(
      payload({
        status: "decided",
        decidedAt: new Date().toISOString(),
        decisionOutcome: "partial_refund",
        decisionAmountMinor: 35000,
      })
    );
    fireEvent.click(screen.getByText(`Yes, refund ${formatEgp(350)}`));

    await waitFor(() => expect(screen.getByText(/The refund was recorded on this case/)).toBeTruthy());
    expect(postMock.mock.calls[0][1].lineIds).toEqual(["line-1", "line-2"]);
    expect(postMock.mock.calls[0][1].amountMinor).toBe(35000);
  });

  it("prints the route's refusal with its own cap, and keeps the picks and the amount", async () => {
    await mount(payload());
    pickLine("Wool socks");
    typeAmount("400");
    const refusal =
      "The lines named have 200.00 EGP left to refund between them, so a refund of 400.00 EGP is more than they can give back.";
    postMock.mockRejectedValue({ response: { data: { message: refusal } } });
    fireEvent.click(screen.getByText(`Refund ${formatEgp(400)} to the buyer`));
    fireEvent.click(screen.getByText(`Yes, refund ${formatEgp(400)}`));

    expect(await screen.findByText(refusal)).toBeTruthy();
    expect(screen.queryByText(/The refund was recorded/)).toBeNull();
    // Nothing was re-entered: the line is still picked and the amount still typed.
    expect((screen.getByLabelText("Wool socks") as HTMLInputElement).checked).toBe(true);
    expect(
      (screen.getByLabelText(/The amount that goes back for those lines/) as HTMLInputElement).value
    ).toBe("400");
    // And the confirmation that asked for the click is gone, because it was a promise the
    // route had just refused. It used to stay on screen under the refusal, naming 400.00 EGP
    // beside a cap of 200.00. The picks and the amount are the form; this was the step.
    expect(screen.queryByText(/This refunds .* to the buyer/)).toBeNull();
    expect(screen.queryByText(`Yes, refund ${formatEgp(400)}`)).toBeNull();
  });

  it("draws no picker when the page handed it no lines", async () => {
    await mount(payload(), { orderLines: [] });
    expect(screen.queryByText("Refund the lines that came back")).toBeNull();
    // The rest of the refund form is still there: the full refund does not need a line.
    expect(screen.getByText("Refund the buyer")).toBeTruthy();
  });
});

// Telling two lines apart is what this picker is for, so a line's name is never cut short. It
// sat on the same line as the quantity and the amount with `truncate`, which at a 390 viewport
// left "Linen sh..." with no way to reach the rest, and a title attribute is no answer on a
// touch screen. jsdom measures nothing, so the frame at 390 is the evidence; this case holds
// the mechanism, so the class cannot come back unnoticed.
describe("a line's name", () => {
  it("is never truncated, because the picker exists to tell lines apart", async () => {
    await mount(payload());
    expect(screen.getByText("Linen shirt").className).not.toMatch(/\btruncate\b/);
    expect(screen.getByText("Wool socks").className).not.toMatch(/\btruncate\b/);
  });
});
