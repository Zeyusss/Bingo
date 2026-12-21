/**
 * @jest-environment jsdom
 */
// The buyer's order page for a cash order.
//
// refundStatusOf answers null for a cash order on purpose: nothing was paid
// online, and the dispute cancel still records a "manual" row on the order
// because the cash sits with the seller. That guard is what stops a cash buyer
// reading a sentence about a statement refund. The cost of it was that a cash
// order whose case had been decided showed a total and no money line at all,
// while the case page showed the case row's state in the cash voice.
//
// These cases pin three shapes: the case row speaks when there is one, the order's
// own "manual" speaks when there is not, and the guard still stops a cash order from
// borrowing the card's words.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

// The App Router reuses this component for the same route, so a case below rerenders
// it with a different orderId rather than mounting a second page. The mock reads the
// current one so that rerender is the thing being tested.
let mockOrderId = "64b7f0f0f0f0f0f0f0f0f0f0";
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

const cashOrder = {
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  status: "Cancelled",
  paymentMethod: "Cash on delivery",
  total: 500,
  items: [],
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
};

// `handPayoutRecorded` goes on the response root, beside `case`, because that is where the case route
// sends it: it is derived from the ledger rather than a column on the case row. Writing it inside the
// case object is how these fixtures used to agree with a page that read it there, while the real route
// put it somewhere else and the buyer's payer sentence was suppressed in every state (row 2653).
const route = (order: any, caseRow: any | "missing", handPayoutRecorded?: boolean) =>
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) {
      if (caseRow === "missing") {
        throw Object.assign(new Error("no case"), { response: { status: 404 } });
      }
      return {
        data: { case: caseRow, ...(handPayoutRecorded === undefined ? {} : { handPayoutRecorded }) },
      };
    }
    if (String(url).includes("/help-request/")) {
      return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    }
    return { data: { order } };
  });

afterEach(cleanup);

it("prints the case row's cash sentence for a cash order the case decided", async () => {
  route(cashOrder, { id: "case-1", status: "decided", refundStatus: "manual_settled" }, true);

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Refund:/)).toBeTruthy());
  // The copy module's sentence, in the voice of money already handed over. This is the positive control
  // for the reader: a settle the ledger recorded prints the hand-paid sentence on the buyer's page.
  expect(screen.getByText("Our team has paid this refund to you.")).toBeTruthy();
  // Not the card voice: this buyer never sent a card payment, so nothing about a
  // statement can be true of them.
  expect(screen.queryByText(/statement/)).toBeNull();
});

it("prints the promise, not the payment, for a cash refund that is still owed", async () => {
  route(cashOrder, { id: "case-1", status: "decided", refundStatus: "manual_pending" });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Refund:/)).toBeTruthy());
  expect(screen.getByText(/You will still be refunded/)).toBeTruthy();
  expect(screen.queryByText("Our team has paid this refund to you.")).toBeNull();
});

it("prints the shared manual-refund sentence on a card order's page", async () => {
  route({ ...cashOrder, paymentMethod: "Credit Card", refundStatus: "manual" }, "missing");

  render(<OrderPage />);

  // The owed sentence, spelled out here rather than imported: this case pinned the refusal wording
  // until the cut that stopped the manual arm claiming an attempt was made, and a spec that reads
  // the constant it is testing asserts nothing about the words the buyer sees.
  await waitFor(() => expect(screen.getByText(/The money is still owed to you\. Our team pays these back by hand rather than through your payment method\./)).toBeTruthy());
});

