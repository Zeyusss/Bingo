/**
 * @jest-environment jsdom
 */
// A settled part whose remainder nobody could read. The settled figure is true and stays; the
// thing the row cannot say is whether anything more came back, because the provider could not be
// read for the rest. The page used to print only "200.00 EGP of 500.00 EGP has been refunded." and
// a five-to-ten-day window with no subject, over a money block that said "Remaining 300.00 EGP" -
// a timeline the row has no basis for.
//
// The two cases are deliberately separate. The mixed one pins what a row with an unread remainder
// says, and the ordinary one pins that a part-refunded row with a readable status still prints its
// remainder and its plain window - a fix for the first that quietly changed the second would be the
// same defect pointed the other way.
import { render, screen, cleanup } from "@testing-library/react";

const mockOrderId = "64b7f0f0f0f0f0f0f0f0f0f0";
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
  default: { get: (...a: any[]) => getMock(...a), post: jest.fn(), put: jest.fn() },
}));

import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";
import { orderHeadlineForScreen } from "../../packages/utils/order-headline";
import { orderStatusView } from "../../packages/utils/order-state";
import { partialRefundLabel } from "../../packages/utils/refund-status";
import {
  PARTIAL_REFUND_UNCONFIRMED_LINE,
  partialRefundIssuedNote,
  partialRefundNote,
  partialRefundSentence,
} from "../../packages/utils/refund-copy";

const payload = (refundStatus: string) => ({
  id: mockOrderId,
  status: "Paid",
  deliveryStatus: "Delivered",
  paymentMethod: "Credit Card",
  total: 500,
  refundStatus,
  refundSettledMinor: 20000,
  refundedMinor: 20000,
  refundMethod: "card",
  refundFailed: false,
  items: [],
  createdAt: "2026-12-01T10:00:00Z",
  state: {
    status: "Paid",
    deliveryStatus: "Delivered",
    moneyState: "partly_refunded",
    headline: "delivered",
    paymentTerms: "prepaid",
    problemOpen: false,
    problemResolved: false,
    caseOpen: false,
    refundedMinor: 20000,
    unknownKinds: [],
  },
});

const route = (p: any) =>
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) throw Object.assign(new Error("no case"), { response: { status: 404 } });
    if (String(url).includes("/help-request/")) return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    return { data: { order: p } };
  });

const lines = (testId: string): string[] =>
  Array.from(screen.getByTestId(testId).querySelectorAll("p")).map((p) =>
    (p.textContent ?? "").replace(/\s+/g, " ").trim(),
  );

afterEach(cleanup);

it("says the remainder is unconfirmed, keeps the settled figures, and prints no remainder figure", async () => {
  route(payload("unverified"));
  render(<OrderPage />);
  await screen.findByTestId("money-block");

  // The settled figure stays, in the sentence it was in, with the unconfirmed fact on its own line
  // after it. Two lines rather than one joined sentence: the caveat is a separate claim about a
  // different amount, and a block that welds it to the settled figure makes it one sentence a later
  // change has to unpick.
  expect(lines("status-block")).toContain(partialRefundSentence("200.00 EGP", "500.00 EGP"));
  expect(lines("status-block")).toContain(PARTIAL_REFUND_UNCONFIRMED_LINE);
  // The window is about the money that was issued, not about the order.
  expect(lines("status-block")).toContain(partialRefundIssuedNote("200.00 EGP"));
  expect(lines("status-block")).not.toContain(partialRefundNote);
  // What came back is still named in the block, and the order-total difference is not printed as
  // a figure a buyer could read as money still due.
  expect(lines("money-block")).toContain("Refunded 200.00 EGP");
  expect(lines("money-block").some((line) => line.startsWith("Remaining"))).toBe(false);
  expect(lines("money-block").some((line) => line.startsWith("Not confirmed back"))).toBe(false);
});

it("leaves an ordinary settled part alone: its remainder and its plain window", async () => {
  route(payload("refunded"));
  render(<OrderPage />);
  await screen.findByTestId("money-block");

  expect(lines("status-block")).toContain(partialRefundSentence("200.00 EGP", "500.00 EGP"));
  expect(lines("status-block")).toContain(partialRefundNote);
  expect(lines("status-block")).not.toContain(partialRefundIssuedNote("200.00 EGP"));
  // No remainder at all: "Remaining" is retired, and the line now prints only for a debt the row
  // records. This row records none - the buyer kept the rest of the goods - so the block prints what
  // came back and stops there.
  expect(lines("money-block").some((line) => line.startsWith("Remaining"))).toBe(false);
  expect(lines("money-block").some((line) => line.startsWith("Still with the shop"))).toBe(false);
});

