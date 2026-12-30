/**
 * @jest-environment jsdom
 */
// A hand refund could only ever be finished by calling the API by hand. The
// refunds queue refuses a case-owned row on purpose (settling it there would flip
// the order and leave the case waiting with no ledger row), and the admin order
// page had no case panel, so the settle route had no caller at all (row 917).
//
// What is tested here is the caller, not the money path: the amount is on screen
// before the click, the click posts to the route that already exists, a second
// admin's click reads as someone else getting there first rather than as a
// failure, and an order that needs no hand refund gets no panel.
import React from "react";
import { render, screen, waitFor, cleanup, fireEvent, act } from "@testing-library/react";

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

import OrderPage from "../../apps/admin-ui/src/app/order/[id]/page";
import CaseRefundPanel from "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel";
import { HAND_PAYOUT_SECOND_CASE_MESSAGE } from "../../apps/order-service/src/utils/case-refusal-messages";

afterEach(() => {
  cleanup();
  getMock.mockReset();
  postMock.mockReset();
});

const order = (extra: any = {}) => ({
  id: "o1",
  status: "Paid",
  deliveryStatus: "Ordered",
  total: 1250,
  discountAmount: 0,
  createdAt: "2026-12-01T10:00:00Z",
  items: [],
  ...extra,
});

const handCase = (extra: any = {}) => ({
  id: "case-1",
  refundStatus: "manual_pending",
  decisionAmountMinor: 125000,
  refundOwedMinor: 125000,
  // A decided case always carries this, and the panel needs it to price a row written
  // before the base existed: with the order's last settle stamp it is what says whether
  // any money moved after the decision (row 1300).
  decidedAt: "2026-12-09T06:00:00.000Z",
  ...extra,
});

// The admin's case read answers the case plus two numbers the panel prices from:
// what the provider has already returned on the order, and the figure it stood at
// when this decision wrote its cap (row 1300). They are separate fields on the
// response rather than on the case, because the buyer and the shop read the case
// and not the order's money. A body built without them is an older server, which
// is a state the panel has its own answer for.
const panelBody = (caseRow: any, extra: any = {}) => ({
  data: { case: caseRow, refundSettledMinor: null, refundSettledBaseMinor: null, ...extra },
});

// The page reads the order; the panel reads the case for that order.
// The case read answers the case plus the two numbers the panel prices from
// (row 1300). A body without them is an older server, which the panel answers with
// no amount at all, so the page-level tests carry them the way the server does
// today: nothing returned on the order, so the whole decision is owed.
const wire = (orderBody: any, caseBody: any, money: any = {}) => {
  getMock.mockImplementation((url: string) => {
    if (url.includes("/order/api/cases/"))
      return Promise.resolve({
        data: { case: caseBody, refundSettledMinor: null, refundSettledBaseMinor: null, ...money },
      });
    return Promise.resolve({ data: { order: orderBody } });
  });
};

// The word under the refund-state label, not the panel's heading. The heading and the cell now speak
// one vocabulary - `refundLabelFor` in packages/utils/refund-copy - so a bare getByText for a state
// word can be satisfied by the heading, and a queryByText for it can never be null.
const refundStateCell = (): string =>
  screen.getByText("Refund state").parentElement?.querySelector("dd")?.textContent ?? "";

// The figure cell, read the same way: the card's label is the only handle it gives.
const amountCell = (): string =>
  screen.getByText("Refund amount").parentElement?.querySelector("dd")?.textContent ?? "";

it("mounts the panel on an order whose refund has to be paid by hand", async () => {
  // The order total differs from the refund so the assertion cannot pass on the
  // page's own total line instead of the panel's amount.
  wire(order({ refundStatus: "manual_pending", total: 2000 }), handCase());
  render(React.createElement(OrderPage));
  // Wait on the panel's own label, not on "Refund by hand": the order's summary now prints
  // that same state word from the shared refund copy, so waiting for it would pass before
  // the panel's case read had answered and the amount was on screen at all.
  await waitFor(() => expect(screen.getByText("Amount to pay the buyer")).toBeTruthy());
  // The amount a person has to hand over is the decision's, in EGP, before any click.
  expect(screen.getByText("1,250.00 EGP")).toBeTruthy();
  expect(screen.getByText("Amount to pay the buyer")).toBeTruthy();
  expect(refundStateCell()).toBe("Refund by hand");
});

it("does not label an unpriced waiting row as an amount", async () => {
  // The label is the first thing read on the cell, and it used to be "Refund amount"
  // whenever there was no figure to pay - so the row this screen had just said it could
  // not price was headed as though it carried an amount. It now says what the cell is:
  // a hand payout, whose value is one of the four states that name no figure.
  getMock.mockResolvedValue(panelBody(handCase({ decisionAmountMinor: null, refundOwedMinor: null })));
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByText("Refund state")).toBeTruthy());

  expect(screen.getByText("Hand payout")).toBeTruthy();
  expect(screen.queryByText("Refund amount")).toBeNull();
  expect(screen.queryByText("Amount to pay the buyer")).toBeNull();
  expect(screen.getByText(/No refund amount was agreed on this case/)).toBeTruthy();
});

it("offers no hand payout on a case nobody could read at the provider", async () => {
  // `unverified` is what the decision records when the provider could not be read or refused the
  // read. The settle route refuses it, so the screen must not print "pay the buyer, then record it
  // here" over a row it cannot pay - on the refused arm that sentence is an instruction to pay a
  // buyer twice.
  wire(order({ refundStatus: "manual_pending", total: 50000 }), handCase({ refundStatus: "unverified" }));
  render(React.createElement(OrderPage));

  await waitFor(() =>
    expect(screen.getByRole("heading", { name: "Refund, not payable by hand" })).toBeTruthy(),
  );
  expect(screen.getByText(/Check the provider first/)).toBeTruthy();
  expect(screen.queryByText("I paid this by hand")).toBeNull();
  expect(screen.queryByText(/pay the buyer, then record it here/)).toBeNull();
});

it("shows no panel on an order that needs no hand refund", async () => {

  wire(order({ refundStatus: "refunded" }), handCase({ refundStatus: "refunded" }));
  render(React.createElement(OrderPage));
  await waitFor(() => expect(screen.getByText("Order status:")).toBeTruthy());
  expect(screen.queryByText("Refund state")).toBeNull();
});

it("says the reference is required where a payout is recorded, and does not read as optional", async () => {
  // Row 1442: the settle route refuses a hand payout that carries no reference, so the
  // field cannot be labelled optional on the arm that records one. The hint says what
  // the route will do before the click rather than after it.
  getMock.mockResolvedValue(panelBody(handCase()));
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByText("Refund state")).toBeTruthy());

  const referenceField = screen.getByLabelText("Transfer or receipt reference (required)") as HTMLInputElement;
  expect(referenceField).toBeTruthy();
  // The placeholder has to fit the field it sits in: the old string measured 508px against 334px
  // of inner width (sm:w-96 minus px-3, Poppins at 16px, the app's compiled Tailwind) and clipped
  // at "for the", so the guidance was hidden rather than shortened. This pins the string the
  // measurement chose; the label above and the hint below say the rest.
  expect(referenceField.getAttribute("placeholder")).toBe("Bank, wallet or receipt it came from");
  expect(screen.getByText(/refuses to record one without it/)).toBeTruthy();
  expect(screen.queryByText("Transfer or receipt reference (optional)")).toBeNull();

  // The label is not the rule. The route refuses a payout with no reference, and this
  // screen stands in front of the money: the confirm does not fire while the field is
  // empty, so the round trip that comes back refused is never taken.
  fireEvent.click(screen.getByText("I paid this by hand"));
  const confirm = screen.getByText("Yes, record the payout") as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  fireEvent.click(confirm);
  await Promise.resolve();
  expect(postMock).not.toHaveBeenCalled();
});

it("records the payout against the case route, with the reference the admin typed", async () => {
  getMock.mockResolvedValue(panelBody(handCase()));
  postMock.mockResolvedValue({ data: { settled: true } });
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByText("Refund state")).toBeTruthy());

  fireEvent.change(screen.getByLabelText(/Transfer or receipt reference/), {
    target: { value: "TRX-9" },
  });
  fireEvent.click(screen.getByText("I paid this by hand"));
  // The confirm restates the amount, because the click is the moment money is
  // recorded and the button alone does not say how much.
  expect(screen.getByText(/This records that you paid 1,250.00 EGP/)).toBeTruthy();
  fireEvent.click(screen.getByText("Yes, record the payout"));

  await waitFor(() =>
    expect(postMock).toHaveBeenCalledWith("/order/api/cases/case-1/settle-refund", { reference: "TRX-9" })
  );
  // The sentence has to be true. Nothing notifies the buyer from this route, and
  // this panel used to say they had been told.
  await waitFor(() =>
    expect(screen.getByText(/The ledger row and the case are written\. This screen does not notify the buyer\./)).toBeTruthy()
  );
  expect(screen.queryByText(/buyer has been told/i)).toBeNull();
  // And the amount cell stops being an instruction to pay: the case is paid.
  expect(screen.queryByText("Amount to pay the buyer")).toBeNull();
  expect(screen.getByText("Refund amount")).toBeTruthy();
});