// The settled-to-total shape, found by rendering at master 45558495: the money block stood down
// because nothing was left to collect, the refund line is silent on a cash row, and the fold reads
// a cash order as unpaid for its whole life - so the only sentence left told the buyer to pay on
// arrival for cash that had already come back. Both lines are pinned here: the sentence that must
// print, and the instruction that must not.
it("says the full cash came back instead of telling the buyer to pay on arrival", async () => {
  route(
    {
      ...cashOrder,
      status: "Pending",
      total: 80,
      refundSettledMinor: 8000,
      state: {
        status: "Pending",
        deliveryStatus: "Processing",
        moneyState: "unpaid",
        headline: "placed",
        paymentTerms: "cod",
        problemOpen: false,
        problemResolved: false,
        caseOpen: false,
        refundedMinor: 0,
        unknownKinds: [],
      },
    },
    "missing",
  );

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Total Paid:/)).toBeTruthy());
  // The block answers with the figure that came back, and the fold's instruction is gone.
  expect(
    screen.getByText(/Nothing left to pay: the full 80 EGP came back to you in cash\./),
  ).toBeTruthy();
  expect(screen.queryByText(/You pay when it arrives/)).toBeNull();
});

// The same shape as the service actually serves: the headline arrives with an empty sentence, so
// the block's comparison has no text to work with and this path used to refill the instruction
// from the status view. The reviewer found it by adding exactly this field to the case above.
it("does not refill the cash instruction when the headline arrives with no sentence", async () => {
  route(
    {
      ...cashOrder,
      status: "Pending",
      total: 80,
      refundSettledMinor: 8000,
      orderHeadline: { label: "Order placed", sentence: "", buyerUpdate: false },
      state: {
        status: "Pending",
        deliveryStatus: "Processing",
        moneyState: "unpaid",
        headline: "placed",
        paymentTerms: "cod",
        problemOpen: false,
        problemResolved: false,
        caseOpen: false,
        refundedMinor: 0,
        unknownKinds: [],
      },
    },
    "missing",
  );

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Total Paid:/)).toBeTruthy());
  expect(
    screen.getByText(/Nothing left to pay: the full 80 EGP came back to you in cash\./),
  ).toBeTruthy();
  expect(screen.queryByText(/You pay when it arrives/)).toBeNull();
});

it("prints no refund line for a cash order with no case", async () => {
  route(cashOrder, "missing");

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Order total/)).toBeTruthy());
  expect(screen.queryByText(/Refund:/)).toBeNull();
});

// The state a buyer is in right after cancelling a cash order, or after a dispute
// resolves: the order's own row carries "manual" and no case was ever opened. The
// cancel path writes "manual" only for cash that was collected, and the dispute
// path only for a paid order, so it is money the seller holds and still owes - the
// same promise the manual_pending case state makes.
it("prints the promise for a cash order whose own row says manual, with no case", async () => {
  route({ ...cashOrder, refundStatus: "manual" }, "missing");

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Refund:/)).toBeTruthy());
  expect(screen.getByText(/You will still be refunded/)).toBeTruthy();
  // Not the card voice, and not the paid voice: the money has not been handed back.
  expect(screen.queryByText(/statement/)).toBeNull();
  expect(screen.queryByText("Our team has paid this refund to you.")).toBeNull();
});

// The other half of that row: an order with no refundStatus and no case says
// nothing about money, which is what it said before.
it("prints no refund line for a cash order with no case and no refund status", async () => {
  route({ ...cashOrder, refundStatus: null }, "missing");

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Order total/)).toBeTruthy());
  expect(screen.queryByText(/Refund:/)).toBeNull();
});

// With a case row the case speaks, even when the order's own row also says manual:
// one definition of the money, and the case row is the newer one.
it("keeps the case row's sentence when the order row also says manual", async () => {
  route({ ...cashOrder, refundStatus: "manual" }, { id: "case-1", status: "decided", refundStatus: "manual_settled" }, true);

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText("Our team has paid this refund to you.")).toBeTruthy());
  expect(screen.getByText(/Refund:/)).toBeTruthy();
  expect(screen.queryByText(/You will still be refunded/)).toBeNull();
});

