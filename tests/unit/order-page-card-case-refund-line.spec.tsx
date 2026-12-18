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
  REFUND_UNVERIFIED_SENTENCE,
  partialRefundSentence,
  refundLineFor,
} from "../../packages/utils/refund-copy";
import { formatEgp } from "../../packages/utils/currency";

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
  expect(page).toContain(partialRefundSentence(formatEgp(200), formatEgp(500)));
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

it("says the failure sentence when the case says the automatic refund failed", async () => {
  route(cardOrder({ refundStatus: null, refundSettledMinor: 0 }), "failed");

  render(<OrderPage />);
  await caseLinePrinted(refundLineFor("failed", "card"))();

  const page = (document.body.textContent ?? "").replace(/\s+/g, " ");
  expect(page).not.toContain("has been refunded to your payment method");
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
  await noCaseLine(
    refundLineFor("failed", "card"),
    partialRefundSentence(formatEgp(200), formatEgp(500)),
  );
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
