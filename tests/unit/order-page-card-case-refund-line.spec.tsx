/**
 * @jest-environment jsdom
 */
// The card buyer whose refund state lives on the case, and the sentences nobody printed.
//
// A card row keeps its refund state on the order (`refundStatus`), and the refund paths that write
// the CASE instead leave it empty. So on those rows the order says nothing, the case carries the
// state, and the page fetched the case for cash orders only - the buyer saw no sentence about the
// money at all, on any of them. Every sentence here is the copy module's own, in the card voice.
//
// These cases render the page, not the helper: a green run on the helper is not evidence anyone was
// told anything.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

const mockOrderId = "64b7f0f0f0f0f0f0f0f0f0f1";
jest.mock("next/navigation", () => ({ useParams: () => ({ orderId: mockOrderId }) }));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => (
    <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a>
  ),
}));
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
  toast: { success: jest.fn(), error: jest.fn() },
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
  REFUND_UNVERIFIED_SENTENCE,
  partialRefundSentence,
  refundLineFor,
} from "../../packages/utils/refund-copy";
import { formatEgp } from "../../packages/utils/currency";
import { stateCarriesMoneyFact } from "../../packages/utils/order-state";

const CREATED_AT = "2026-12-01T10:00:00Z";

const cardOrder = (row: { refundStatus: string | null; refundSettledMinor: number }) => ({
  id: mockOrderId,
  status: "Paid",
  deliveryStatus: "Placed",
  paymentMethod: "Credit Card",
  total: 500,
  refundStatus: row.refundStatus,
  refundSettledMinor: row.refundSettledMinor,
  items: [],
  createdAt: CREATED_AT,
  state: {
    status: "Paid",
    deliveryStatus: "Placed",
    moneyState: "paid",
    headline: "placed",
    paymentTerms: "prepaid",
    problemOpen: false,
    problemResolved: false,
    caseOpen: false,
    refundedMinor: 0,
    unknownKinds: [],
  },
});

const route = (payload: any, caseRefundStatus: string | null, handPayoutRecorded?: boolean) =>
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) {
      if (caseRefundStatus === null) throw Object.assign(new Error("no case"), { response: { status: 404 } });
      return {
        data: {
          case: { refundStatus: caseRefundStatus },
          ...(handPayoutRecorded === undefined ? {} : { handPayoutRecorded }),
        },
      };
    }
    if (String(url).includes("/help-request/")) {
      return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    }
    return { data: { order: payload } };
  });

/** How many reads of the case route the page made - the guard's own evidence, not a sleep's. */
const caseCalls = () =>
  getMock.mock.calls.filter((call: any[]) => String(call[0]).includes("/cases/")).length;
const orderCalls = () =>
  getMock.mock.calls.filter((call: any[]) => String(call[0]).includes("get-order-details")).length;

/** The case row is fetched after the order renders; the sentence is the proof it was applied. */
const sentencePrinted = async () => {
  await waitFor(() =>
    expect((document.body.textContent ?? "").replace(/\s+/g, " ")).toContain(REFUND_UNVERIFIED_SENTENCE),
  );
};

afterEach(cleanup);
beforeEach(() => getMock.mockClear());

it("tells a card buyer whose refund could not be confirmed what happened", async () => {
  route(cardOrder({ refundStatus: null, refundSettledMinor: 0 }), "unverified");

  render(<OrderPage />);
  await sentencePrinted();

  const page = (document.body.textContent ?? "").replace(/\s+/g, " ");
  expect(page).toContain(`Refund: ${REFUND_UNVERIFIED_SENTENCE}`);
  // One case read, and one order read: adding the order to the effect's dependencies must not make
  // the page fetch either of them twice.
  expect(caseCalls()).toBe(1);
  expect(orderCalls()).toBe(1);
});

it("stands the case caution down when the view carries a money sentence", async () => {
  // The rule this line exists for: when the view carries a money sentence, the case paragraph
  // stands down. The case sentences are written for a row where nothing has moved, and beside
  // "200.00 EGP of 500.00 EGP has been refunded" the caution is a second, contradicting account of
  // the same money. Same case state as the row above, one settled figure apart - which is what
  // makes this absence non-vacuous: drop the guard and this row prints the caution again.
  route(cardOrder({ refundStatus: null, refundSettledMinor: 20000 }), "unverified");

  render(<OrderPage />);
  await waitFor(() => expect(caseCalls()).toBe(1));
  await new Promise((resolve) => setTimeout(resolve, 40));

  const page = (document.body.textContent ?? "").replace(/\s+/g, " ");
  // The figures and the sentence come from the block now: "Refunded 200.00 EGP" is the line, and
  // the sentence under it is the view's state form. What this case is for has not moved - the
  // case's unverified caution is not printed beside a settled figure.
  expect(page).toContain("Refunded 200.00 EGP");
  expect(page).toContain(PART_REFUND_STATE_SENTENCE);
  expect(page).not.toContain(REFUND_UNVERIFIED_SENTENCE);
  expect(screen.queryByTestId("refund-finishing")).toBeNull();
});

