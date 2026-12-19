/**
 * @jest-environment jsdom
 */
// The completion sentence on a row whose refund status carries whitespace.
//
// `refundInFlight` reads its statuses through `stateOf`, which trims. The two exclusion guards
// the page pairs with it did not: `isHandPayoutStatus` compared `String(value ?? "")` against the
// family, and `refundStateUnconfirmed` compared `String(value ?? "")` against its list. So a
// padded status passed the in-flight test and failed both exclusions, and the page told the buyer
// "150 EGP of this order has been refunded to your payment method" on a hand-payout row - the one
// family this line exists to keep out of.
//
// The block below is asserted whole, not just for the sentence: every status pins what the money
// block says, so a case that passed because the page drew nothing cannot pass here. The four
// unpadded arms already behave; the padded arm is the one the trim changes.
import { render, screen, cleanup } from "@testing-library/react";

const mockOrderId = "64b7f0f0f0f0f0f0f0f0f0f9";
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

const CREATED_AT = "2026-12-01T10:00:00Z";
const DATE_LINE = `Date : ${formatDay(CREATED_AT)}`;

/** The payload the buyer's detail route sends: the fold says paid, the row carries the refund. */
const payloadFor = (refundStatus: string) => ({
  id: mockOrderId,
  status: "Paid",
  deliveryStatus: "Placed",
  paymentMethod: "Credit Card",
  total: 500,
  refundStatus,
  refundSettledMinor: 15000,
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

const paragraphs = (testId: string): string[] =>
  Array.from(screen.getByTestId(testId).querySelectorAll("p")).map((p) =>
    (p.textContent ?? "").replace(/\s+/g, " ").trim(),
  );

const COMPLETION_SENTENCE = "has been refunded to your payment method";

const HAND_PARTIAL =
  "Refund: 150 EGP of the 500 EGP order total has been refunded. The rest of that total is still owed, and our team pays these back by hand. If you have questions, contact us.";
const HAND_PARTIAL_PENDING =
  "Refund: 150 EGP of the 500 EGP order total has been refunded. The rest of that total is still owed, and our team pays these back by hand.";
const PENDING_SENTENCE =
  "Refund: We have not been able to confirm this refund yet. We are still watching it, and if we cannot confirm it, our team takes it over.";
const UNVERIFIED_SENTENCE =
  "Refund: We could not reach your payment provider to check this refund. We will try again, and this page will show the answer once we have it.";

// What each status puts in the money block, measured at this tree with the trim in place. The
// padded arm is the one the trim changes twice over: before it, the completion line was non-null
// on that row, so the block printed "150 EGP of this order has been refunded to your payment
// method" and suppressed the partial line under it; with the guard reading the padded status, the
// completion line is null and the block prints the partial sentence instead, which is true of the
// row. Every entry is asserted whole so the case cannot pass on a page that drew nothing.
const BLOCKS: Array<[string, string[]]> = [
  ["manual", ["Total Paid 500 EGP", HAND_PARTIAL, DATE_LINE]],
  ["manual_pending", ["Total Paid 500 EGP", HAND_PARTIAL_PENDING, DATE_LINE]],
  ["pending", ["Total Paid 500 EGP", PENDING_SENTENCE, DATE_LINE]],
  ["unverified", ["Total Paid 500 EGP", UNVERIFIED_SENTENCE, DATE_LINE]],
  [
    " manual ",
    [
      "Total Paid 500 EGP",
      "Refund: 150 EGP of 500 EGP has been refunded.",
      "It can take 5 to 10 business days to appear in your bank or wallet, depending on your provider.",
      DATE_LINE,
    ],
  ],
];

afterEach(cleanup);

for (const [status, expected] of BLOCKS) {
  it(`does not print the completion sentence for ${JSON.stringify(status)}, and the block is the one this tree draws`, async () => {
    route(payloadFor(status));

    render(<OrderPage />);
    await screen.findByTestId("status-block");

    expect(paragraphs("money-block")).toEqual(expected);
    const page = (document.body.textContent ?? "").replace(/\s+/g, " ");
    expect(page).not.toContain(COMPLETION_SENTENCE);
  });
}
