/**
 * @jest-environment jsdom
 */
// Every sentence the money region may print, written down per money state.
//
// The refund half of this stack is closed by construction: MONEY_STATE_TO_REFUND_STATE is a
// table over MoneyFactState and the reader is a lookup into it, so a state with no entry
// cannot grow a sentence. The status and money half is not closed. Its copy comes from
// conditional chains - the paid question is `moneyState !== "unpaid"` inside a ternary, the
// money lines are selected by switch arms - and nothing enumerated what it may print, so a
// branch could add a sentence no case forbids and "no /processing/i, no /Estimated delivery/"
// would not see it.
//
// This case turns that absence into a written expectation: for each money state in the union,
// on a cancelled order, the exact paragraphs the status block and the money block render. A
// new branch that adds a sentence changes the set and reddens the row for the state it was
// added to.
//
// One figure is chosen per state so the arithmetic the block prints is the arithmetic that
// state would carry: a partly refunded row has 150.00 EGP of 500.00 back, a refunded row has
// all of it, and the rest have none.
import { render, screen, cleanup } from "@testing-library/react";
import { MONEY_FACT_STATE_LIST } from "@packages/utils/order-state";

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
} from "../../packages/utils/refund-copy";
import type { OrderMoneyState } from "@packages/utils/order-state";
import { formatDay } from "../../packages/utils/date";

const CREATED_AT = "2026-12-01T10:00:00Z";

