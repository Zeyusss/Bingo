/**
 * @jest-environment jsdom
 */
// The buyer's page covers every arm where a person, not the payment method, pays the money back.
//
// The page kept its own list of hand-payout states, three long, beside the module's family, four
// long: `failed` was missing. Nothing showed, and the reason is worth stating exactly, because the
// two assertions below hold the arm the render cannot: the completion line needs the guard to be
// false AND the line to be printable, and the page excludes a second way - `refundStateUnconfirmed`
// suppresses it on `pending` and `unverified`. Those are the only two in-flight states the page's
// old list did not already name, so a status reading `failed` could never print the sentence with
// that list, whatever the guard answered. The coverage was a coincidence of two lists agreeing on
// today's states rather than a property of the code.
//
// So the render below proves the guard on the arms that can print the line - `manual` and
// `manual_pending` are in `refundInFlight` and not in `refundStateUnconfirmed` - and the two source
// assertions are what hold the other two members, which no fixture here can make print anything.
// Together they are the case; either alone would be a claim the code does not support.
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const mockOrderId = "64b7f0f0f0f0f0f0f0f0f0f2";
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
import { HAND_PAYOUT_ARMS, isHandPayoutStatus } from "../../packages/utils/refund-copy";

const CREATED_AT = "2026-12-01T10:00:00Z";
// A settled figure above zero, which is what the completion claim needs to be able to print at all:
// the guard this case exercises sits between the figure and the sentence.
const SETTLED = 15000;

const orderWith = (row: { refundStatus: string | null }) => ({
  id: mockOrderId,
  status: "Paid",
  deliveryStatus: "Placed",
  paymentMethod: "Credit Card",
  total: 500,
  refundStatus: row.refundStatus,
  refundSettledMinor: SETTLED,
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

// The state lives on the case and the order's own column is empty, which is the shape a card row
// takes when the refund paths wrote the case. That matters: with the column empty the refund view is
// silent, so the sentence disjunct cannot match and the guard has to answer from the status alone.
const routeWithCase = (row: { refundStatus: string | null }, caseRefundStatus: string) =>
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) {
      return { data: { case: { refundStatus: caseRefundStatus } } };
    }
    if (String(url).includes("/help-request/")) {
      return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    }
    return { data: { order: orderWith(row) } };
  });

const pageText = () => (document.body.textContent ?? "").replace(/\s+/g, " ");

afterEach(cleanup);

describe("the page stands the completion claim down on every hand-payout arm", () => {
  for (const state of HAND_PAYOUT_ARMS.states) {
    it(`does not say the money came back through the payment method on a case reading ${state}`, async () => {
      routeWithCase({ refundStatus: null }, state);

      render(<OrderPage />);
      await waitFor(() => expect(screen.getByText("Order Items")).toBeTruthy());
      await new Promise((resolve) => setTimeout(resolve, 40));

      const page = pageText();
      // What this arm proves depends on the member, and the header says which: on `manual` and
      // `manual_pending` the line is printable and this guard is the only thing between the row and
      // it, which is why removing the case read reds those two. On `manual_settled` and `failed` the
      // line cannot print at all - `refundInFlight` does not count either as in flight - so this
      // assertion passes whatever the guard answers, and the source assertions below are what hold
      // those members.
      expect(page.split("has been refunded to your payment method").length - 1).toBe(0);
    });
  }
});

describe("the page asks the module rather than keeping a list of its own", () => {
  const source = readFileSync(
    join(__dirname, "../../apps/user-ui/src/app/(routes)/order/[orderId]/page.tsx"),
    "utf8",
  );

  it("carries no hand-payout state literal", () => {
    // Any array of two or more of the family's states in the page is the third copy this cut
    // removed. The check is on the literal, because a page that reads the family has no reason to
    // spell a state out, and a page that spells one out is one edit away from the list that was
    // three long while the module's was four.
    const literal = /\[\s*["'](?:manual|manual_pending|manual_settled|failed)["']\s*,/;
    expect(source).not.toMatch(literal);
  });

  it("asks the module's membership question", () => {
    expect(source).toContain("isHandPayoutStatus(");
  });
});

describe("the membership question answers from the family", () => {
  it("says yes to every member the family lists", () => {
    for (const state of HAND_PAYOUT_ARMS.states) {
      expect([state, isHandPayoutStatus(state)]).toEqual([state, true]);
    }
  });

  it("says no to the states a payment method owns, and to nothing at all", () => {
    // `pending` and `unverified` are the provider's business and are in flight on the other side of
    // this guard; `refunded` is the card sentence; an absent status is not a promise.
    for (const state of ["pending", "unverified", "refunded", "", null, undefined]) {
      expect([state, isHandPayoutStatus(state)]).toEqual([state, false]);
    }
  });
});