it("reads the already-settled 409 as someone else settling it, not as a failure", async () => {
  getMock.mockResolvedValue(panelBody(handCase()));
  postMock.mockRejectedValue({
    response: {
      status: 409,
      data: { message: "This cash refund has already been settled, so nothing more was written.", details: { reason: "already_settled" } },
    },
  });
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByText("Refund state")).toBeTruthy());
  fireEvent.click(screen.getByText("I paid this by hand"));
  // The reference is required on this arm before the payout can be recorded, so the three
  // cases that post a payout type one first; the route refuses the settlement without it.
  fireEvent.change(screen.getByLabelText(/Transfer or receipt reference/), { target: { value: "TRX-4417" } });
  fireEvent.click(screen.getByText("Yes, record the payout"));

  await waitFor(() =>
    expect(screen.getByText(/Someone else settled this case while this page was open/)).toBeTruthy()
  );
  // No red, no "failed": the payout is recorded and this admin simply lost the race.
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByText("I paid this by hand")).toBeNull();
  expect(screen.queryByText("Yes, record the payout")).toBeNull();
  // The case state has to agree with that sentence. It read "waiting to be paid
  // by hand" here, because the state field only knew about this admin's own
  // click, so the panel said the case was paid and still waiting at once.
  expect(refundStateCell()).toBe("Refund issued");
  expect(refundStateCell()).not.toBe("Refund by hand");
  expect(screen.queryByText("Amount to pay the buyer")).toBeNull();
});

it("shows the route's own refusal instead of calling it a race", async () => {
  // Every 409 used to read as "someone else settled this case", which is a false
  // statement for a refusal that has nothing to do with a race - and it hid the
  // sentence that says why no money was written. A chargeback that already took the
  // payment back is the one an admin must not miss.
  getMock.mockResolvedValue(panelBody(handCase()));
  const chargeback =
    "This payment was taken back through a chargeback, so the buyer already has the money. Recording a hand payout would pay them twice, so nothing was written. The chargeback recorded on this order is what closes it.";
  postMock.mockRejectedValue({
    response: { status: 409, data: { message: chargeback, details: { reason: "chargeback_dispute" } } },
  });

  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByText("Refund state")).toBeTruthy());
  fireEvent.click(screen.getByText("I paid this by hand"));
  // The reference is required on this arm before the payout can be recorded, so the three
  // cases that post a payout type one first; the route refuses the settlement without it.
  fireEvent.change(screen.getByLabelText(/Transfer or receipt reference/), { target: { value: "TRX-4417" } });
  fireEvent.click(screen.getByText("Yes, record the payout"));

  await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
  expect(screen.getByRole("alert").textContent).toBe(chargeback);
  expect(screen.queryByText(/Someone else settled this case/)).toBeNull();
});

it("stops inviting the transfer when a chargeback stands in the way", async () => {
  // The refusal at the record step is one step too late: this panel tells a person
  // to pay the buyer, and money that has left is not refused by a route. So the
  // panel must not instruct, must not present the amount as payable, and must not
  // offer the button.
  const blocked =
    "This payment was taken back through a chargeback, so the buyer already has the money. Recording a hand payout would pay them twice, so nothing was written. The chargeback recorded on this order is what closes it.";
  getMock.mockResolvedValue(panelBody(handCase(), { handPayoutBlocked: blocked }));

  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  // The heading stops inviting too: "Refund by hand" over a body that says nothing
  // should be sent by hand is the same invitation in a larger font.
  await waitFor(() => expect(screen.getByText("Refund, not payable by hand")).toBeTruthy());
  // The panel is here and its heading is the not-payable word; what must not appear is a heading
  // claiming a hand payout is due, so this asks about the claim rather than about the panel.
  expect(screen.queryByRole("heading", { name: "Refund by hand" })).toBeNull();

  expect(screen.getByText(blocked)).toBeTruthy();
  expect(screen.queryByText(/pay the buyer, then record it here/)).toBeNull();
  expect(screen.queryByText("Amount to pay the buyer")).toBeNull();
  expect(screen.queryByText("I paid this by hand")).toBeNull();
  expect(screen.queryByText("Yes, record the payout")).toBeNull();
});

it("says nothing was paid when the route closed the case without a payout", async () => {
  // The closure returns ok rather than 409: the case IS settled, just not by this
  // person's money. One success sentence for both told an admin a payout had been
  // recorded that never happened.
  getMock.mockResolvedValue(panelBody(handCase()));
  postMock.mockResolvedValue({ data: { settled: true, closedWithoutPayout: "hand_payout_recorded" } });

  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByText("Refund state")).toBeTruthy());
  fireEvent.click(screen.getByText("I paid this by hand"));
  // The reference is required on this arm before the payout can be recorded, so the three
  // cases that post a payout type one first; the route refuses the settlement without it.
  fireEvent.change(screen.getByLabelText(/Transfer or receipt reference/), { target: { value: "TRX-4417" } });
  fireEvent.click(screen.getByText("Yes, record the payout"));

  await waitFor(() =>
    expect(screen.getByText(/A hand payout was already recorded on this order, so the case was closed as settled and nothing was paid a second time/)).toBeTruthy()
  );
  expect(screen.queryByText(/ledger row and the case are written/)).toBeNull();

  // Nothing was paid by this click, so the cell names the figure the case settled for and
  // the transfer reference typed for a transfer that never happened is not printed as one.
  expect(screen.getByText("Refund amount")).toBeTruthy();
  expect(screen.getByText("1,250.00 EGP")).toBeTruthy();
  expect(screen.queryByText(/Reference:/)).toBeNull();
});