// The state that was the lie (row 2617): a case at `manual_settled` with no settle-route debit behind
// it. Three writers set that state and two pay nobody - the lost-chargeback close and the provider-paid
// close - so the case row may not name a payer here. The order's own row answers instead, and its word
// for a hand refund still owed is the true one.
it("does not print the case row's paid sentence when no hand payout is recorded", async () => {
  route(
    { ...cashOrder, refundStatus: "manual" },
    { id: "case-1", status: "decided", refundStatus: "manual_settled" },
    false,
  );

  render(<OrderPage />);

  // The case read and the order read both answer on the same tick, and the assertion below is the
  // absence of the case row's sentence - so the wait is for a second render after both landed, which
  // `waitFor` gives by polling until the label the order row prints is there twice over.
  await waitFor(() => expect(screen.getByText(/Refund:/)).toBeTruthy());
  await waitFor(() => expect(getMock).toHaveBeenCalledWith(expect.stringContaining("/cases/")));
  expect(screen.queryByText("Our team has paid this refund to you.")).toBeNull();
});

// Re-pinned 14 Dec, ruled: a card order whose stored status says refunded and which records no
// settled figure gets the third sentence, because the label is the record's word and the line is
// a claim about money. This case used to expect /is being processed/, which was never right for a
// row that says refunded.
it("prints the unrecorded-amount sentence for a card order's own refund status", async () => {
  route({ ...cashOrder, paymentMethod: "Credit Card", refundStatus: "refunded" }, "missing");

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Refund:/)).toBeTruthy());
  expect(screen.getByText(/cannot confirm it has reached your payment method yet/)).toBeTruthy();
});

// An open, undecided case carries no refund state, and a cash order can be cancelled
// while one is open: the case form refuses a cancelled order and an order that
// already has a refundStatus, but nothing stops the cancel after the case opens. So
// the order row has to speak when the case row answers nothing.
it("prints the order row's promise while an undecided case is open", async () => {
  route({ ...cashOrder, refundStatus: "manual" }, { id: "case-1", status: "open", refundStatus: null });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Refund:/)).toBeTruthy());
  expect(screen.getByText(/You will still be refunded/)).toBeTruthy();
  expect(screen.queryByText("Our team has paid this refund to you.")).toBeNull();
});

// The App Router reuses the page component when only the route parameter changes, so
// order B arrives as a rerender of order A's component. Before this fix the case row
// was never cleared on an orderId change, and the catch kept whatever it had, so B's
// page printed A's "Our team has paid this refund to you." above B's own refund line -
// two sentences about two different orders' money, one of them false.
it("never prints the previous order's refund sentence while the next order's case is in flight", async () => {
  route(cashOrder, { id: "case-1", status: "decided", refundStatus: "manual_settled" }, true);

  const view = render(<OrderPage />);
  await waitFor(() => expect(screen.getByText("Our team has paid this refund to you.")).toBeTruthy());

  // Order B: a cash order too, whose own order read answers at once and whose case
  // read is held open, which is the window the stale sentence used to show in.
  const orderB = { ...cashOrder, id: "64b7f0f0f0f0f0f0f0f0f0f1" };
  let resolveCaseB: (value: any) => void = () => {};
  mockOrderId = orderB.id;
  getMock.mockImplementation((url: string) => {
    if (String(url).includes("/cases/")) {
      return new Promise((resolve) => {
        resolveCaseB = resolve;
      });
    }
    if (String(url).includes("/help-request/")) {
      return Promise.resolve({ data: { helpRequest: null, openCase: null, canOpenCase: false } });
    }
    return Promise.resolve({ data: { order: orderB } });
  });

  view.rerender(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Order total/)).toBeTruthy());
  // A's money sentence must be gone at once, not after B's read answers.
  expect(screen.queryByText("Our team has paid this refund to you.")).toBeNull();

  // And B's own line appears only once B's case answers, never A's in the meantime.
  resolveCaseB({ data: { case: { id: "case-2", status: "decided", refundStatus: "failed" } } });
  await waitFor(() => expect(screen.getByText(/You will still be refunded/)).toBeTruthy());
  expect(screen.queryByText("Our team has paid this refund to you.")).toBeNull();
});