it("does not read the case over the order's own refund state", async () => {
  // The order says the refund is done; the case row is not the authority there, and the case's
  // unverified state must not replace the sentence the order's own status earns.
  route(cardOrder({ refundStatus: "refunded", refundSettledMinor: 50000 }), "unverified");

  render(<OrderPage />);
  await screen.findByTestId("money-block");
  await new Promise((resolve) => setTimeout(resolve, 30));

  const page = (document.body.textContent ?? "").replace(/\s+/g, " ");
  expect(page).not.toContain(REFUND_UNVERIFIED_SENTENCE);
  // Absence alone is satisfied by nothing happening, so the case says the guard held: the page did
  // not read the case at all on a row whose own status answers.
  expect(caseCalls()).toBe(0);
});

it("says nothing about an unknown refund when the case has no case row", async () => {
  route(cardOrder({ refundStatus: null, refundSettledMinor: 0 }), null);

  render(<OrderPage />);
  await screen.findByTestId("money-block");
  await new Promise((resolve) => setTimeout(resolve, 30));

  const page = (document.body.textContent ?? "").replace(/\s+/g, " ");
  expect(page).not.toContain(REFUND_UNVERIFIED_SENTENCE);
});

it("prints the sentence once when the fold already carries the money fact", async () => {
  // The state's own money line wins where it exists, the way it does for every other paragraph in
  // this block. Without the gate the same sentence printed twice on this row.
  route(
    {
      ...cardOrder({ refundStatus: null, refundSettledMinor: 0 }),
      // The fold's own money line, which is the other place this sentence prints from.
      orderHeadline: {
        label: "Paid",
        sentence: REFUND_UNVERIFIED_SENTENCE,
        buyerUpdate: true,
        stateSentence: REFUND_UNVERIFIED_SENTENCE,
      },
      state: {
        status: "Paid",
        deliveryStatus: "Placed",
        moneyState: "refund_unverified",
        headline: "placed",
        paymentTerms: "prepaid",
        problemOpen: false,
        problemResolved: false,
        caseOpen: false,
        refundedMinor: 0,
        unknownKinds: [],
      },
    },
    "unverified",
  );

  render(<OrderPage />);
  // Wait for the CASE read, not for the sentence: on this row the fold's own line already carries
  // the sentence, so waiting on the words would return before the case landed and count one line.
  await waitFor(() => expect(caseCalls()).toBe(1));
  await new Promise((resolve) => setTimeout(resolve, 40));

  const page = (document.body.textContent ?? "").replace(/\s+/g, " ");
  // Counted, not merely present: a presence assertion cannot tell one print from two, which is the
  // whole shape this guard exists for.
  expect(page.split(REFUND_UNVERIFIED_SENTENCE).length - 1).toBe(1);
});

// --- The four other case states, on the same row ------------------------------------------------
//
// The case is the only place a card row's refund state lives on these rows, and every one of these
// printed nothing about the money before this line. The sentences are the map's own, in the card
// voice - not written here.
const caseLinePrinted = (sentence: string) => async () => {
  await waitFor(() => expect(caseCalls()).toBe(1));
  await waitFor(() =>
    expect((document.body.textContent ?? "").replace(/\s+/g, " ")).toContain(`Refund: ${sentence}`),
  );
};

it("says the failure sentence once when the case says the automatic refund failed", async () => {
  route(cardOrder({ refundStatus: null, refundSettledMinor: 0 }), "failed");

  render(<OrderPage />);
  await caseLinePrinted(refundLineFor("failed", "card"))();

  const page = (document.body.textContent ?? "").replace(/\s+/g, " ");
  // This case used to assert the absence of "has been refunded to your payment method" - a string
  // this row cannot produce, because the completion claim is gated on a settled figure above zero
  // and the fixture settles nothing. The absence was satisfied by construction, so it proved
  // nothing about the guards. Counted instead, on the sentence the row does print: a second
  // account of the same refund, from any arm, takes the first count from 1 to 2.
  expect(page.split(refundLineFor("failed", "card")).length - 1).toBe(1);
  expect(page.split("Refund:").length - 1).toBe(1);
});

