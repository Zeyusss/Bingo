/**
 * @jest-environment jsdom
 */
// The buyer's order page on the rows where the money is not back yet.
//
// The block used to appear and disappear: a partly refunded order printed the arithmetic
// (cost, refunded, remaining) and a refund that was owed or unconfirmed printed the total
// alone. So the buyer most worried about their money was told "it is still owed" and left
// to work out that the number was the one they had paid.
//
// These cases drive the real page and read the block's lines, one case per state the
// resolver can answer with. The figure is `total - settled` under a label that says what
// it is: the page is not given the amount a decision reserved (ORDER_BUYER_REFUND_VIEW in
// the order service sends the settled figure and nothing else), so it prints the money the
// row has not recorded as returned rather than a number it would have to invent.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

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
import { formatDay } from "../../packages/utils/date";
import { orderCashRefundLineFor, refundLineFor } from "../../packages/utils/refund-copy";

const TOTAL = 500;
const CREATED_AT = "2026-12-01T10:00:00Z";
const dateLine = `Date : ${formatDay(CREATED_AT)}`;

const state = (over: Record<string, any>) => ({
  status: "Cancelled",
  deliveryStatus: "Cancelled",
  moneyState: "paid",
  headline: "cancelled",
  paymentTerms: "prepaid",
  problemOpen: false,
  problemResolved: false,
  caseOpen: false,
  refundedMinor: 0,
  unknownKinds: [],
  ...over,
});

const order = (over: Record<string, any> = {}) => ({
  id: mockOrderId,
  status: "Cancelled",
  paymentMethod: "Credit Card",
  total: TOTAL,
  refundStatus: null,
  refundSettledMinor: 0,
  items: [],
  createdAt: CREATED_AT,
  ...over,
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

// The money block, reached from the label of its first figure, so the case cannot compare
// some other part of the page by accident.
// How the buyer paid: the block prints it on every state now (row B). It leads the list on
// the rows that did not already print it.
const METHOD_LINE = "Payment method Credit Card";

const blockLines = (firstLabel: string): string[] => {
  const paragraph = screen.getByText(firstLabel).closest("p");
  const block = paragraph?.parentElement;
  if (!block) throw new Error("the money block is not on the page");
  return Array.from(block.querySelectorAll("p")).map((line) =>
    (line.textContent ?? "").replace(/\s+/g, " ").trim(),
  );
};

afterEach(cleanup);

it("prints the arithmetic on a partly refunded order", async () => {
  route(
    order({
      status: "Paid",
      refundSettledMinor: 15000,
      state: state({
        status: "Paid",
        deliveryStatus: "Packed",
        headline: "placed",
        moneyState: "partly_refunded",
        refundedMinor: 15000,
      }),
    }),
  );

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText("Order total:")).toBeTruthy());
  expect(blockLines("Order total")).toEqual([METHOD_LINE,
    "Order total 500 EGP",
    "Refunded 150 EGP",
    "Remaining 350 EGP",
    dateLine,
  ]);
});

it("says the money is still with the shop while a case is open, instead of Remaining", async () => {
  // The same arithmetic, but the row is one the shop is answering a problem about: "Remaining"
  // there reads as an amount still being argued over, and the sentence above the figures has
  // already named the shop. The label says where the money is. The state comes from the payload's
  // own orderSupport, which is the field the case sentence above this block reads.
  route(
    order({
      status: "Paid",
      refundSettledMinor: 15000,
      orderSupport: {
        action: "view_case",
        caseState: "awaiting_seller",
        reportedAt: "2026-12-10T09:00:00Z",
        closesAt: null,
        refundLimitAt: null,
        sellerNotifiedAt: null,
        caseUnlockedAt: null,
      },
      state: state({
        status: "Paid",
        deliveryStatus: "Packed",
        headline: "problem_reported",
        moneyState: "partly_refunded",
        refundedMinor: 15000,
        caseOpen: true,
        problemOpen: true,
      }),
    }),
  );

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText("Order total:")).toBeTruthy());
  expect(blockLines("Order total")).toEqual([METHOD_LINE,
    "Order total 500 EGP",
    "Refunded 150 EGP",
    "Still with the shop 350 EGP",
    dateLine,
  ]);
  expect(screen.queryByText("Remaining")).toBeNull();
});