// Row 1300: the panel told a person to hand over the decision's whole amount, and
// the settle route now records the decision less what the provider has returned
// since the decision was made. A screen that names one figure while the ledger
// records another is worse than the overpayment it came from: the money leaves and
// the record disagrees. The amount on this panel is the route's own arithmetic.
describe("the amount this screen tells a person to hand over", () => {
  it("is the decision less what the provider returned since it was made", async () => {
    // 1,250.00 decided, 500.00 back since, 750.00 left - the figure the route writes.
    getMock.mockResolvedValue(panelBody(handCase(), { refundSettledMinor: 50000, refundSettledBaseMinor: 0 }));
    render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
    await waitFor(() => expect(screen.getByText("Refund state")).toBeTruthy());

    expect(screen.getByText("750.00 EGP")).toBeTruthy();
    expect(screen.queryByText("1,250.00 EGP")).toBeNull();
    // The confirm restates the same figure: the click is the moment money is
    // recorded, and a second number here would be a second answer.
    fireEvent.click(screen.getByText("I paid this by hand"));
    expect(screen.getByText(/This records that you paid 750.00 EGP/)).toBeTruthy();
  });

  it("still owes the whole decision when the money went back before the decision", async () => {
    // The reversed shape, and the reason the panel reads the base: 500.00 was
    // returned BEFORE a 300.00 decision, so the decision was capped to what the
    // order had left and none of that 500.00 is this obligation's. Subtracting the
    // marker from the decision would hide the payout and tell the admin there is
    // nothing to pay while the route pays 300.00.
    const before = handCase({ decisionAmountMinor: 30000, refundOwedMinor: 30000 });
    getMock.mockResolvedValue(panelBody(before, { refundSettledMinor: 50000, refundSettledBaseMinor: 50000 }));
    render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
    await waitFor(() => expect(screen.getByText("Refund state")).toBeTruthy());

    expect(screen.getByText("300.00 EGP")).toBeTruthy();
    expect(screen.queryByText("No hand payout")).toBeNull();
    expect(screen.getByText("I paid this by hand")).toBeTruthy();
  });

  it("names the whole decision on a legacy row, the way the route pays it", async () => {
    // No base: this row was decided before the build recorded one, which is every row
    // already in the queue on deploy day. Its last settle is stamped before the
    // decision, so nothing settled after it and the whole 300.00 is owed. The panel
    // used to read the missing base as 0 and name 50.00 here while the route paid 300.00.
    const legacy = handCase({ decisionAmountMinor: 30000, decidedAt: "2026-12-09T06:00:00.000Z" });
    getMock.mockResolvedValue(
      panelBody(legacy, {
        refundSettledMinor: 25000,
        refundSettledBaseMinor: null,
        refundSettledAt: "2026-12-09T05:00:00.000Z",
      })
    );
    render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
    await waitFor(() => expect(screen.getByText("Refund state")).toBeTruthy());

    expect(screen.getByText("300.00 EGP")).toBeTruthy();
    fireEvent.click(screen.getByText("I paid this by hand"));
    expect(screen.getByText(/This records that you paid 300.00 EGP/)).toBeTruthy();
  });

  it("names no amount and offers no click on a legacy row whose money moved after the decision", async () => {
    // The shape neither figure can be honest about: no base, and a settle stamped after
    // the decision. The route refuses it, so the panel must not invite the transfer.
    const legacy = handCase({ decisionAmountMinor: 30000, decidedAt: "2026-12-09T06:00:00.000Z" });
    getMock.mockResolvedValue(
      panelBody(legacy, {
        refundSettledMinor: 25000,
        refundSettledBaseMinor: null,
        refundSettledAt: "2026-12-09T07:00:00.000Z",
      })
    );
    render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
    await waitFor(() => expect(screen.getByText("Refund state")).toBeTruthy());

    expect(screen.queryByText("300.00 EGP")).toBeNull();
    expect(screen.queryByText("50.00 EGP")).toBeNull();
    expect(screen.queryByText("I paid this by hand")).toBeNull();
    // Row 4261: with no refund status on the order the sweep still owns the row, so the screen
    // says what the automatic pass does and does not claim the order recorded nothing.
    expect(screen.getByText(/The automatic pass settles it within a day, or hands it to a person if it cannot/)).toBeTruthy();
    expect(screen.queryByText(/does not record what has already been returned on this case/)).toBeNull();
    expect(screen.getByText("cannot be priced")).toBeTruthy();
  });

  it("says what the automatic pass does on an unprovable row the sweep still owns", async () => {
    // Row 4261. `pending` is the sweep's: it settles the figure within a day or hands the cap to a
    // person, so the row promises that pass rather than a reload, and does not tell a support person
    // the order recorded nothing - which would be a claim about a row that is still moving.
    for (const status of ["pending", null]) {
      getMock.mockResolvedValue(unprovableBody({ orderRefundStatus: status }));
      render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
      await waitFor(() => expect(screen.getByText("Refund state")).toBeTruthy());
      expect(screen.getByText(/The automatic pass settles it within a day, or hands it to a person if it cannot/)).toBeTruthy();
      expect(screen.queryByText(/does not record what has already been returned on this case/)).toBeNull();
      expect(screen.queryByText(/reload the page in a moment/)).toBeNull();
      expect(screen.queryByText("I paid this by hand")).toBeNull();
      cleanup();
    }
  });

  const unprovableBody = (extra: any = {}) =>
    panelBody(handCase({ decisionAmountMinor: 30000, decidedAt: "2026-12-09T06:00:00.000Z" }), {
      refundSettledMinor: 25000,
      refundSettledBaseMinor: null,
      refundSettledAt: "2026-12-09T07:00:00.000Z",
      ...extra,
    });

  it("renders a row whose money cannot be priced the same way as a payload that never carried it", async () => {
    // Two ways to reach one gap. Either the order's money went back and the row cannot be
    // priced from it, or the response did not carry the field at all - an older server,
    // which the route's resolved number has since closed, so that arm is a shim and not a
    // state. An admin cannot act on the difference: both mean "check before you pay". So
    // they read the same, in the amount cell and in the case state, and the contract
    // violation the second one is gets caught by a spec on the response shape
    // (case-seller-read) rather than by a word or a colour on a money screen.
    getMock.mockResolvedValue(unprovableBody());
    render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
    await waitFor(() => expect(screen.getByText("Refund state")).toBeTruthy());
    expect(screen.getByText("Not on record")).toBeTruthy();
    expect(screen.getByText("cannot be priced")).toBeTruthy();
    cleanup();

    getMock.mockResolvedValue({ data: { case: handCase() } });
    render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
    await waitFor(() => expect(screen.getByText("Refund state")).toBeTruthy());
    expect(screen.getByText("Not on record")).toBeTruthy();
    expect(screen.getByText("cannot be priced")).toBeTruthy();
  });

  it("unprovable on an order that reads refunded with no marker behind it offers a close without a figure, and posts it", async () => {
    // This case used to run on a 250-on-300 row and pass, because the panel priced it from
    // the CASE's status (manual_pending, never "refunded"), so the completed-refund arm could
    // not fire and every no-base row fell to the refusal. Priced from the ORDER's status, 250
    // against 300 is 50.00 still owed - a payout, not a row nobody can price. The shape that
    // really is unprovable on a refunded order is the one the guard at order-status.ts:430
    // names: the status says the refund completed and the marker is absent, so nothing on the
    // row says how much money moved.
    getMock.mockResolvedValue(unprovableBody({ orderRefundStatus: "refunded", refundSettledMinor: 0 }));
    postMock.mockResolvedValue({ data: { settled: true, closedWithoutPayout: "provider_refund" } });
    render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
    await waitFor(() => expect(screen.getByText("Refund state")).toBeTruthy());

    expect(screen.queryByText("300.00 EGP")).toBeNull();
    expect(screen.queryByText("50.00 EGP")).toBeNull();
    expect(screen.queryByText("I paid this by hand")).toBeNull();
    // The paragraph states what the order reads and what the exit does, and never claims
    // where the money is: a zero marker cannot prove the buyer has it.
    expect(screen.getByText(/The order reads as refunded, so this case can be closed from here without a hand payout/)).toBeTruthy();
    // The paragraph's last clause is the one a reader acts on, and it is the one a rewrite would
    // drop: the exit records a settlement, it does not pay anybody. Asserted from that clause rather
    // than from the opening, because the opening is what this arm shares with its sibling.
    expect(screen.getByText(/recording it closes the case as settled, and it pays nobody/)).toBeTruthy();
    expect(screen.queryByText(/the money is already back with the buyer/)).toBeNull();
    // The half that tells this arm from its sibling, asserted rather than left to the clause both
    // arms now share. Both open with "does not record what has already been returned", so a swap of
    // the two sentences would keep every shared clause green: what separates them is that this arm
    // cannot price the case at all, and that its exit pays nobody.
    expect(screen.getByText(/so this screen cannot name a figure and cannot say how much is still owed/)).toBeTruthy();
    expect(screen.queryByText(/Check the provider before paying anything by hand/)).toBeNull();
    // The label over that cell must not name a payout the paragraph rules out: the only
    // exit here is the close that pays nobody, so the label names the exit.
    expect(screen.getByText("Settlement")).toBeTruthy();
    expect(screen.queryByText("Hand payout")).toBeNull();
    // Nothing was transferred, so the field must not ask for a transfer reference. The
    // route keeps whatever is typed as a note on the case (case-decision.ts, refunded branch).
    expect(screen.queryByText(/Transfer or receipt reference/)).toBeNull();
    expect(screen.getByText("Note for the case (optional)")).toBeTruthy();
    // This arm has no note under it, so its placeholder is the whole prompt: what to write as well
    // as where. Both arms changed in one cut, so both are pinned here.
    expect(
      (screen.getByLabelText("Note for the case (optional)") as HTMLInputElement).getAttribute("placeholder"),
    ).toBe("What you saw, and where");
    // Nothing is recorded as paid on this arm, so the reference is not required and
    // the label must not say it is (row 1442 asks for one only where money is recorded).
    expect(screen.queryByText(/\(required\)/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Note for the case (optional)"), { target: { value: "seen in Stripe" } });
    fireEvent.click(screen.getByText("Close without a hand payout"));
    expect(screen.getByText(/closes the case as settled without a hand payout/)).toBeTruthy();
    // And the confirmation says the same thing about the money in its own words: the click records a
    // settlement, and nothing leaves this screen. A close that pays nobody must not read as a payout
    // once the button is pressed, which is the sentence this holds.
    expect(screen.getByText(/It does not send any money/)).toBeTruthy();
    expect(screen.queryByText(/you paid/)).toBeNull();
    fireEvent.click(screen.getByText("Yes, close the case"));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    expect(postMock.mock.calls[0][0]).toBe("/order/api/cases/case-1/settle-refund");
    expect(postMock.mock.calls[0][1]).toEqual({ reference: "seen in Stripe" });
    await waitFor(() => expect(screen.getByText(/already paid this refund/)).toBeTruthy());

    // The arm that pays nobody still has to name what the case settled for: the cell read
    // the pricer's no-figure answer here, and 0.00 under "Refund amount" is the screen
    // saying a case settled for nothing. The note typed above is a note on the case, not a
    // transfer reference, so it is not printed under that label.
    expect(screen.getByText("Refund amount")).toBeTruthy();
    expect(screen.getByText("300.00 EGP")).toBeTruthy();
    expect(screen.queryByText(/Reference:/)).toBeNull();
  });

  it("unprovable on an order that is not refunded offers no click and says what the server says about reopening", async () => {
    // Offered: the sentence points at the control the server says exists.
    // Refused: the paragraph names the gap and no exit, and the refusal itself is stated once
    // below, in the route's own words - a second mention here made it the third on one screen.
    // Unknown: the sentence says the screen could not read it, and names no exit.
    const cases: Array<[any, RegExp, RegExp[]]> = [
      [{ available: true, refusal: null }, /reopen the case with the button below/, [/cannot be reopened either/]],
      [
        { available: false, refusal: { code: "CASE_EARNING_UNKNOWN", message: "The seller's earning for this order could not be found." } },
        /does not record what has already been returned on this case/,
        [/with the button below/, /cannot be reopened either/, /the reason is below/],
      ],
      [null, /could not read whether the case can be reopened/, [/with the button below/, /cannot be reopened either/]],
    ];
    // Row 4261: the absence sentence belongs to the statuses where a PERSON acts next - `manual`
    // and `manual_pending`. The sweep's `pending` and the unset status take their own sentence,
    // cased below, and `refunded` takes closeOnly.
    for (const status of ["manual", "manual_pending"]) {
      for (const [reopen, shown, absent] of cases) {
        getMock.mockResolvedValue(unprovableBody({ orderRefundStatus: status, reopen }));
        render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
        await waitFor(() => expect(screen.getByText("Refund state")).toBeTruthy());
        expect(screen.queryByText("Close without a hand payout")).toBeNull();
        expect(screen.queryByText("I paid this by hand")).toBeNull();
        expect(screen.getByText(shown)).toBeTruthy();
        // This arm's own continuation, and the absence of the sibling's: no click is offered here,
        // so the sentence sends the reader to the provider and to the reopen, and never to a close
        // that pays nobody.
        expect(screen.getByText(/Check the provider before paying anything by hand/)).toBeTruthy();
        expect(screen.queryByText(/cannot say how much is still owed/)).toBeNull();
        // The route's words appear once, in the reopen block, and never in the paragraph; the
        // block is dropped when the server sent no answer, so no heading stands over nothing.
        const refusalText = reopen?.refusal?.message;
        if (refusalText) expect(screen.getAllByText(new RegExp(refusalText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))).toHaveLength(1);
        if (reopen === null) expect(screen.queryByText("This case is decided")).toBeNull();
        else expect(screen.getByText("This case is decided")).toBeTruthy();
        for (const re of absent) expect(screen.queryByText(re)).toBeNull();
        expect(screen.queryByText(/settle the rest at the provider/)).toBeNull();
        expect(screen.queryByText(/allowed while the money back does not exceed/)).toBeNull();
        cleanup();
      }
    }
  });

  it("names no amount, and no state that says waiting, once the provider has covered the decision", async () => {
    // The route refuses this size rather than paying nothing and closing, so the
    // panel must not offer the click, must not say "waiting to be paid by hand"
    // three lines to the right of "No hand payout", and must not label the cell as
    // an instruction to pay.
    getMock.mockResolvedValue(panelBody(handCase(), { refundSettledMinor: 125000, refundSettledBaseMinor: 0 }));
    render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
    await waitFor(() => expect(screen.getByText("Refund state")).toBeTruthy());

    expect(screen.queryByText("1,250.00 EGP")).toBeNull();
    expect(screen.getByText(/already returned the whole of this decision/)).toBeTruthy();
    expect(screen.getByText("returned by the payment provider")).toBeTruthy();
    expect(refundStateCell()).toBe("returned by the payment provider");
    expect(screen.queryByText("Amount to pay the buyer")).toBeNull();
    expect(screen.queryByText("I paid this by hand")).toBeNull();
    expect(screen.queryByText("Yes, record the payout")).toBeNull();
  });

  it("names no figure on a response that does not carry the field, and never calls it covered", async () => {
    // A payload with no `refundSettledMinor` at all: an older server, which the route's
    // resolved number has since closed. It reads like the row that cannot be priced, and
    // what it must never do is borrow the state of a row the provider has already covered -
    // "already returned the whole of this decision" over a payload that said nothing would
    // tell a person the money is back when nothing on the response says so.
    getMock.mockResolvedValue({ data: { case: handCase() } });
    render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
    await waitFor(() => expect(screen.getByText("Refund state")).toBeTruthy());

    expect(screen.queryByText("1,250.00 EGP")).toBeNull();
    expect(screen.getByText("Not on record")).toBeTruthy();
    // The sentence is about the screen, not the order: the order may record the figure
    // perfectly and the server simply did not send it, so claiming the order does not record
    // it would be a claim about the row made from a gap in a response. The row that really
    // cannot be priced keeps the sentence about the order (see the legacy-row case above).
    expect(screen.getByText(/This screen was not given what has already been returned on this case/)).toBeTruthy();
    expect(screen.queryByText(/This order does not record what has already been returned/)).toBeNull();
    expect(screen.queryByText(/already returned the whole of this decision/)).toBeNull();
    // A refund state that says "Refund by hand" beside a refusal to name an amount
    // invites the transfer the sentence beside it forbids.
    expect(screen.getByText("cannot be priced")).toBeTruthy();
    expect(refundStateCell()).toBe("cannot be priced");
    expect(screen.queryByText("I paid this by hand")).toBeNull();
  });

  it("says no refund was agreed when the decision is zero, not that the provider paid it", async () => {
    // A zero decision falls into the same "nothing to pay" branch as a covered one,
    // and the two mean different things: one is a case decided with no money, the
    // other is money that came back a different way.
    const zero = handCase({ decisionAmountMinor: 0, refundOwedMinor: 0 });
    getMock.mockResolvedValue(panelBody(zero, { refundSettledMinor: 0, refundSettledBaseMinor: 0 }));
    render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
    await waitFor(() => expect(screen.getByText("Refund state")).toBeTruthy());

    expect(screen.getByText("no refund agreed")).toBeTruthy();
    expect(screen.queryByText("0.00 EGP")).toBeNull();
    expect(screen.queryByText("I paid this by hand")).toBeNull();
    // And the heading says so too. It read "Refund by hand" over this sentence - the covered row's
    // shape with the money risk removed, and with no action on the row to invite anyone to. The
    // heading, the sentence and the cell are three sentences about one fact now.
    expect(screen.getByRole("heading", { name: "Refund, no amount agreed" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Refund by hand" })).toBeNull();
    expect(screen.getByText(/there is nothing to pay by hand/)).toBeTruthy();
  });
});

// The panel priced every row from the CASE's status. A hand-payout case is `manual_pending`
// and never `refunded`, so the arm that prices a completed refund (`status === "refunded" &&
// !baseRecorded`, order-status.ts:454) could not fire on this screen at all: every no-base
// row fell to the refusal below it. The price function was right the whole time - the settle
// route hands it the order - and this panel handed it the case. Measured on a 200-on-300 row
// the function answers owed 10000, while the screen said the money was already back and
// offered a button that closes the case without a figure.
describe("a completed refund on a hand-payout case", () => {
  const completedRefund = (markerMinor: number, decisionMinor: number) =>
    panelBody(handCase({ decisionAmountMinor: decisionMinor, refundOwedMinor: decisionMinor }), {
      orderRefundStatus: "refunded",
      refundSettledMinor: markerMinor,
      refundSettledBaseMinor: null,
      refundSettledAt: "2026-12-10T09:00:00.000Z",
    });

  it("prices the 100.00 still owed on a 200-on-300 row instead of calling it unprovable", async () => {
    // The figure carries the money: 100.00 EGP is owed by hand, and this row used to read
    // "Not on record" under a sentence saying the money was already back with the buyer.
    getMock.mockResolvedValue(completedRefund(20000, 30000));
    render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
    await waitFor(() => expect(screen.getByText("Refund state")).toBeTruthy());

    expect(screen.getByText("Amount to pay the buyer")).toBeTruthy();
    expect(screen.getByText("100.00 EGP")).toBeTruthy();
    expect(screen.queryByText("Not on record")).toBeNull();
    expect(screen.queryByText("cannot be priced")).toBeNull();
    expect(screen.queryByText(/money is already back with the buyer/)).toBeNull();
  });

  it("does not offer to close the case without a figure on a row where a figure is owed", async () => {
    // The other half of the same defect: the close is the exit for a row with nothing to pay,
    // and on this row it would have closed a case over 100.00 EGP the buyer was owed.
    getMock.mockResolvedValue(completedRefund(20000, 30000));
    render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
    await waitFor(() => expect(screen.getByText("Amount to pay the buyer")).toBeTruthy());

    expect(screen.queryByText("Close without a hand payout")).toBeNull();
    expect(screen.queryByText(/can be closed from here without a hand payout/)).toBeNull();
  });

  it("describes an over-refund by its own figure instead of the whole of the decision", async () => {
    // 450 returned against a 300 decision: nothing is owed, and the row is covered. The
    // sentence said "the whole of this decision", which is true and hides the 150.00 the
    // buyer got beyond it - a person reading it cannot see that the money went back over.
    getMock.mockResolvedValue(completedRefund(45000, 30000));
    render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
    await waitFor(() => expect(screen.getByText("Refund state")).toBeTruthy());

    expect(screen.getByText(/has returned 450\.00 EGP to the buyer against a 300\.00 EGP decision/)).toBeTruthy();
    expect(screen.getByText(/150\.00 EGP more than was awarded/)).toBeTruthy();
    expect(screen.queryByText(/already returned the whole of this decision/)).toBeNull();
    expect(screen.getByText("No hand payout")).toBeTruthy();
    expect(screen.getByText("returned by the payment provider")).toBeTruthy();
    // The close is still offered here, and rightly: nothing is left to pay, the order reads
    // refunded, and closing without a payout is the only exit the row has (row 1326). The
    // guard this case does not touch is the one on a row that still owes money, above.
  });

  it("prefers the order's word for the refund when the case's word differs", async () => {
    // The sentence says "the order's refund reads X", so X has to be the order's. The case
    // row and the order disagree here on purpose: the case reads `partially_refunded` and
    // the order reads `refunded`. A sentence built from the case's word says "partially
    // refunded" over a refund the order says is finished - the wrong-source defect this cut
    // removes, in the one place the fix reads a fallback.
    getMock.mockResolvedValue(
      panelBody(
        handCase({ refundStatus: "partially_refunded", decisionAmountMinor: 30000, decisionOutcome: "partial_refund" }),
        {
          orderRefundStatus: "refunded",
          refundSettledMinor: 30000,
          refundSettledBaseMinor: 0,
          refundSettledAt: "2026-12-10T09:00:00.000Z",
        },
      ),
    );
    render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
    await waitFor(() => expect(screen.getByText(/the order's refund reads/)).toBeTruthy());

    expect(screen.getByText(/the order's refund reads "Refund issued"/)).toBeTruthy();
    expect(screen.queryByText(/the order's refund reads "partially refunded"/)).toBeNull();
  });

  it("falls back to the case's own word when the server sends no order status", async () => {
    // The fallback's only shape: an older server whose payload carries no
    // `orderRefundStatus`, on a case row that does carry a status. Without the fallback the
    // sentence reads "no refund" - `stateWords(null)` - which is a false fact about a row
    // that has one. The row is `partially_refunded` rather than `manual_pending` because
    // `manual_pending` is the waiting branch (:410) and never reaches this sentence.
    getMock.mockResolvedValue(
      panelBody(
        handCase({ refundStatus: "partially_refunded", decisionAmountMinor: 30000, decisionOutcome: "partial_refund" }),
        { refundSettledMinor: 10000, refundSettledBaseMinor: 0, refundSettledAt: "2026-12-10T09:00:00.000Z" },
      ),
    );
    render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
    await waitFor(() => expect(screen.getByText(/the order's refund reads/)).toBeTruthy());

    // The capitalised form, because one cell carries one style: this assertion moved with the rule
    // rather than being edited to match whatever the code happened to print.
    expect(screen.getByText(/the order's refund reads "Partially refunded"/)).toBeTruthy();
    expect(screen.queryByText(/the order's refund reads "no refund"/)).toBeNull();
  });
});

// What the money cell says once the money has moved. The pricer answers `covered` on a
// settled payout - the marker is at the decision and no base was kept - so the cell read
// "No hand payout" under a label that said "Refund amount", on the row where a person had
// just recorded paying. On a legacy row it read "Not on record". Both refuse a figure for
// money the screen itself has recorded.
describe("the figure once the money has moved", () => {
  it("prints the amount the payout recorded, not the pricer's no-hand-payout", async () => {
    let reads = 0;
    getMock.mockImplementation(() => {
      reads += 1;
      if (reads === 1)
        return Promise.resolve(
          panelBody(handCase(), { refundSettledMinor: null, refundSettledBaseMinor: null }),
        );
      return Promise.resolve({
        data: {
          case: handCase({ refundStatus: "refunded" }),
          refundSettledMinor: 125000,
          refundSettledBaseMinor: null,
          refundSettledAt: "2026-12-10T09:00:00.000Z",
          orderRefundStatus: "refunded",
        },
      });
    });
    postMock.mockResolvedValue({ data: { settled: true } });

    render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
    await waitFor(() => expect(screen.getByText("Refund state")).toBeTruthy());
    fireEvent.change(screen.getByLabelText(/Transfer or receipt reference/), { target: { value: "TRX-9" } });
    fireEvent.click(screen.getByText("I paid this by hand"));
    fireEvent.click(screen.getByText("Yes, record the payout"));

    await waitFor(() => expect(screen.getByText(/The ledger row and the case are written/)).toBeTruthy());
    expect(screen.getByText("Refund amount")).toBeTruthy();
    expect(screen.getByText("1,250.00 EGP")).toBeTruthy();
    expect(screen.queryByText("No hand payout")).toBeNull();
    // The reference the admin typed, still on the card. It is the only thing tying the ledger
    // row to a statement, the form that collected it is gone, and without it the card reads
    // paid with an amount and nothing to check the amount against.
    expect(screen.getByText(/Reference:/)).toBeTruthy();
    expect(screen.getByText("TRX-9")).toBeTruthy();
  });

  it("keeps the 250.00 a partly-settled row already showed, instead of printing the 300.00 decision after the record", async () => {
    // A regression guard, not a fix guard. Driven on the running stack at 48c7bbeb, this row
    // already reads "Amount to pay the buyer / 250.00 EGP" before the click - decision 300.00,
    // 200.00 returned before it, so 250.00 is what the panel prices and what the confirmation
    // says a person paid. The first version of this cut printed the decision once the payout
    // was recorded, which would have turned a correct 250.00 into a wrong 300.00 on a row that
    // was right: a false negative replaced by a false magnitude. The case with nothing
    // previously settled cannot see the difference, because there the two numbers are equal.
    let reads = 0;
    getMock.mockImplementation(() => {
      reads += 1;
      if (reads === 1)
        return Promise.resolve(
          panelBody(handCase({ decisionAmountMinor: 30000 }), {
            refundSettledMinor: 25000,
            refundSettledBaseMinor: 20000,
          }),
        );
      return Promise.resolve({
        data: {
          case: handCase({ decisionAmountMinor: 30000, refundStatus: "refunded" }),
          refundSettledMinor: 25000,
          refundSettledBaseMinor: null,
          refundSettledAt: "2026-12-10T09:00:00.000Z",
          orderRefundStatus: "refunded",
        },
      });
    });
    postMock.mockResolvedValue({ data: { settled: true } });

    render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
    await waitFor(() => expect(screen.getByText("250.00 EGP")).toBeTruthy());
    expect(screen.getByText("Amount to pay the buyer")).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Transfer or receipt reference/), { target: { value: "TRX-9" } });
    fireEvent.click(screen.getByText("I paid this by hand"));
    fireEvent.click(screen.getByText("Yes, record the payout"));

    await waitFor(() => expect(screen.getByText(/The ledger row and the case are written/)).toBeTruthy());
    expect(screen.getByText("Refund amount")).toBeTruthy();
    expect(screen.getByText("250.00 EGP")).toBeTruthy();
    expect(screen.queryByText("300.00 EGP")).toBeNull();
  });

  it("prints the amount on a case someone else settled while the page was open", async () => {
    // The taken arm, reached through the close that pays nobody: on this row there is no
    // figure to pay, so the only control that posts is the close, and another admin can
    // have settled the case between the read and the click. This screen never re-reads on a
    // 409, so the cell kept whatever it had - "Not on record" - while the sentence above it
    // said the case was settled.
    getMock.mockResolvedValue(
      panelBody(handCase(), {
        refundSettledMinor: 0,
        refundSettledBaseMinor: null,
        refundSettledAt: "2026-12-09T07:00:00.000Z",
        orderRefundStatus: "refunded",
      }),
    );
    postMock.mockRejectedValue({
      response: { status: 409, data: { message: "already settled", details: { reason: "already_settled" } } },
    });

    render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
    await waitFor(() => expect(screen.getByText("Not on record")).toBeTruthy());
    fireEvent.click(screen.getByText("Close without a hand payout"));
    fireEvent.click(screen.getByText("Yes, close the case"));

    await waitFor(() =>
      expect(screen.getByText(/Someone else settled this case while this page was open/)).toBeTruthy(),
    );
    expect(screen.getByText("1,250.00 EGP")).toBeTruthy();
    expect(screen.queryByText("Not on record")).toBeNull();
  });
});


it.each([
  ["provider_refund", "The payment provider had already paid this refund."],
  ["hand_payout_recorded", "A hand payout had already been recorded on this order."],
])("shows the recorded %s reason in plain words on a fresh read", async (reasonCode, sentence) => {
  getMock.mockResolvedValue(panelBody(handCase({ refundStatus: "manual_settled" }), {
    events: [{ kind: "refund_settled", reasonCode }],
  }));
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  expect(await screen.findByText(sentence)).toBeTruthy();
  expect(screen.queryByText(reasonCode)).toBeNull();
});

it("names no machine token when the close reason is one this build does not know", async () => {
  // Two writers close a case as settled today and both have a sentence above. The map had no arm
  // for a third, so a code outside it was printed raw - `third_writer_code` in the middle of a
  // sentence written for a person. The fallback says the one thing the screen knows: a reason was
  // recorded and this build does not recognise it. The snake_case assertion is the guard, because
  // the next writer to add a code should meet a sentence, not a token.
  getMock.mockResolvedValue(panelBody(handCase({ refundStatus: "manual_settled" }), {
    events: [{ kind: "refund_settled", reasonCode: "third_writer_code" }],
  }));
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  expect(
    await screen.findByText("The reason recorded for this close is not one this build recognises.")
  ).toBeTruthy();
  expect(screen.queryByText("third_writer_code")).toBeNull();
  expect(document.body.textContent ?? "").not.toMatch(/[a-z0-9]+_[a-z0-9]+/);
});

it("keeps the detailed settlement note without repeating its reason code", async () => {
  const note = "The payment provider had already paid this refund, so the case was closed as settled without a hand payout.";
  getMock.mockResolvedValue(panelBody(handCase({ refundStatus: "manual_settled" }), {
    events: [{ kind: "refund_settled", reasonCode: "provider_refund", note }],
  }));
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  expect(await screen.findByText(note)).toBeTruthy();
  expect(screen.queryByText("provider_refund")).toBeNull();
  expect(screen.queryByText("The payment provider had already paid this refund.")).toBeNull();
});

it("shows missing refund money as a note rather than a figure on a settled case", async () => {
  getMock.mockResolvedValue({ data: { case: handCase({ status: "decided", refundStatus: "manual_settled" }) } });
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  const fallback = await screen.findByText("Not on record");
  expect(screen.getByText("Refund amount").nextElementSibling).toBe(fallback);
  expect(fallback.classList.contains("text-amber-300")).toBe(false);
  expect(screen.queryByText("0.00 EGP")).toBeNull();
});

it("styles both no-record arms the same, in the muted slot rather than the figure slot", async () => {
  // The amber cell is the slot for a figure. Both arms that name no record print the same
  // words now, so neither may sit in it: two rows with identical text differing in colour
  // would be the distinction the words just stopped naming. Measured on both payloads in
  // one run, so a change that only fixes one arm cannot pass this.
  const unprovable = panelBody(handCase({ decisionAmountMinor: 30000, decidedAt: "2026-12-09T06:00:00.000Z" }), {
    refundSettledMinor: 25000,
    refundSettledBaseMinor: null,
    refundSettledAt: "2026-12-09T07:00:00.000Z",
  });
  for (const body of [unprovable, { data: { case: handCase() } }]) {
    getMock.mockResolvedValue(body);
    render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
    const cell = await screen.findByText("Not on record");
    // Neither of these is close-only, so both keep "Hand payout": their paragraph sends the
    // person to check the provider before paying anything by hand, which is a payout. The
    // close-only row is the one whose label has to change, and its own case pins that.
    expect(cell.previousElementSibling?.textContent).toBe("Hand payout");
    expect(cell.classList.contains("text-gray-300")).toBe(true);
    expect(cell.classList.contains("text-amber-300")).toBe(false);
    cleanup();
  }
});

// Row 2617. One money, one word, on one screen.
//
// The cell and the decided sentence read different fields: the cell printed the case's own refund
// status and the sentence printed the order's. After a real hand settle the order reads "refunded"
// and the case reads "manual_settled", so the panel said "paid" in one place and "manual settled" -
// the raw enum, dressed by nothing - in the other. Both now read the order's word with the case's as
// the fallback, and every state gets the label the shared vocabulary already has.
it("prints one word for the money after a hand settle, and it is the vocabulary's", async () => {
  getMock.mockResolvedValue(
    panelBody(handCase({ refundStatus: "manual_settled" }), {
      orderRefundStatus: "refunded",
      refundSettledMinor: 125000,
      refundSettledBaseMinor: 0,
      refundSettledAt: "2026-12-10T09:00:00.000Z",
    }),
  );
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await screen.findByText("Refund state");
  await waitFor(() => expect(screen.getByText(/the order's refund reads/)).toBeTruthy());

  // The cell holds the refund's state, its label says which field that is, and the word is the one
  // `refundLabelFor` gives that state rather than the enum's own words.
  expect(refundStateCell()).toBe("Refund issued");
  expect(screen.queryByText(/manual settled/)).toBeNull();
  // The sentence quotes the same word, because it asks the same question of the same field.
  expect(screen.getByText(/the order's refund reads "Refund issued"/)).toBeTruthy();
});

it("dresses a state the panel never used to name, from the same vocabulary", async () => {
  getMock.mockResolvedValue(panelBody(handCase({ refundStatus: "failed" })));
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await screen.findByText("Refund state");

  // "failed" was the fallthrough: the enum with the underscores swapped. The vocabulary's word is
  // what an admin reads now, and it is the same word the order list uses for that state.
  expect(refundStateCell()).toBe("Refund failed");
  expect(screen.queryByText("failed")).toBeNull();
});

// Row 2617, the settled half. On a reload `recorded` and `taken` are both false, so the amount cell
// fell to the pricer's `covered` arm and printed "No hand payout" under a card whose own log line
// said a hand payout had been recorded on that order.
//
// The signal is the case read's `handPayoutRecorded`, which is the settle route's own `cod_settlement`
// debit - a positive recorded fact. The case status cannot carry it: three writers set
// `manual_settled` and two of them pay nobody, and this read strips `refundCloseReason`.
//
// The ledger also decides who paid. Four shapes, and the word and the sentence above it are asserted
// together in each, because that pair is what can disagree: a word decided by the ledger under a
// sentence that attributes it to the order is a false attribution.
describe("a settled hand payout, read from the settle route's own ledger row", () => {
  const settled = (moneyExtra: any = {}) =>
    panelBody(handCase({ refundStatus: "manual_settled" }), {
      refundSettledMinor: 125000,
      refundSettledAt: "2026-12-10T09:00:00.000Z",
      refundSettledBaseMinor: 0,
      ...moneyExtra,
    });

  const mount = async (body: any) => {
    getMock.mockResolvedValue(body);
    render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
    await screen.findByText("Refund state");
  };

  it("says a person paid, on the ledger's word, when the order also reads refunded", async () => {
    await mount(settled({ handPayoutRecorded: true, orderRefundStatus: "refunded" }));

    expect(refundStateCell()).toBe("Refund paid by hand");
    expect(
      screen.getByText(/this case records a hand payout: its refund reads "Refund paid by hand"/),
    ).toBeTruthy();
    // The sentence may not hand that word to the order: the order reads "refunded" here.
    expect(screen.queryByText(/the order's refund reads/)).toBeNull();
    // And no retraction of what the sentence just said: this row is one a person paid by hand.
    expect(screen.queryByText(/Nothing is paid by hand from this screen/)).toBeNull();
    expect(amountCell()).toBe("1,250.00 EGP");
  });

  it("says a person paid when the order says nothing at all", async () => {
    await mount(settled({ handPayoutRecorded: true, orderRefundStatus: null }));

    expect(refundStateCell()).toBe("Refund paid by hand");
    expect(
      screen.getByText(/this case records a hand payout: its refund reads "Refund paid by hand"/),
    ).toBeTruthy();
    expect(amountCell()).toBe("1,250.00 EGP");
  });

  it("claims no hand payout on the lost-chargeback close, and does not dress it as one", async () => {
    // case-decision.ts:737-741 settles the case and clears the ORDER's status to null, so the state
    // word used to fall back to the case's `manual_settled` and print "Refund paid by hand" in the
    // cell and in the sentence above, over a log line saying it was not paid by hand.
    await mount(settled({ handPayoutRecorded: false, orderRefundStatus: null }));

    expect(refundStateCell()).toBe("Refund issued");
    expect(screen.queryByText(/Refund paid by hand/)).toBeNull();
    expect(screen.getByText(/the order's refund reads "Refund issued"/)).toBeTruthy();
    expect(amountCell()).toBe("1,250.00 EGP");
    expect(screen.queryByText("No hand payout")).toBeNull();
  });

  it("keeps the provider-paid close's own figure and its order word", async () => {
    // case-decision.ts:897-909 settles the case with the order already reading refunded. Nothing
    // here claims a hand payout either, and the figure the row records is the answer.
    await mount(settled({ handPayoutRecorded: false, orderRefundStatus: "refunded" }));

    expect(refundStateCell()).toBe("Refund issued");
    expect(screen.getByText(/the order's refund reads "Refund issued"/)).toBeTruthy();
    // The reassurance still belongs on this arm: nothing was paid by hand here.
    expect(screen.getByText(/Nothing is paid by hand from this screen/)).toBeTruthy();
    expect(amountCell()).toBe("1,250.00 EGP");
    expect(screen.queryByText(/Refund paid by hand/)).toBeNull();
    expect(screen.queryByText("No hand payout")).toBeNull();
  });
});

// Row 2617, the waiting arm. A case can read `manual_pending` again with the settle route's debit
// still on it: the reinstated-refund path moves a settled case back to waiting when the dispute
// behind it is won, and the ledger row from the payout stays. The waiting arms answered before the
// flag was ever consulted, so the card named the provider as the payer of money a person paid.
it("does not hand a recorded payout to the provider when the case is waiting again", async () => {
  getMock.mockResolvedValue(
    panelBody(handCase(), {
      refundSettledMinor: 125000,
      refundSettledBaseMinor: 0,
      handPayoutRecorded: true,
      orderRefundStatus: null,
    }),
  );
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await screen.findByText("Refund state");

  expect(refundStateCell()).toBe("Refund paid by hand");
  expect(screen.queryByText("returned by the payment provider")).toBeNull();
});

// Row 2789. The panel prints its own amount line under a log entry, and stands it down when the
// entry's sentence already names the figure - otherwise a set on the case timeline reads
// "A refund of 900.00 EGP was recorded on this order" with 900.00 EGP printed again underneath it.
// The suppression is a conjunct inside the render condition (CaseRefundPanel.tsx), and until this
// case nothing rendered the shape that fires it: the words spec pins the sentence through the
// helper, not the screen, so removing the conjunct left every panel spec green.
it("prints a set's figure once, because the sentence already names it", async () => {
  getMock.mockResolvedValue(
    panelBody(handCase(), {
      events: [
        {
          id: "ev-1",
          kind: "refund_attributed",
          at: "2026-12-09T06:05:00.000Z",
          actorType: "admin",
          // The set shape: the refund the event attributes, and the owed figure it moved from
          // nothing to this amount. The decision above it is 1,250.00, so the only place this
          // figure can come from is the timeline entry.
          amountMinor: 90000,
          metadata: { refundOwedMinor: { from: null, to: 90000 } },
        },
      ],
    }),
  );
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await screen.findByText("What has happened on this case");

  const log = screen.getByText("What has happened on this case").parentElement!.querySelector("ol")!;
  const text = log.textContent ?? "";
  // The sentence is the one that names the figure, so this is the arm that suppresses the line.
  expect(text).toContain("A refund of 900.00 EGP was recorded on this order");
  // Exactly once: the sentence's own mention, and no second line under it.
  expect(text.split("900.00 EGP").length - 1).toBe(1);
});

// The row above pins that the set's own figure is not printed twice. This pins the stronger
// property the same conjunct is responsible for: the log prints no figure but the sentence's own.
// A count of one string cannot see a second, different figure - a line printing the decision's
// 1,250.00 under a sentence naming the event's 900.00 leaves the count at one and tells a reader
// the wrong number on a money screen. So this reads every figure in the log and requires the list
// to be exactly the one the sentence names.
//
// To prove this case is alive it takes TWO edits, not one, and a reader who tries one will watch
// it stay green and conclude it is dead. The printed amount alone is invisible: with
// `refundAttributedFigure(event) === null` in place the line never renders for this event, so
// whatever it would print is never on screen. The figure can only be wrong once the line is on
// screen, so the mutation is that conjunct removed AND the printed amount swapped for the
// decision's. Measured that way it fails with a second entry in the list, and the count-of-one
// case above stays green - which is the gap this case exists to close.
it("prints no figure in the log but the one its sentence names", async () => {
  getMock.mockResolvedValue(
    panelBody(handCase(), {
      events: [
        {
          id: "ev-1",
          kind: "refund_attributed",
          at: "2026-12-09T06:05:00.000Z",
          actorType: "admin",
          amountMinor: 90000,
          metadata: { refundOwedMinor: { from: null, to: 90000 } },
        },
      ],
    }),
  );
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await screen.findByText("What has happened on this case");

  const log = screen.getByText("What has happened on this case").parentElement!.querySelector("ol")!;
  const text = log.textContent ?? "";
  // Every figure the log prints, in the format the panel prints money in. The decision on this
  // case is 1,250.00, so a line echoing the decision instead of the event lands here as a second
  // entry and the case fails.
  expect(text.match(/\d[\d,]*\.\d{2} EGP/g) ?? []).toEqual(["900.00 EGP"]);
});

// Row 2788. The close the panel offers on a refunded order is refused by the route when another case
// on the same order was settled by the hand payout recorded on it (`hand_payout_second_case`). The
// read now sends that refusal's own sentence in `handPayoutBlocked`, so the panel withholds the
// close instead of promising a click the route answers with a refusal. The read's computation is
// cased in case-read-close-second-case.spec.ts; this pins what the screen does with it.
it("offers no close on a row the read says was settled by another case", async () => {
  getMock.mockResolvedValue(
    panelBody(handCase({ decisionAmountMinor: null, refundOwedMinor: null }), {
      handPayoutBlocked: HAND_PAYOUT_SECOND_CASE_MESSAGE,
      orderRefundStatus: "refunded",
      refundSettledMinor: 125000,
      refundSettledBaseMinor: 0,
    }),
  );
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await screen.findByText("Refund, not payable by hand");

  expect(screen.getByText(HAND_PAYOUT_SECOND_CASE_MESSAGE)).toBeTruthy();
  expect(screen.queryByText("Close without a hand payout")).toBeNull();
  expect(screen.queryByText(/can be closed from here without a hand payout/)).toBeNull();
});

// A payout can be smaller than the decision: the settle route takes an amount, so part of it can come
// back and the rest stay owed. That row carries money returned AND an outstanding figure at once,
// which could not happen while a hand payout was whole-or-nothing - and the panel printed "Refund paid
// by hand" beside "Amount to pay the buyer 50.00 EGP" over a sentence saying the refund "has not been
// paid out yet", about money that had come back.
//
// The returned figure is everything that settled since the decision - the order's marker less the base
// it stood at when the decision wrote its cap - so it can be money from the provider, from a person, or
// from both on one row. That is why neither the word nor the sentence calls it a hand payment: on the
// row below, 30.00 was paid by hand and 20.00 came back from the provider.
const partialCase = (
  settledMinor: number,
  handPayoutRecorded: boolean | undefined,
  handPayoutRecordedMinor?: number,
) =>
  panelBody(handCase({ decisionAmountMinor: 8000, refundOwedMinor: 8000 }), {
    orderRefundStatus: "manual_pending",
    refundSettledMinor: settledMinor,
    refundSettledBaseMinor: 0,
    refundSettledAt: "2026-12-10T06:00:00.000Z",
    ...(handPayoutRecorded === undefined ? {} : { handPayoutRecorded }),
    ...(handPayoutRecordedMinor === undefined ? {} : { handPayoutRecordedMinor }),
  });

const cellUnder = (label: string): string =>
  screen.getByText(label).parentElement?.querySelector("dd")?.textContent ?? "";

it("says how much of the decision has come back and how much is still owed", async () => {
  getMock.mockResolvedValue(partialCase(3000, true));
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByText("Amount to pay the buyer")).toBeTruthy());

  // Both facts are real on this row, so the screen says both rather than picking one.
  expect(cellUnder("Refund state")).toBe("Refund partly settled");
  expect(cellUnder("Amount to pay the buyer")).toBe("50.00 EGP");
  // Each figure carries the word it belongs to, so the remainder cannot be read as the whole decision.
  expect(
    screen.getByText(
      /part of it has come back: 30\.00 EGP of this decision is recorded as returned, and 50\.00 EGP is still owed/,
    ),
  ).toBeTruthy();
  // The sentence this row used to print claimed nothing had come back, about money that had.
  expect(screen.queryByText(/has not been paid out yet/)).toBeNull();
  // And it names no sender: the figure is the marker's movement, which the provider can make too.
  expect(screen.queryByText(/recorded as paid/)).toBeNull();
  expect(screen.queryByText(/paid by hand: /)).toBeNull();
});

it("prices a row the provider partly returned as the marker's movement, not as a hand payment", async () => {
  // The row the reviewer drove: 20.00 back from the provider and 30.00 paid by hand, so 50.00 of the
  // decision is returned and 30.00 is still owed. A sentence that called the 50.00 "paid by hand" - or
  // subtracted only the hand part - would disagree with the case's own event about the same money.
  getMock.mockResolvedValue(partialCase(5000, true));
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByText("Amount to pay the buyer")).toBeTruthy());

  expect(cellUnder("Refund state")).toBe("Refund partly settled");
  expect(cellUnder("Amount to pay the buyer")).toBe("30.00 EGP");
  expect(
    screen.getByText(
      /part of it has come back: 50\.00 EGP of this decision is recorded as returned, and 30\.00 EGP is still owed/,
    ),
  ).toBeTruthy();
  // The returned figure is the marker's movement, not a hand payment: the case's own event is the only
  // record of who sent the 30.00, and the panel does not claim the 50.00 for a person.
  expect(screen.queryByText(/recorded as paid/)).toBeNull();
});

it("names what a person paid when the read answered the figure, and keeps the total as the total", async () => {
  // The row this cut exists for: 20.00 back from the provider and 30.00 paid by hand. Before the
  // figure travelled, the sentence could only say 50.00 had come back and name no sender.
  getMock.mockResolvedValue(partialCase(5000, true, 3000));
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByText("Amount to pay the buyer")).toBeTruthy());

  expect(cellUnder("Refund state")).toBe("Refund partly settled");
  expect(cellUnder("Amount to pay the buyer")).toBe("30.00 EGP");
  expect(
    screen.getByText(
      /a person is recorded as having paid 30\.00 EGP of this decision by hand, 50\.00 EGP of it is recorded as returned in all, and 30\.00 EGP is still owed/,
    ),
  ).toBeTruthy();
});

it("falls back to the unnamed sentence on a payload that carries no figure", async () => {
  // The same row from a read that did not answer the figure - an older payload, or a lookup that
  // failed. The sentence must not print a figure nobody measured, so it says what it always said.
  getMock.mockResolvedValue(partialCase(5000, true));
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByText("Amount to pay the buyer")).toBeTruthy());

  expect(
    screen.getByText(
      /part of it has come back: 50\.00 EGP of this decision is recorded as returned, and 30\.00 EGP is still owed/,
    ),
  ).toBeTruthy();
  expect(screen.queryByText(/recorded as having paid/)).toBeNull();
  expect(screen.queryByText(/paid 0\.00 EGP/)).toBeNull();
});

it("says nothing has been paid when the ledger names a payer and no money has come back", async () => {
  // A payer name is not a payment. The ledger's yes can sit on a row whose marker has not moved - the
  // debit is written against the case, not against the decision's clock - and on that row the sentence
  // that says nothing has come back is the true one.
  getMock.mockResolvedValue(partialCase(0, true));
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByText("Amount to pay the buyer")).toBeTruthy());

  expect(cellUnder("Refund state")).toBe("Refund by hand");
  expect(cellUnder("Amount to pay the buyer")).toBe("80.00 EGP");
  expect(screen.getByText(/has not been paid out yet/)).toBeTruthy();
  expect(screen.queryByText(/part of it has come back/)).toBeNull();
});

it("keeps the not-paid-yet sentence on a waiting row the ledger names no payer for", async () => {
  // The same row with no payout behind it: nothing of this decision has gone back, so the sentence
  // that says so is true and the partial word would be a claim about money nobody sent.
  getMock.mockResolvedValue(
    panelBody(handCase({ decisionAmountMinor: 8000, refundOwedMinor: 8000 }), {
      orderRefundStatus: "manual_pending",
      refundSettledMinor: 0,
      refundSettledBaseMinor: 0,
      handPayoutRecorded: false,
    }),
  );
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByText("Amount to pay the buyer")).toBeTruthy());

  expect(cellUnder("Refund state")).toBe("Refund by hand");
  expect(cellUnder("Amount to pay the buyer")).toBe("80.00 EGP");
  expect(screen.getByText(/has not been paid out yet/)).toBeTruthy();
  expect(screen.queryByText(/part of it has been paid/)).toBeNull();
});

it("keeps the paid-by-hand word when the decision is covered, not partly paid", async () => {
  // A case moved back to waiting with its payout already on the ledger: the whole decision went
  // back, so nothing is owed and the word may not become "partly".
  getMock.mockResolvedValue(
    panelBody(handCase({ decisionAmountMinor: 8000, refundOwedMinor: 8000 }), {
      orderRefundStatus: "manual_pending",
      refundSettledMinor: 8000,
      refundSettledBaseMinor: 0,
      handPayoutRecorded: true,
    }),
  );
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByText("Refund state")).toBeTruthy());

  expect(cellUnder("Refund state")).toBe("Refund paid by hand");
  expect(screen.queryByText(/part of it has been paid/)).toBeNull();
});

// The read is on every order-page view, and its failures are not one thing. The catch
// used to draw nothing for all three: a starved or broken read looked exactly like an
// order with no case, so an admin saw an empty panel and was told, by the emptiness,
// that there was nothing to decide. These three cases are that arm - each one reds if
// the catch goes back to `setRow(null)` and nothing else.
it("says the read was refused when the case read is throttled", async () => {
  getMock.mockRejectedValue({ response: { status: 429 } });
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));

  await waitFor(() => expect(screen.getByText(/too many case reads from this account/)).toBeTruthy());
  // The sentence has to say what the state is not, because "empty" and "refused" are the
  // two states this arm exists to tell apart.
  expect(screen.getByText(/not the same as there being no case on this order/)).toBeTruthy();
  // And it is not the case screen: nothing here claims a refund state or an amount.
  expect(screen.queryByText("Refund state")).toBeNull();
  expect(screen.queryByText("Amount to pay the buyer")).toBeNull();
});

it("says the read failed rather than that the order has no case", async () => {
  getMock.mockRejectedValue({ response: { status: 500 } });
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));

  await waitFor(() =>
    expect(screen.getByText(/This order's case could not be read\. That is not the same as there being no case/)).toBeTruthy(),
  );
  expect(screen.getByText(/nothing here says whether one exists/)).toBeTruthy();
  expect(screen.queryByText("Refund state")).toBeNull();
  expect(screen.queryByText("Amount to pay the buyer")).toBeNull();
});

it("stays silent on a 404, which is the one failure that does mean no case", async () => {
  getMock.mockRejectedValue({ response: { status: 404 } });
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  // Every assertion below is a negative, and a negative inside `waitFor` resolves on its
  // first check - while the panel is still loading and returns null, before the rejected
  // read has been handled at all. So this case passed against a panel that printed the
  // failure sentence on a 404, which the reviewer measured. `act` flushes the promise and
  // the state updates it causes, so the negatives are asked of a panel that has settled.
  await act(async () => {});

  // 404 is the route saying this order has no case, so the panel is correctly empty -
  // and it must not print either of the two sentences above over it.
  expect(screen.queryByText(/could not be read/)).toBeNull();
  expect(screen.queryByText("Refund state")).toBeNull();
  expect(screen.queryByText(/too many case reads from this account/)).toBeNull();
});

describe("the heading is a claim, and it reads the same figure as the sentence under it", () => {
  // Two sentences on one screen disagreed about whether the money had moved. On a row the payment
  // provider had already covered, the heading said "Refund by hand" - the first thing an operator
  // reads - directly over a sentence saying the provider had returned the whole decision and there
  // was nothing to pay by hand, with the state cell below reading "returned by the payment
  // provider". Acting on the heading pays the buyer twice, which is the one mistake this panel
  // exists to prevent.
  it("says the money came back through the provider when it did, and never invites a hand payout there", async () => {
    wire(order({ refundStatus: "refunded" }), handCase(), {
      refundSettledMinor: 125000,
      refundSettledBaseMinor: 0,
      orderRefundStatus: "refunded",
    });
    render(React.createElement(OrderPage));

    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Refund, returned by the payment provider" })).toBeTruthy(),
    );
    // The sentence under it, the state cell beside it, and the heading all say the same thing.
    expect(screen.getByText(/has already returned the whole of this decision/)).toBeTruthy();
    expect(refundStateCell()).toBe("returned by the payment provider");
    expect(screen.queryByRole("heading", { name: "Refund by hand" })).toBeNull();
    expect(screen.queryByText(/pay the buyer, then record it here/)).toBeNull();
  });

  it("still invites the hand payout on a cash row that owes the whole decision", async () => {
    // The other half of the same rule: the heading must not go quiet where a person really does
    // have to pay. A cash row with nothing settled keeps its word, its figure and its instruction.
    wire(order({ refundStatus: "manual_pending" }), handCase());
    render(React.createElement(OrderPage));

    await waitFor(() => expect(screen.getByRole("heading", { name: "Refund by hand" })).toBeTruthy());
    expect(screen.getByText(/has not been paid out yet/)).toBeTruthy();
    expect(screen.getByText("Amount to pay the buyer")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Refund, returned by the payment provider" })).toBeNull();
  });
});

