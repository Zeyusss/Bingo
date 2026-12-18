/**
 * @jest-environment jsdom
 */
// The card buyer whose refund outcome is unknown, and the sentence nobody printed.
//
// A card row keeps its refund state on the order (`refundStatus`), and the provider-failure path
// writes the CASE instead. So on the row where a card buyer's refund could not be confirmed, the
// order says nothing, the case says `unverified`, and the page fetched the case for cash orders only
// - the buyer saw no sentence about the money at all. The line existed in the copy module and was
// reachable on no buyer path.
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
import { REFUND_UNVERIFIED_SENTENCE } from "../../packages/utils/refund-copy";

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

const route = (payload: any, caseRefundStatus: string | null) =>
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) {
      if (caseRefundStatus === null) throw Object.assign(new Error("no case"), { response: { status: 404 } });
      return { data: { case: { refundStatus: caseRefundStatus } } };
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

it("prints that sentence without the completion claim beside it, even with money settled", async () => {
  // The two must not coexist: the claim says the money went back, the caution says nobody knows.
  // The guards stand the claim down on an unconfirmed case, so this row carries the caution alone.
  route(cardOrder({ refundStatus: null, refundSettledMinor: 20000 }), "unverified");

  render(<OrderPage />);
  await sentencePrinted();

  const page = (document.body.textContent ?? "").replace(/\s+/g, " ");
  expect(page).toContain(REFUND_UNVERIFIED_SENTENCE);
  expect(screen.queryByTestId("refund-finishing")).toBeNull();
  expect(page).not.toContain("has been refunded to your payment method");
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