// The failure caveat is a second Refund paragraph under the refund line, and there
// are two states where that is one paragraph too many.
//
// "disputed": the line above says the buyer's bank has taken the payment back
// through a chargeback, so there is no refund from us to wait for. The caveat
// promises our team will settle the failed automatic refund with them directly -
// two sentences about the same money, one of them inviting a hand payout on top of
// a clawback. A decision on a disputed order is reachable through the
// delivery-dispute path with no freeze check (row 444).
it("keeps the failure caveat away from a chargeback", async () => {
  route(
    { ...cashOrder, status: "Paid", paymentMethod: "Credit Card", refundStatus: "disputed", refundFailed: true },
    { id: "case-1", status: "decided", refundStatus: "failed" },
  );

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/chargeback/)).toBeTruthy());
  expect(screen.queryByText(/did not go through/)).toBeNull();
});

// "failed": refundStatusOf knows that value, so the refund line above prints the
// same sentence the caveat would, and the buyer reads it twice.
it("does not print the failure sentence twice when the order row already says failed", async () => {
  route(
    { ...cashOrder, status: "Paid", paymentMethod: "Credit Card", refundStatus: "failed", refundFailed: true },
    "missing",
  );

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/did not go through/)).toBeTruthy());
  expect(screen.queryAllByText(/did not go through/)).toHaveLength(1);
});

// The other side of the suppression: a state that adds something still gets the
// caveat, and a cash order keeps it, because refundStatusOf answers null for cash.
it("still prints the failure caveat when the refund line says something else", async () => {
  route(
    { ...cashOrder, status: "Paid", paymentMethod: "Credit Card", refundStatus: "pending", refundFailed: true },
    "missing",
  );

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/did not go through/)).toBeTruthy());
  expect(screen.getByText(/not been able to confirm this refund yet/)).toBeTruthy();
});

// The case the page's own state branch had no coverage for. Every fixture above omits
// `state`, so the branch that renders from the fold was reached by nothing, and a gate
// that suppressed this paragraph on every state-carrying row went out with a commit
// message that named three suppressions while the code had four.
//
// The row is a pending refund whose automatic attempt also failed, with the fold
// saying so: the status block prints the provider sentence and this paragraph is the
// only thing that says something failed to record. MONEY_FACT_STATE_LIST has no
// failure member, so no state's own line can say it.
it("keeps the failure caveat on an order whose payload carries a state", async () => {
  route(
    {
      ...cashOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      refundStatus: "pending",
      refundFailed: true,
      state: {
        status: "Paid",
        deliveryStatus: "Shipped",
        moneyState: "refund_pending",
        headline: "shipped",
        paymentTerms: "prepaid",
        problemOpen: false,
        problemResolved: false,
        caseOpen: false,
        refundedMinor: 50000,
        unknownKinds: [],
      },
    },
    "missing",
  );

  render(<OrderPage />);

  // The fold's own sentence, once, from the status block.
  await waitFor(() =>
    expect(screen.getByText(/not been able to confirm this refund yet/)).toBeTruthy(),
  );
  // And the failure under it, exactly once.
  expect(screen.queryAllByText(/did not go through/)).toHaveLength(1);
});

// The headline's code, and why the page needs it. On every order the service answered, the headline
// arrived with its sentence and no code, so the block's comparison against it was "not comparable"
// and the page printed both statements - the same fact twice, one copy without the figure.
//
// This is the pair that pins the instrument: the payload carries the headline's code, and the
// sentence it duplicates stands down. Remove `key` from the payload below and both print again,
// which is the pre-cut page.
it("stands the headline's cash sentence down when the payload carries its code", async () => {
  route(
    {
      ...cashOrder,
      status: "Pending",
      state: {
        status: "Pending",
        deliveryStatus: "Processing",
        moneyState: "unpaid",
        headline: "placed",
        paymentTerms: "cod",
        problemOpen: false,
        problemResolved: false,
        caseOpen: false,
        refundedMinor: 0,
        unknownKinds: [],
      },
      orderHeadline: {
        label: "Order placed",
        sentence: "You pay when it arrives.",
        buyerUpdate: true,
        key: "cash_instruction",
      },
    },
    "missing",
  );

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByTestId("money-block")).toBeTruthy());
  // The block's own copy, which carries the figure.
  expect(screen.getByText(/You'll pay 500 EGP in cash on delivery\./)).toBeTruthy();
  // One voice for one fact: the block's copy carries the figure, so the headline's copy - the same
  // fact without it - is suppressed by the comparison the code makes possible.
  expect(screen.queryByText("You pay when it arrives.")).toBeNull();
});

