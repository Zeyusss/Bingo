/**
 * @jest-environment jsdom
 */
// The buyer's page says the unattributable-refund fact at all.
//
// Measured live before this cut, in both arms, on an order whose refund moved with no amount
// recorded: with the mark only in the log the page printed no refund mark of any kind, and with
// the mark on the column it printed none either. So this was not a fold-versus-column gap on this
// screen - the fact had no line, from either home.
//
// The case below mounts the real page rather than calling the block, because the defect the row
// records is a function wired to nothing: a block that answers correctly and a page that never
// passes it the question is green on every unit case and blank on the screen. Dropping
// `refundUnattributed:` from the page's block row is what this case exists to red on.
import { render, screen, cleanup } from "@testing-library/react";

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

const CREATED_AT = "2026-12-01T10:00:00Z";

const UNATTRIBUTED_SENTENCE =
  "A refund was recorded on this order without an amount, so how much came back is not shown here.";

/**
 * A placed, paid card order whose refund moved with no amount recorded, and whose row says
 * nothing about it: the mark lives in the fold alone, which is the state the webhook produces
 * when the append commits and the stamp does not.
 */
const order = (marked: boolean) => ({
  id: mockOrderId,
  status: "Paid",
  deliveryStatus: "Placed",
  paymentMethod: "Credit Card",
  total: 500,
  refundStatus: null,
  refundSettledMinor: 0,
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
    // The mark, from the log alone. `refundUnattributedAt` is absent from the row above, so a
    // page that reads the column cannot see this.
    ...(marked ? { unattributedAt: "2026-12-24T12:05:00.936Z" } : {}),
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

/** Every paragraph of the money block, whitespace collapsed the way the browser renders it. */
const paragraphs = (): string[] =>
  Array.from(screen.getByTestId("money-block").querySelectorAll("p")).map((p) =>
    (p.textContent ?? "").replace(/\s+/g, " ").trim(),
  );

afterEach(cleanup);

describe("the buyer's page prints the unattributable-refund fact", () => {
  it("says it when only the fold carries the mark", async () => {
    route(order(true));
    render(<OrderPage />);

    await screen.findByTestId("money-block");

    expect(paragraphs()).toContain(`Refund: ${UNATTRIBUTED_SENTENCE}`);
  });

  it("says nothing when neither home carries it", async () => {
    route(order(false));
    render(<OrderPage />);

    await screen.findByTestId("money-block");

    expect(paragraphs().join(" ")).not.toContain(UNATTRIBUTED_SENTENCE);
  });
});
