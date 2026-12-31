/**
 * @jest-environment jsdom
 */
// The payment line and the refund line on one screen, saying one thing.
//
// An order with no log has two sentences about its money: "Payment Status" and "Refund".
// The first printed the database status, and a refund writes `refundStatus`, not `status`,
// so a refunded row read "Payment Status: Paid" directly above a refund line saying the
// money came back. Two answers to one question, on the screen a buyer reads to find out
// where their money is.
//
// The fix is not a second vocabulary. The payment line now prints the refund view's own
// label, which comes from `refundLabelFor` - the function the refund block's words come
// from - so the two sentences cannot drift: there is no word here to edit on its own. These
// cases assert the agreement by calling that same function, so a page that hardcodes a word
// reddens the moment the module's word is not that word.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

jest.mock("next/navigation", () => ({
  useParams: () => ({ orderId: "64b7f0f0f0f0f0f0f0f0f0f0" }),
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
import { moneyStatementForStatus } from "@packages/utils/order-status";

const row = (extra: any = {}) => ({
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  status: "Paid",
  paymentMethod: "Credit Card",
  total: 500,
  refundStatus: null,
  items: [],
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
  // No `state`: this is the row the guard is for, an order with no log, where the columns
  // are the whole truth the page has.
  ...extra,
});

const route = (order: any) =>
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) {
      throw Object.assign(new Error("no case"), { response: { status: 404 } });
    }
    if (String(url).includes("/help-request/")) {
      return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    }
    return { data: { order } };
  });

// The value the page printed under "Payment Status", which is what a buyer reads as the
// answer to "where is my money".
const paymentWord = () =>
  screen.getByText("Payment Status").parentElement?.textContent?.replace("Payment Status", "").trim();

// The line the block prints on a row with no log and no refund word: what the payload knows
// about the payment, which is the method.
// How the buyer paid, read off the cost line, which is where it rides now: the block prints the
// method on every row instead of on the one branch that used to have a line for it.
const methodLine = () =>
  screen
    .getByText(/^(Total Paid:|Order total:)/)
    .parentElement?.textContent?.match(/\(([^)]+)\)/)?.[1] ?? null;

afterEach(cleanup);

it("states a refunded row's refund once: the Refund paragraph carries it and the payment line does not repeat it", async () => {
  route(row({ refundStatus: "refunded", refundedMinor: 50000, refundSettledMinor: 50000 }));

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Refund:/)).toBeTruthy());
  // One fact, in the place that carries the figure and the sentence around it. The payment line
  // used to print the same word under a label promising a status - "Payment Status: Refunded"
  // directly above the refund paragraph - which is the duplicate this case now refuses. That is a
  // reversal of what this case used to assert, and the reversal is the cut.
  expect(screen.queryByText("Payment Status")).toBeNull();
});

it("states a still-owed refund once, on the same terms", async () => {
  // The other side of the same defect: the money has not moved, and "Paid" over a refund line
  // saying it is pending leaves the buyer to work out which sentence to believe - while the refund
  // word over the same paragraph is the duplicate. The paragraph answers; the payment line stays out.
  route(row({ refundStatus: "pending" }));

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Refund:/)).toBeTruthy());
  expect(screen.queryByText("Payment Status")).toBeNull();
});

it("states a refused refund once, under Case decision rather than under the payment line", async () => {
  // The refusal is the fifth shape: `manual_refused` renders no `Refund:` paragraph at all, so a
  // union built from the four `Refund:` gates would let the payment line print the refund word
  // beside the framing - and a page that suppressed on the refund view's word alone would say
  // nothing about the money anywhere on it.
  route(row({ caseDecision: { outcome: "no_refund", reasonCode: null } }));

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Case decision:/)).toBeTruthy());
  expect(screen.queryByText("Payment Status")).toBeNull();
});