// Whether the buyer's page prints "an automatic attempt was made and did not go through" is a question
// about the fact it is given, and the pair below is what says so. The first row carries no fact at all:
// a cash order, no stamp, no case decision, and money partly back - and the page must print nothing,
// because on a cash order the view is silent at refund-status.ts:636 unless a case decided no refund,
// so the only printer is the cash fallback and its input is false. The second carries a live fact - a
// case whose refund status is failed - and must print, because that is a refusal that has not been
// dealt with rather than a stamp that outlived its settlement.
//
// What this pair does not settle: a stamped row whose refund was settled. Both flag states were
// measured there and the page printed nothing either way, so the flag and the stamp are
// indistinguishable on that row from the page alone. The defect that makes them differ is upstream, in
// the payload, and the cases for it are in order-detail-refund-failed-after-settle.spec.ts.
it("prints no failure sentence on a cash row that carries no refusal at all", async () => {
  route(
    { ...cashOrder, status: "Paid", total: 500, refundSettledMinor: 20000 },
    "missing",
  );

  render(<OrderPage />);

  await waitFor(() => expect(getMock).toHaveBeenCalled());
  await waitFor(() => expect(screen.queryByText(/We will arrange the refund with you\./)).toBeNull());
});

it("prints the failure sentence when a case says the refund failed", async () => {
  route(
    { ...cashOrder, status: "Paid", total: 500, refundSettledMinor: 20000 },
    { id: "case-1", status: "decided", refundStatus: "failed" },
  );

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/We will arrange the refund with you\./)).toBeTruthy());
});

// The live shape: a cash order the provider refused, the stamp on the row, and no case. The caveat
// paragraph is rendered at :1599 and gated only on the paragraph being non-null - the money-fact
// gate above it governs the refund LINE, not this paragraph, and conflating the two produced a false
// negative on this cut. On this row the view is silent (refund-status.ts:636 short-circuits every
// cash order), replacesRefusal is false, and the paragraph's only source is the cash fallback, which
// reads the payload flag, which is built from the stamp.
//
// The sentence is the caveat's own, spelled out rather than imported: an earlier version of this case
// asserted the refund line's wording and failed on a page that was rendering the caveat correctly.
it("prints the caveat sentence on a refused cash row with no case", async () => {
  route(
    {
      ...cashOrder,
      status: "Paid",
      total: 500,
      refundProviderRefusedAt: new Date("2026-12-01T10:00:00Z").toISOString(),
      refundFailed: true,
    },
    "missing",
  );

  render(<OrderPage />);

  await waitFor(() =>
    expect(screen.getByText(/The automatic refund did not go through\./)).toBeTruthy(),
  );
});

it("prints no caveat sentence on the same row once the payload says the refund is dealt with", async () => {
  // The other half: the same cash order, the stamp still on it, and the payload flag false - what the
  // route sends after a hand settle. Nothing about a failed attempt belongs on this page.
  route(
    {
      ...cashOrder,
      status: "Paid",
      total: 500,
      refundProviderRefusedAt: new Date("2026-12-01T10:00:00Z").toISOString(),
      refundFailed: false,
    },
    "missing",
  );

  render(<OrderPage />);

  await waitFor(() => expect(getMock).toHaveBeenCalled());
  await waitFor(() =>
    expect(screen.queryByText(/The automatic refund did not go through\./)).toBeNull(),
  );
});