it("says the owed sentence when the case says a person owes the money", async () => {
  route(cardOrder({ refundStatus: null, refundSettledMinor: 0 }), "manual_pending");

  render(<OrderPage />);
  await caseLinePrinted(refundLineFor("manual_pending", "card"))();
});

it("says the settled sentence when the case says the refund went back and no money has settled", async () => {
  // The printed half of the pair below, and the reachability proof for its absence: the same case
  // state with no settled figure is the row where this sentence is the only account of the money.
  route(cardOrder({ refundStatus: null, refundSettledMinor: 0 }), "refunded");

  render(<OrderPage />);
  await caseLinePrinted(refundLineFor("refunded", "card"))();
});

it("does not say a person paid the buyer back on a case state the ledger does not back", async () => {
  // Three writers set `manual_settled` and two of them pay nobody (row 2617), so the case alone may
  // not put "our team has paid you back" in front of a buyer. The cash path suppresses it the same
  // way; this case pins that the card path carries the guard rather than re-deriving it.
  route(cardOrder({ refundStatus: null, refundSettledMinor: 50000 }), "manual_settled", false);

  render(<OrderPage />);
  await waitFor(() => expect(caseCalls()).toBe(1));
  await new Promise((resolve) => setTimeout(resolve, 40));

  const page = (document.body.textContent ?? "").replace(/\s+/g, " ");
  expect(page).not.toContain(`Refund: ${refundLineFor("manual_settled", "card")}`);
});

it("says the hand-paid sentence once when the ledger backs the case state", async () => {
  // The ordinary ledger-backed row, and the one the duplicate hid on: the detail route derives
  // `refundMethod` from the same ledger row that sets `handPayoutRecorded`, so the view prints the
  // hand-paid sentence too. Counted rather than contained, because presence cannot tell one print
  // from two - dropping the comparison with the view's own line takes this from 1 to 2.
  route(
    { ...cardOrder({ refundStatus: null, refundSettledMinor: 50000 }), refundMethod: "cash" },
    "manual_settled",
    true,
  );

  render(<OrderPage />);
  await waitFor(() => expect(caseCalls()).toBe(1));
  await new Promise((resolve) => setTimeout(resolve, 40));

  const page = (document.body.textContent ?? "").replace(/\s+/g, " ");
  const line = refundLineFor("manual_settled", "card");
  expect(page.split(line).length - 1).toBe(1);
});

// --- The case paragraph stands down where the view carries the money -----------------------------
//
// Each of these drives one case state against a row whose view already prints the figure, and each
// asserts both halves: the view's sentence present, the case's sentence gone. The absence alone
// would be satisfied by a page that printed nothing, so the printed half is the proof the row is
// reachable and the absence is the guard. Every one of these case states has a printed row at zero
// settled above, which is what makes the absence specific rather than a sentence nothing produces.
const settledViewLine = refundLineFor("refunded", "card", { moneyBack: true });
const noCaseLine = async (caseSentence: string, viewSentence: string) => {
  await waitFor(() => expect(caseCalls()).toBe(1));
  await waitFor(() =>
    expect((document.body.textContent ?? "").replace(/\s+/g, " ")).toContain(viewSentence),
  );
  const page = (document.body.textContent ?? "").replace(/\s+/g, " ");
  expect(page).not.toContain(`Refund: ${caseSentence}`);
};

it("does not print the settled case sentence beside the view's own completion", async () => {
  route(cardOrder({ refundStatus: null, refundSettledMinor: 50000 }), "refunded");

  render(<OrderPage />);
  await noCaseLine(refundLineFor("refunded", "card"), settledViewLine);
});

it("does not print the failed case sentence beside a partial figure the view names", async () => {
  // The case says the automatic refund failed; the ledger says 200.00 EGP of the 500.00 EGP came
  // back. Both cannot be the account the buyer reads, and the view is the one holding the figure.
  route(cardOrder({ refundStatus: null, refundSettledMinor: 20000 }), "failed");

  render(<OrderPage />);
  // The view's money sentence is the block's now: the arithmetic moved onto the lines (200.00 under
  // "Refunded", 300.00 under "Still with the shop") and the sentence under them is the state form,
  // which names no figure. The case's sentence must stand down for that sentence, exactly as it did
  // for the arithmetic one.
  await noCaseLine(refundLineFor("failed", "card"), PART_REFUND_STATE_SENTENCE);
});

