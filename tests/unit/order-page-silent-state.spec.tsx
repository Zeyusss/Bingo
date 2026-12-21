/**
 * @jest-environment jsdom
 */
// The buyer's order page where the model answers with silence.
//
// A paid, delivered order is the state the money vocabulary has no sentence for: the
// status headline says the parcel arrived, the figures say what was paid, and nothing
// else on the screen has anything to add. `paymentLineOf` returns null for it and the
// payment block prints no label, no line, and no empty value - the silence is the
// answer, not a gap waiting for one.
//
// That is the state a later author is most tempted to fill: "Your payment went
// through", "Paid", "The shop has your money" all read as helpful and all put a second
// voice on a fact the figures above already state. So the case pins the whole money
// block by its exact lines rather than by the absence of one word. A fragment check
// ("does the page say Payment anywhere") passes on a page that rendered nothing at
// all, and would not notice a sentence added under a different label; comparing the
// block's paragraph texts to the two it should have reddens on any line added to it,
// whatever words that line uses.
//
// The second case is the control that keeps the first honest: a state that does have
// a sentence must print it, with its label. Without it, a page that stopped rendering
// the payment block entirely would keep the first case green.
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
import { PAYMENT_LINE } from "../../packages/utils/payment-copy";
import { formatEgp } from "@packages/utils/currency";

const TOTAL = 1200;
const CREATED_AT = "2026-12-01T10:00:00Z";

// The fold's answer for a card order the shop has delivered. Every field the page
// reads is set to the quiet value: no problem, no case, nothing refunded.
const state = (over: Record<string, any> = {}) => ({
  status: "Paid",
  deliveryStatus: "Delivered",
  moneyState: "paid",
  headline: "delivered",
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
  status: "Paid",
  paymentMethod: "Credit Card",
  total: TOTAL,
  refundStatus: null,
  items: [],
  createdAt: CREATED_AT,
  state: state(),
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

// The money block is the div that holds the figure lines. It is reached from a figure
// the block always prints for an order with a log, so the locator cannot quietly find
// some other part of the page and compare that instead.
const blockLines = (anchor: string): string[] => {
  const paragraph = screen.getByText(anchor).closest("p");
  const block = paragraph?.parentElement;
  if (!block) throw new Error("the money block is not on the page");
  return Array.from(block.querySelectorAll("p")).map((line) =>
    (line.textContent ?? "").replace(/\s+/g, " ").trim(),
  );
};

const dateLine = `Date : ${formatDay(CREATED_AT)}`;

afterEach(cleanup);

it("prints no payment line on a paid delivered order", async () => {
  route(order());

  render(<OrderPage />);

  // The page rendered this order: the status sentence is the delivered one.
  await waitFor(() => expect(screen.getByText("It arrived.")).toBeTruthy());

  // What the block says, in full: the figure the log labels with the method beside it, and the
  // date. What this case is about is the money sentence, and there is still none here - no label
  // without a sentence, no sentence without a label, which the vocabulary check below reads
  // directly.
  // The method rides on the cost line, and the label is the shared rule's spelling - with the
  // colon `orderTotalLabel` returns, which is the same label the admin and seller consoles print.
  expect(blockLines("Total Paid:")).toEqual([
    `Total Paid: ${formatEgp(TOTAL)} (Credit Card)`,
    dateLine,
  ]);

  // The label itself, in case a future author puts it somewhere else on the screen.
  expect(screen.queryByText("Payment", { exact: true })).toBeNull();

  // And every sentence the payment vocabulary owns, read from the module rather than
  // typed here: a member added later is checked by this loop without this file being
  // touched, which is the point of asking the module instead of a list.
  const printed = Object.values(PAYMENT_LINE).filter(
    (sentence) => screen.queryByText(sentence) !== null,
  );
  expect(printed).toEqual([]);
});

it("does print the payment line on the state that has one", async () => {
  // The control. An order waiting for a card payment has a sentence of its own, and
  // the block prints it under its label. If this goes green while the case above goes
  // red, the first case is measuring the state; if both went green on a page that
  // renders nothing, it would be measuring nothing.
  route(
    order({
      status: "pending_payment",
      state: state({
        status: "pending_payment",
        deliveryStatus: "Ordered",
        moneyState: "unpaid",
        headline: "awaiting_payment",
      }),
    }),
  );

  render(<OrderPage />);

  await waitFor(() =>
    expect(screen.getByText("We will start on this order when the payment goes through.")).toBeTruthy(),
  );
  expect(screen.getByText("Payment", { exact: true })).toBeTruthy();
  expect(screen.getByText(PAYMENT_LINE.nothingCharged)).toBeTruthy();
  expect(blockLines("Order total:")).toEqual([
    `Payment ${PAYMENT_LINE.nothingCharged}`,
    `Order total: ${formatEgp(TOTAL)} (Credit Card)`,
    dateLine,
  ]);
});