it("renders no comment text on the page, in either arm of the payment line", async () => {
  // A `//` line between two JSX tags is not a comment: it is a child, and React renders it. The first
  // version of this cut put two of them inside the payment line's fragment and every order page printed
  // them above the status - on all eight shapes rendered, which is every buyer. None of the 554 cases
  // around this page could see it, because every one of them asserts what IS on the page.
  //
  // So this asserts absence, twice: the exact note that escaped, and the shape that let it out. The
  // second is the class, and it is the one that catches the next cut.
  for (const extra of [{ status: "Paid", refundStatus: null }, { refundStatus: "refunded", refundedMinor: 50000, refundSettledMinor: 50000 }]) {
    route(row(extra));
    render(<OrderPage />);
    await waitFor(() => expect(screen.getByText("Total Paid:")).toBeTruthy());
    const text = document.body.textContent ?? "";
    expect(text).not.toContain("Nothing to say when the block below states the refund");
    expect(text).not.toMatch(/\/\/ /);
    cleanup();
  }
});

it("keeps the payment line where no refund paragraph prints, because it is the only money answer there", async () => {
  // The other half of the gate, and the half a suppression can quietly eat: on a row with no refund
  // fact at all, nothing below states the money, so the payment line has to. Without this case the
  // union could be `true` everywhere and every case above would still pass.
  route(row({ status: "Paid", refundStatus: null }));

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText("Payment Status")).toBeTruthy());
  expect(paymentWord()).toBe(moneyStatementForStatus("Paid"));
});

it("keeps the paid answer when the refund attempt failed, because the money did not move", async () => {
  // The guard is scoped to the states where the refund view speaks for the money. A failed
  // refund leaves it with the shop and the buyer still owed it; replacing "Paid" with
  // "Refund failed" here would drop the fact that they paid at all.
  route(row({ refundStatus: "failed" }));

  render(<OrderPage />);

  // The paid answer is the total line's own label now that the block prints the method
  // rather than the order's status word. What must not happen is the failed attempt being
  // spoken as money on its way back.
  await waitFor(() => expect(screen.getByText("Total Paid:")).toBeTruthy());
  expect(methodLine()).toBe("Credit Card");
  expect(document.body.textContent).not.toMatch(/Checking your refund|Refunded in full|has been refunded/i);
});

it("leaves a cancelled order's line alone, because it claims nothing about the money", async () => {
  // The guard replaces a claim, not a status. "Cancelled" is about the order and is not a
  // payment word, so the refund view must not speak here: the cost line carries the method, and
  // the refund line under it is a second fact rather than a second answer.
  //
  // The label reads "Total Paid:" and not "Order total:", which is `orderTotalLabel`'s answer and
  // not this block's: a refund fact on the row means the order took money, whatever the status
  // column says now. The block used to keep its own version of that question and answered it the
  // other way here; #2125 moved the question into the module, and a second rule beside it is the
  // drift this cut removes.
  route(row({ status: "Cancelled", refundStatus: "unverified" }));

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText("Total Paid:")).toBeTruthy());
  expect(methodLine()).toBe("Credit Card");
  expect(document.body.textContent).not.toMatch(/Checking your refund/);
});

it("leaves the payment line to the state when the order has a log", async () => {
  // The state path was already one story: the headline says Refunded and the figures say
  // what came back. The refund word is for the rows with no history, and a state that
  // carries the money fact must not be spoken over.
  route(
    row({
      refundStatus: "refunded",
      refundSettledMinor: 50000,
      state: {
        status: "Paid",
        deliveryStatus: "Delivered",
        moneyState: "refunded",
        headline: "refunded",
        paymentTerms: "prepaid",
        refundedMinor: 50000,
        problemOpen: false,
        problemResolved: false,
        caseOpen: false,
        unknownKinds: [],
      },
    }),
  );

  render(<OrderPage />);

  await waitFor(() => expect(screen.getAllByText("Refunded").length).toBeGreaterThan(0));
  // No payment line at all: on a state that carries the money fact the block adds nothing,
  // because the status sentence above it already answered.
  expect(screen.queryByText("Payment Status")).toBeNull();
});