const order = (moneyState: OrderMoneyState, refundedMinor: number, refundSettledMinor: number) => ({
  id: mockOrderId,
  status: "Cancelled",
  deliveryStatus: "Cancelled",
  paymentMethod: "Credit Card",
  total: 500,
  refundStatus: null,
  // The money that actually moved, which is the only figure the money block prints. A row whose
  // fold says a refund happened and whose column does not is the lag window, not a state: the
  // writers set the column with the event, so a fixture that left it at 0 for a refunded state
  // would be asserting the block's behaviour on a row no writer produces.
  refundSettledMinor,
  items: [],
  createdAt: CREATED_AT,
  state: {
    status: "Cancelled",
    deliveryStatus: "Cancelled",
    moneyState,
    headline: "cancelled",
    paymentTerms: "prepaid",
    problemOpen: false,
    problemResolved: false,
    caseOpen: false,
    refundedMinor,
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

const CANCELLED = "This order was cancelled.";
// The block closes with the order's date line, so the expectation carries it: the set is
// everything the region prints, and a paragraph joining it is exactly what this case is for.
// The order the page renders, and the date line it closes the block with. The line is
// computed rather than pinned, because the format is what this cut changes: it used to be
// `new Date(...).toLocaleDateString()`, which printed 12/1/2026 and reads as 12 January to
// anyone outside en-US. It is now the shared formatter, and the assertion follows it.
const DATE_LINE = `Date : ${formatDay(CREATED_AT)}`;
// How the buyer paid is line 1's now, beside the figure, so each row carries it rather than the
// assertion prepending a separate paragraph: the block prints the method on every state, and a
// row that lost it is the defect line 1 exists to prevent.
const METHOD = "(Credit Card)";

type Row = {
  moneyState: OrderMoneyState;
  refundedMinor: number;
  /** The settled column: the money that actually moved, which line 2 prints. */
  refundSettledMinor: number;
  /** The status block's paragraphs: its label, its sentence, then the lines under it. */
  status: string[];
  /** The money block's paragraphs: its sentence, if any, then its figures. */
  money: string[];
};

const ROWS: Row[] = [
  {
    moneyState: "unpaid",
    refundedMinor: 0,
    refundSettledMinor: 0,
    status: ["Cancelled", CANCELLED],
    money: [`Order total: 500 EGP ${METHOD}`],
  },
  {
    moneyState: "paid",
    refundedMinor: 0,
    refundSettledMinor: 0,
    status: ["Cancelled", CANCELLED],
    money: [`Total Paid: 500 EGP ${METHOD}`],
  },
  {
    moneyState: "refund_pending",
    refundedMinor: 0,
    refundSettledMinor: 0,
    // No figure line. Nothing has moved, so "Refunded" cannot print, and the outstanding figure
    // this block used to print under "Not yet back" is gone with the rest of the label family:
    // line 3 is the hand window's, and this row is the provider's. The status block's sentence is
    // the whole statement about the refund, which is what the five-line order asks for - one
    // number once, under the label that names it.
    status: ["Cancelled", CANCELLED, refundLineFor("pending")],
    money: [`Total Paid: 500 EGP ${METHOD}`],
  },
  {
    moneyState: "manual_pending",
    refundedMinor: 0,
    refundSettledMinor: 0,
    // The fold's hand window. Its sentence is the hand states' own, and it is not the pending one:
    // that sentence promises a provider check, and nothing is watching a payout a person owes.
    status: ["Cancelled", CANCELLED, refundLineFor("manual_pending")],
    // No owed line: line 3 is the hand window's, and it is gated on the row's own `refundStatus`,
    // which this fixture leaves null. A row that carries the column prints it (buyer-money-block).
    money: [`Total Paid: 500 EGP ${METHOD}`],
  },
  {
    moneyState: "partly_refunded",
    refundedMinor: 15000,
    refundSettledMinor: 15000,
    status: [
      "Cancelled",
      CANCELLED,
      partialRefundSentence("150 EGP", "500 EGP"),
      partialRefundNote,
    ],
    // The figures, and no sentence: the fold carries a money fact, so the status block above already
    // states the refund in words, and this block owns the figures. No remainder line: the row records
    // no obligation to return the rest of the order.
    money: [`Total Paid: 500 EGP ${METHOD}`, "Refunded 150 EGP"],
  },
  {
    moneyState: "refunded",
    refundedMinor: 50000,
    refundSettledMinor: 50000,
    // The fold holds the whole refund, so the record can size it: the completion sentence, not
    // the amount-unrecorded one, which is for the column with no figure behind it.
    status: ["Cancelled", CANCELLED, refundLineFor("refunded", "card", { moneyBack: true })],
    money: [`Total Paid: 500 EGP ${METHOD}`, "Refunded 500 EGP"],
  },
  {
    moneyState: "refund_manual",
    refundedMinor: 0,
    refundSettledMinor: 0,
    status: ["Cancelled", CANCELLED, refundLineFor("manual")],
    // A hand window with nothing committed to price it from, and the fold says pending: the line
    // says so in words rather than printing a zero. `refund_manual` is not `refund_pending`, so
    // the rule's guard keeps the line off here and the sentence above is the answer.
    money: [`Total Paid: 500 EGP ${METHOD}`],
  },
  {
    moneyState: "refund_unverified",
    refundedMinor: 0,
    refundSettledMinor: 0,
    status: ["Cancelled", CANCELLED, refundLineFor("unverified")],
    money: [`Total Paid: 500 EGP ${METHOD}`],
  },
  {
    moneyState: "disputed",
    refundedMinor: 0,
    refundSettledMinor: 0,
    status: ["Cancelled", CANCELLED, refundLineFor("disputed")],
    money: [`Total Paid: 500 EGP ${METHOD}`],
  },
];

afterEach(cleanup);

it("has a row for every money state in the union", () => {
  // Derived from the tuple the union is built from, not written out beside it. The literal this
  // used to compare against was a second copy of the vocabulary: a state added to
  // MONEY_FACT_STATE_LIST was in the union, in the reader's reach and in no row here, and this
  // case - named for every money state in the union - stayed green. Measured by adding one.
  expect(ROWS.map((row) => row.moneyState).sort()).toEqual(
    [...MONEY_FACT_STATE_LIST, "unpaid", "paid"].sort(),
  );
});

it.each(ROWS)(
  "$moneyState on a cancelled order prints exactly its own paragraphs",
  async (row) => {
    route(order(row.moneyState, row.refundedMinor, row.refundSettledMinor));

    render(<OrderPage />);

    await screen.findByTestId("status-block");
    expect(paragraphs("status-block")).toEqual(row.status);
    expect(paragraphs("money-block")).toEqual([...row.money, DATE_LINE]);
  },
);