it("keeps the neutral word when the case is in a state the build cannot read", async () => {
  // `in_review` is how the payload reports a live case row in a status nothing in the tree writes.
  // A case exists - the case sentence above the figures says so - but the state cannot support a
  // claim about who is holding the money, so the figure keeps the word it had.
  route(
    order({
      status: "Paid",
      refundSettledMinor: 15000,
      orderSupport: {
        action: "view_case",
        caseState: "in_review",
        reportedAt: "2026-12-10T09:00:00Z",
        closesAt: null,
        refundLimitAt: null,
        sellerNotifiedAt: null,
        caseUnlockedAt: null,
      },
      state: state({
        status: "Paid",
        deliveryStatus: "Packed",
        headline: "problem_reported",
        moneyState: "partly_refunded",
        refundedMinor: 15000,
        caseOpen: true,
        problemOpen: true,
      }),
    }),
  );

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText("Order total:")).toBeTruthy());
  expect(blockLines("Order total")).toEqual([METHOD_LINE,
    "Order total 500 EGP",
    "Refunded 150 EGP",
    "Remaining 350 EGP",
    dateLine,
  ]);
  expect(screen.queryByText("Still with the shop")).toBeNull();
});

it("prints how much is not back when the provider could not be read", async () => {
  route(
    order({
      refundStatus: "unverified",
      state: state({ headline: "cancelled", moneyState: "refund_unverified" }),
    }),
  );

  render(<OrderPage />);

  // The state's own sentence still says the confirmation is missing; the figure says how
  // much of the buyer's money is in question, which the block used to leave out.
  await waitFor(() => expect(screen.getByText(refundLineFor("unverified"))).toBeTruthy());
  expect(blockLines("Total Paid")).toEqual([METHOD_LINE,
    "Total Paid 500 EGP",
    "Not confirmed back 500 EGP",
    dateLine,
  ]);
});

it("prints how much is not back when the refund fell to a person", async () => {
  route(
    order({
      refundStatus: "manual",
      state: state({ headline: "cancelled", moneyState: "refund_manual" }),
    }),
  );

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(refundLineFor("manual"))).toBeTruthy());
  expect(blockLines("Total Paid")).toEqual([METHOD_LINE,
    "Total Paid 500 EGP",
    "Not yet back 500 EGP",
    dateLine,
  ]);
});

it("takes the money already back off the outstanding figure", async () => {
  route(
    order({
      refundStatus: "unverified",
      refundSettledMinor: 20000,
      state: state({ headline: "cancelled", moneyState: "refund_unverified", refundedMinor: 20000 }),
    }),
  );

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText("Refunded")).toBeTruthy());
  expect(blockLines("Order total")).toEqual([METHOD_LINE,
    "Order total 500 EGP",
    "Refunded 200 EGP",
    "Not confirmed back 300 EGP",
    dateLine,
  ]);
});

it("prints no outstanding figure on a cash order", async () => {
  // The cancel path records a "manual" row for cash the seller is holding. Nothing went
  // through the platform, so there is nothing for the platform to owe back.
  // No log on purpose: the row's own "manual" is the only thing that could put an
  // outstanding figure here, so this is the case that binds the guard. With a log the
  // money state is unpaid and the block has nothing to print anyway.
  route(
    order({
      paymentMethod: "Cash on Delivery",
      refundStatus: "manual",
      state: null,
    }),
  );

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText("Order total:")).toBeTruthy());
  // The cash voice and the cash refund line are on this row by design; what must not be
  // here is a figure claiming the platform owes the buyer money it never took.
  expect(blockLines("Order total")).toEqual([
    // No log and no refund word: the block states the method, and the total line's own
    // label carries the money answer.
    "Payment method Cash on Delivery",
    "Order total 500 EGP",
    `Refund: ${orderCashRefundLineFor("manual")}`,
    dateLine,
  ]);
});

it("prints the settled figure the row records, and never the arithmetic difference as a refund", async () => {
  // This case used to assert the opposite, and the reason it changed is a fact about the writers
  // rather than a change of taste. The row is a card order, no log, with a settled figure below the
  // total and a refund the provider could not be read for. What it printed was "Not confirmed back
  // 300 EGP" - total minus settled, a figure no column records, labelled as though a refund of that
  // size existed and was unconfirmed - while the money the row does record went unprinted.
  //
  // `refundSettledMinor` is the settled marker, and `settledMarkerFor` moves it by the amount a
  // provider answer or a recorded payout says moved (order-refund-service, order-refund-record.ts);
  // the commitment column beside it is `refundedMinor`. So the marker is evidence money was sent,
  // and it may be named as returned. What is not evidence of anything is the difference between it
  // and the order total.
  route(
    order({
      status: "Paid",
      refundStatus: "unverified",
      refundSettledMinor: 20000,
      state: null,
    }),
  );

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText("Order total:")).toBeTruthy());
  expect(blockLines("Order total")).toEqual([
    // The claim about the money, in the refund's own words rather than the column's "Paid".
    "Payment Status Checking your refund",
    "Payment method Credit Card",
    "Order total 500 EGP",
    // The figure the row records, named as returned. It is the same figure the with-log row prints
    // in its refund sentence, read off the same column.
    "Refunded 200 EGP",
    // The retry sentence is kept: the sweep selects Cancelled rows in "pending" and "unverified"
    // every half hour, so on this row it is true unless one of the three guards stopped it - and
    // the stop-specific sentences are chosen from the guard the row carries.
    `Refund: ${refundLineFor("unverified")}`,
    dateLine,
  ]);
  // Nothing here prices a refund the row did not record: no arithmetic remainder under any label.
  expect(screen.queryByText(/Not confirmed back/)).toBeNull();
  expect(screen.queryByText(/Remaining/)).toBeNull();
  // And the window is not printed on this row: the provider could not be read, so there is no
  // landed refund to give a statement window for.
  expect(screen.queryByText(/5 to 10 business days/)).toBeNull();
});