it("does not print the owed case sentence beside the view's settled figure", async () => {
  route(cardOrder({ refundStatus: null, refundSettledMinor: 50000 }), "manual_pending");

  render(<OrderPage />);
  await noCaseLine(refundLineFor("manual_pending", "card"), settledViewLine);
});

it("does not print a case sentence beside the view's own failure sentence", async () => {
  // The failed VIEW carries a sentence too - it renders as the second Refund paragraph - so the
  // stand-down reads the view's failure arm as a money sentence and not only its settled and
  // partial arms. Without that arm this row printed "the refund failed" and "a person owes you"
  // one under the other.
  route(
    { ...cardOrder({ refundStatus: null, refundSettledMinor: 0 }), refundFailed: true },
    "manual_pending",
  );

  render(<OrderPage />);
  await noCaseLine(refundLineFor("manual_pending", "card"), refundLineFor("failed", "card"));
});

// --- The fold gate, and the rows that isolate it -------------------------------------------------
//
// `!stateCarriesMoneyFact` and the comparison with the view's line are two guards on the same
// paragraph, and either one suppresses it alone. A fixture where both hold cannot say which one is
// working - which is how this gate went unpinned: the case at the top of this file uses a fold whose
// sentence IS the case's sentence, so the comparison covers for the gate and removing the gate
// changes nothing the test can see.
//
// The first two rows below are the ordinary shape: the order's own `refundSettledMinor` is 0, so the
// refund view is silent and the comparison has nothing to compare against. They differ in one field,
// the fold's money fact, so the first must print the case sentence and the second must not - and the
// pair is the proof that the sentence comes from the case read rather than from a read that merely
// happened, because the printed half is the same payload printed.
const foldRow = (moneyState: string, refundedMinor: number, sentence: string) => ({
  ...cardOrder({ refundStatus: null, refundSettledMinor: 0 }),
  orderHeadline: { label: "Paid", sentence, buyerUpdate: true, stateSentence: sentence },
  state: {
    status: "Paid",
    deliveryStatus: "Placed",
    moneyState,
    headline: "placed",
    paymentTerms: "prepaid",
    problemOpen: false,
    problemResolved: false,
    caseOpen: false,
    refundedMinor,
    unknownKinds: [],
  },
});
const FOLD_LINE = partialRefundSentence(formatEgp(200), formatEgp(500));

it("prints the case sentence on a row whose fold carries no money fact", async () => {
  // The control, and an ordinary row: nothing refunded, no refund event, so the fold has nothing to
  // say and the case is the only account of the money.
  const plain = foldRow("paid", 0, "The shop has your payment and is getting the order ready.");
  expect(stateCarriesMoneyFact(plain.state as any)).toBe(false);
  route(plain, "failed");

  render(<OrderPage />);
  await caseLinePrinted(refundLineFor("failed", "card"))();
  expect(caseCalls()).toBe(1);

  const page = (document.body.textContent ?? "").replace(/\s+/g, " ");
  // The printed half of the pair, counted the same way: the case sentence once, and the fold's own
  // sentence at its measured count. That count is 2 on this row and not 1 because the fold's
  // sentence is both the headline and the state's own line - a fact about this fixture, measured
  // here rather than assumed, and the number a duplicate would push to 3.
  expect(page.split(refundLineFor("failed", "card")).length - 1).toBe(1);
  expect(page.split("The shop has your payment and is getting the order ready.").length - 1).toBe(2);
});