// The page above builds its own status view, which is the fallback path. The page normally renders
// the headline the order service sends, and that one is built by `orderHeadlineForScreen` - a
// second caller of the same state module with its own `ctx`. A fix that reached only the page would
// leave the shipped page unchanged, so this holds the server path too.
it("carries the same two sentences on the headline the service sends", () => {
  const facts = {
    paymentMethod: "Credit Card",
    refundStatus: "unverified",
    refundMethod: "card",
    total: 500,
    refundedMinor: 20000,
    refundSettledMinor: 20000,
  };
  const state = payload("unverified").state as never;

  // The headline is what the page actually renders; its own status view is the fallback. On this
  // row the reader used to answer with the retry sentence - "We could not reach your payment
  // provider... We will try again" - which is a promise the row's own word forbids, and it took
  // the sentence slot over the figure the block beside it prints.
  const mixed = orderHeadlineForScreen(state, facts as never);
  expect(mixed.label).toBe(partialRefundLabel);
  expect(mixed.sentence).toBe(PARTIAL_REFUND_UNCONFIRMED_LINE);

  // The figures stay, and the window is about the money that was issued. The page prints these
  // under the headline sentence, and drops the one that repeats it.
  const mixedLines = orderStatusView(state, {
    totalMajor: 500,
    refundMethod: "card",
    refundUnconfirmed: true,
  }).lines;
  expect(mixedLines).toContain(partialRefundSentence("200.00 EGP", "500.00 EGP"));
  expect(mixedLines).toContain(partialRefundIssuedNote("200.00 EGP"));
  expect(mixedLines).not.toContain(partialRefundNote);

  const ordinary = orderHeadlineForScreen(state, { ...facts, refundStatus: "refunded" } as never);
  expect(ordinary.sentence).toBe(partialRefundSentence("200.00 EGP", "500.00 EGP"));
  const ordinaryLines = orderStatusView(state, { totalMajor: 500, refundMethod: "card" }).lines;
  expect(ordinaryLines).toContain(partialRefundNote);
  expect(ordinaryLines).not.toContain(PARTIAL_REFUND_UNCONFIRMED_LINE);
});

// The column, padded.
//
// The pair this page asks about a refund status has two halves and only one of them normalised:
// `refundStateUnconfirmed` compares through `stateOf` (which trims), while the boolean the page
// handed the state module was a raw `=== "unverified"`. A padded column therefore passed the
// suppressor and failed the boolean, and the sentence the pair exists to select was skipped on a
// row the page had just called unconfirmed. The value is one a writer can produce - the repo
// already carries two specs about padded statuses - so the fixtures writing canonical values are
// what kept this green.
it("reads a padded unverified column the way the guard beside it reads it", async () => {
  route(payload("unverified "));
  render(<OrderPage />);
  await screen.findByTestId("money-block");

  // The same sentences the canonical value selects, because it is the same state with whitespace.
  expect(lines("status-block")).toContain(partialRefundSentence("200.00 EGP", "500.00 EGP"));
  expect(lines("status-block")).toContain(PARTIAL_REFUND_UNCONFIRMED_LINE);
});

// The column, with whitespace on it.
//
// `refundStatusOf` reads the column raw and its membership test answers null for anything outside
// the list, so a padded `"unverified "` was not an unknown state - it was no state at all. The row
// then fell through the refund chain to its figures arm, and the buyer was shown the plain partial
// sentence with nothing saying the remainder could not be read: a confident money sentence over a
// column nobody could parse. The read is trimmed now, and this is the case that says so.
it("reads a padded unverified column as the state it names, not as no state", () => {
  const state = payload("unverified").state as never;
  const facts = {
    paymentMethod: "Credit Card",
    refundStatus: "unverified ",
    refundMethod: "card",
    total: 500,
    refundedMinor: 20000,
    refundSettledMinor: 20000,
  };

  const headline = orderHeadlineForScreen(state, facts as never);

  // What the canonical value gets: the settled figure in its own sentence, and the caveat that the
  // remainder could not be read. Without the trim this is the plain partial sentence instead.
  expect(headline.sentence).toBe(PARTIAL_REFUND_UNCONFIRMED_LINE);
  expect(headline.sentence).not.toBe(partialRefundSentence("200.00 EGP", "500.00 EGP"));
});
