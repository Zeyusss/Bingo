/**
 * @jest-environment jsdom
 */
// The refund state a buyer is told about, when the status the route sent carries whitespace.
//
// `refundInFlight` reads its statuses through `stateOf`, which trims. Nothing else on the page
// did: the refund view, the two cash refund lines, the card-case state, `isHandPayoutStatus` and
// the unconfirmed check all compared the raw value. A padded status therefore passed the in-flight
// test, failed every exclusion, and - because the view was built from the raw value - printed no
// state sentence at all. The only thing such a row said about the money was the completion line,
// which was false.
//
// What each column can prove is different, and the case is written to that difference rather than
// around it.
//
// The order's column proves the whole fix. Its unpadded twin prints its own state's sentence - the
// hand sentence for `manual` and `manual_pending`, the pending and unverified cautions for the other
// two - so the padded row is measured against a sentence that is right, and the hand arms also name
// the rail the row uses.
//
// The case's column is NOT driven here, and the reason is measured rather than assumed: on this
// fixture the refund line the case column prints is the order's own partial line. Rendering the
// same order with no case row at all leaves that paragraph exactly where it was, so a case-column
// assertion would be asserting the order column twice. The case's own line, where it appears, is
// the card-voiced one the money reviewer filed, and reaching it needs a fixture this cut does not have.
//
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

const CREATED_AT = "2026-12-01T10:00:00Z";
const COMPLETION_SENTENCE = "has been refunded to your payment method";

type Column = "order" | "case";

/** The payload the buyer's detail route sends: the fold says paid, the row carries the refund. */
const payloadFor = (column: Column, status: string) => ({
  id: mockOrderId,
  status: "Paid",
  deliveryStatus: "Placed",
  paymentMethod: "Credit Card",
  total: 500,
  refundStatus: column === "order" ? status : null,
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

const route = (column: Column, status: string, noCase = false) =>
  getMock.mockImplementation(async (url: string) => {
    if (process.env.DEBUG_URLS) console.log("URL", url);
    if (String(url).toLowerCase().includes("case")) {
      return { data: { case: noCase ? null : { refundStatus: column === "case" ? status : null } } };
    }
    if (String(url).includes("/help-request/")) {
      return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    }
    return { data: { order: payloadFor(column, status) } };
  });

const paragraphs = (): string[] =>
  Array.from(screen.getByTestId("money-block").querySelectorAll("p")).map((p) =>
    (p.textContent ?? "").replace(/\s+/g, " ").trim(),
  );

const refundParagraphs = (): string[] => paragraphs().filter((p) => p.startsWith("Refund:"));

const renderWith = async (column: Column, status: string, noCase = false) => {
  route(column, status, noCase);
  render(<OrderPage />);
  await screen.findByTestId("status-block");
  // The case arrives on its own fetch, so the block is not the signal that it landed.
  await new Promise((resolve) => setTimeout(resolve, 40));
  const page = (document.body.textContent ?? "").replace(/\s+/g, " ");
  const refunds = refundParagraphs();
  cleanup();
  return { page, refunds };
};

// The four states `refundInFlight` lists. Padded, each one is a row whose status the page could
// not read at all.
const IN_FLIGHT = ["manual", "manual_pending", "pending", "unverified"] as const;

afterEach(cleanup);

for (const state of IN_FLIGHT) {
  it(`prints the same refund sentence for a padded ${JSON.stringify(state)} on the order column, and never the completion line`, async () => {
    const twin = await renderWith("order", state);
    const padded = await renderWith("order", ` ${state} `);

    // The control, asserted first: the unpadded row says something true about the money. If it
    // does not, this fixture cannot measure the padded row and the case says so rather than
    // passing on two silent pages.
    expect(twin.refunds.length).toBeGreaterThan(0);
    expect(twin.page).not.toContain(COMPLETION_SENTENCE);

    // The claim: the padded row says the same thing, and does not say the false thing.
    expect(padded.refunds).toEqual(twin.refunds);
    expect(padded.page).not.toContain(COMPLETION_SENTENCE);

    // And on the hand arms the sentence names the rail the row actually uses. A view built from
    // the padded value is a card-shaped view, so the padded row loses the hand sentence the twin
    // has - which is what this assertion reds on.
    //
    // The card rail is NOT asserted absent here, and the reason is narrow: on the buggy page this
    // collection is empty, so `not.toContain("bank or wallet")` would be satisfied by exactly the
    // absence it exists to detect - a guard that cannot fail. The rail words are not confined to
    // the note paragraph either (`refund-copy.ts` carries "in your bank or wallet" in sentences
    // that render inside the `Refund:` paragraph), so the helper would collect them when they do
    // appear; the assertion is dead because its region is empty when the bug fires, not because
    // the helper cannot see a rail.
    if (state === "manual" || state === "manual_pending") {
      expect(padded.refunds.join(" ")).toContain("pays these back by hand");
    }
  });
}