it("does not print the case sentence when the fold carries a money fact with nothing settled", async () => {
  // The tripwire, on a state a healthy system reaches: a committed refund the sweep has not settled
  // yet. `refund_pending` is in the money-fact list, the fold prints its own sentence, the order's
  // column is empty so the refund view is silent, and the comparison therefore has nothing to
  // compare against. Only `!stateCarriesMoneyFact` stands between the buyer and a second account of
  // the money - it is the arm doing the work on this row, and the only guard here that no neighbour
  // covers. The stand-down arms cannot fire: the view is silent, so none of them is reached.
  const pending = foldRow("refund_pending", 0, REFUND_PENDING_SENTENCE);
  expect(stateCarriesMoneyFact(pending.state as any)).toBe(true);
  route(pending, "failed");

  render(<OrderPage />);
  await waitFor(() => expect(caseCalls()).toBe(1));
  await new Promise((resolve) => setTimeout(resolve, 40));

  const page = (document.body.textContent ?? "").replace(/\s+/g, " ");
  expect(page).toContain(REFUND_PENDING_SENTENCE);
  expect(page).not.toContain(`Refund: ${refundLineFor("failed", "card")}`);
  // The failure mode is two accounts of one payment, and the second account can arrive in different
  // words - a later change that printed the case's failure line beside the fold's would leave the
  // assertion above green and the buyer reading the same refund twice. So each account form is
  // counted rather than implied, and the count is on the forms this row can actually produce: the
  // fold's own sentence once, the case sentence never, and the completion claim never. `Refund:` is
  // not counted here because the fold's account is the headline line and carries no such label.
  expect(page.split(REFUND_PENDING_SENTENCE).length - 1).toBe(1);
  expect(page.split(refundLineFor("failed", "card")).length - 1).toBe(0);
  expect(page.split("has been refunded to your payment method").length - 1).toBe(0);
});

it("does not double-account on a log that carries a settled figure with no column behind it", async () => {
  // Not a coherent partly-refunded order: the fold says 200.00 EGP came back and the order's own
  // column says nothing did. `apps/order-service/src/utils/order-events-replay.ts` files exactly
  // that disagreement - a log that decided a settled figure with no column behind it - and fixing it
  // is that check's work, not this paragraph's. The UI can still be handed the row, so it is
  // asserted here not to print two accounts of one payment.
  //
  // This row isolates the gate exactly as the tripwire above does, and for the same reason: the
  // refund view is built from the order's column, and that column is 0 here, so the view is silent
  // and no stand-down arm is reached - the `partial` arm cannot fire on a row whose column carries
  // nothing. What separates the two rows is where the state comes from, not which guard holds them:
  // the tripwire is a state a healthy system reaches, and this one is a state it should not. Both
  // are held so a regression on either is caught.
  const drifted = foldRow("partly_refunded", 20000, FOLD_LINE);
  expect(stateCarriesMoneyFact(drifted.state as any)).toBe(true);
  route(drifted, "failed");

  render(<OrderPage />);
  await waitFor(() => expect(caseCalls()).toBe(1));
  await new Promise((resolve) => setTimeout(resolve, 40));

  const page = (document.body.textContent ?? "").replace(/\s+/g, " ");
  expect(page).toContain(FOLD_LINE);
  expect(page).not.toContain(`Refund: ${refundLineFor("failed", "card")}`);
  // Counted for the reason the tripwire row gives: the fold's pair once, the case sentence never,
  // and the completion claim never. The gate suppresses here, not the `partial` arm - that arm needs
  // the order's column to carry the figure, and this column is 0.
  expect(page.split(FOLD_LINE).length - 1).toBe(1);
  expect(page.split(refundLineFor("failed", "card")).length - 1).toBe(0);
  expect(page.split("has been refunded to your payment method").length - 1).toBe(0);
});

// Row 2962: the two states the list left out, and the buyer's own sentence for each. The assertion
// is the sentence the page prints, not the membership of the array - a state added to the list with
// no sentence behind it would pass an array assertion and still tell the buyer nothing.
it.each([
  ["pending", REFUND_PENDING_SENTENCE],
  ["disputed", refundLineFor("disputed", "card")],
])("tells a card buyer whose case sits in %s", async (state, sentence) => {
  route(cardOrder({ refundStatus: null, refundSettledMinor: 0 }), state);

  render(<OrderPage />);
  await waitFor(() =>
    expect((document.body.textContent ?? "").replace(/\s+/g, " ")).toContain(sentence),
  );

  const page = (document.body.textContent ?? "").replace(/\s+/g, " ");
  expect(page).toContain(`Refund: ${sentence}`);
  // No rail assertion here, and the reason is worth the two lines rather than a check that looks
  // like one: `refundLineFor` does not branch on `method` for either of these states, so
  // `refundLineFor(state, "card")` and `refundLineFor(state, "cash")` are the same string and no
  // assertion could tell them apart. What keeps the card voice from reaching a cash buyer is the
  // page's own gate - `cardCaseState` is built behind `!cashOrder` (`page.tsx:346`), cash has its
  // own line at `:355` and its own block below - and that gate is pinned by
  // `tests/unit/order-page-cash-refund-line.spec.tsx`, which renders cash orders and reds two of its
  // cases when the `!cashOrder` condition is removed. It is not pinned here: this file builds no cash
  // order, so a reader who looks for the pin in this file finds nothing and concludes there is none.
});