it("reads the row's own settled figure when the order has no log", async () => {
  // Without a log the block keeps the column's shape - the total stays Total Paid - and
  // the outstanding figure is the only new line. The settled figure has to reach the
  // module from the row, which is what this case binds.
  route(
    order({
      refundStatus: "unverified",
      refundSettledMinor: 20000,
      state: null,
    }),
  );

  render(<OrderPage />);

  // Nothing arrived in the column's reading of this cancelled row, so the total keeps the
  // neutral label - the figure the case is about is the one under it.
  await waitFor(() => expect(screen.getByText("Order total:")).toBeTruthy());
  expect(blockLines("Order total")).toEqual([
    "Payment method Credit Card",
    "Order total 500 EGP",
    // The row's own settled figure, which is what this case exists to bind: it has to reach the
    // module from the row. It is printed as returned, for the reason the case above records.
    "Refunded 200 EGP",
    `Refund: ${refundLineFor("unverified")}`,
    dateLine,
  ]);
});

// The amountless legacy arm: the fold adds `amountMinor ?? 0`, so a refund recorded without an
// amount leaves the settled figure at 0 while the state says money moved. On fixture ORD-9301981
// (80.00 EGP, one amountless refund_settled event) the page said "Part of the 80.00 EGP you paid
// has been refunded" and then printed "Remaining 80.00 EGP" two lines under it.
//
// Today's code always writes an amount, so this arm is reachable through legacy rows rather than
// through a new refund - but the rows exist, and one of them was on the landing database while
// this was written. The case that matters is the pair: the sentence and the figures read together.
it("does not print Remaining as the whole order when the refund has no amount recorded", async () => {
  route(
    order({
      status: "Paid",
      total: 80,
      refundSettledMinor: 0,
      state: state({
        status: "Paid",
        deliveryStatus: "Delivered",
        headline: "placed",
        moneyState: "partly_refunded",
        refundedMinor: 0,
      }),
    }),
  );

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText("Total Paid:")).toBeTruthy());
  // The pair, in one assertion: the sentence says money came back, and no figure on the block
  // contradicts it. "Remaining is absent" alone would have passed on the broken build.
  const lines = blockLines("Total Paid");
  expect(screen.getByText(/Part of the 80 EGP you paid has been refunded/)).toBeTruthy();
  // And the sentence beside the block says nothing either, for the same reason: no figure records
  // how much came back, so neither the remainder nor the finish line may state one.
  expect(screen.queryByTestId("refund-finishing")).toBeNull();
  expect(lines).toEqual([METHOD_LINE, "Total Paid 80 EGP", dateLine]);
});

it("prints the remainder when the refund event carries an amount", async () => {
  route(
    order({
      status: "Paid",
      total: 80,
      refundSettledMinor: 0,
      state: state({
        status: "Paid",
        deliveryStatus: "Delivered",
        headline: "placed",
        moneyState: "partly_refunded",
        refundedMinor: 3000,
      }),
    }),
  );

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText("Order total:")).toBeTruthy());
  expect(blockLines("Order total")).toEqual([METHOD_LINE,
    "Order total 80 EGP",
    "Refunded 30 EGP",
    "Remaining 50 EGP",
    dateLine,
  ]);
});

it("prints the remainder when a later event carries the amount", async () => {
  // The arm that makes the recovery worth doing: the refunded event itself carries no amount and a
  // later one does, and the fold's sum is what the figures read.
  route(
    order({
      status: "Paid",
      total: 80,
      refundSettledMinor: 0,
      state: state({
        status: "Paid",
        deliveryStatus: "Delivered",
        headline: "placed",
        moneyState: "partly_refunded",
        refundedMinor: 5000,
      }),
    }),
  );

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText("Order total:")).toBeTruthy());
  expect(blockLines("Order total")).toEqual([METHOD_LINE,
    "Order total 80 EGP",
    "Refunded 50 EGP",
    "Remaining 30 EGP",
    dateLine,
  ]);
});
