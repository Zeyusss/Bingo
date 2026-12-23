/**
 * @jest-environment jsdom
 */
// The buyer's case page, on the one row where a refund was attempted and refused.
//
// Row MACAT6Q4. The refusal is stamped on the order (`refundStatus: "manual"` plus
// `refundProviderRefusedAt`), and `refundStatusOf` is the one reader that turns those
// two facts into `manual_refused`. The order page and the copy module were given that
// state; the case page reaches it through the same reader, and nothing mounted the case
// page to prove it - so a page that stopped asking would have kept every suite green.
//
// The second case is the control the state needs: an ordinary `manual` row (a cash
// dispute, a row the sweep cannot watch) must keep the hand-refund sentence and must not
// be told the provider refused anything, because nothing refused it.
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

const getMock = jest.fn();
const postMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: (...args: any[]) => postMock(...args) },
}));

import CasePage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/case/page";

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

const ASK = {
  helpRequest: { id: "h1", createdAt: "2026-12-01T10:00:00Z", type: "damaged" },
  openCase: { id: "c1", status: "decided" },
  canOpenCase: false,
  reason: "case_already_open",
  unlockAt: null,
  reasonSentence: null,
};

// `decisionOutcome` is what makes the page print the money line at all, so the case row
// carries one in both tests: the difference between them is the order's stamp and nothing
// else, which is what makes the pair a control rather than two fixtures.
const decidedCase = {
  id: "c1",
  status: "decided",
  decisionOutcome: "full_refund",
  decidedAt: "2026-12-09T10:00:00Z",
  openedAt: "2026-12-03T10:00:00Z",
};

const order = (extra: any = {}) => ({
  id: ORDER_ID,
  status: "Paid",
  paymentMethod: "Credit Card",
  total: 200,
  refundStatus: "manual",
  ...extra,
});

const serve = (payload: any, orderCase: any, orderPayload: any) => {
  getMock.mockImplementation((url: string) => {
    if (String(url).includes("/get-order-details/")) return Promise.resolve({ data: { order: orderPayload } });
    if (String(url).includes("/help-request/")) return Promise.resolve({ data: payload });
    if (String(url).includes("/cases/")) return Promise.resolve({ data: { case: orderCase } });
    return Promise.reject(new Error(`unexpected read ${url}`));
  });
};

beforeEach(() => jest.clearAllMocks());
afterEach(cleanup);

it("tells the buyer the provider refused, and that the money is still owed", async () => {
  serve(ASK, decidedCase, order({ refundProviderRefusedAt: "2026-12-10T10:00:00Z" }));

  render(<CasePage />);

  await waitFor(() =>
    expect(screen.getByText(/tried to send your refund back to your payment provider and it was refused/)).toBeTruthy()
  );
  // The ordinary hand sentence would say the team pays these back "rather than through your
  // payment method", which reads as a choice; on this row it would be a second, wrong story.
  expect(screen.queryByText(/rather than through your payment method/)).toBeNull();
});

it("keeps the ordinary hand-refund sentence on a manual row nothing refused", async () => {
  serve(ASK, decidedCase, order());

  render(<CasePage />);

  await waitFor(() =>
    expect(screen.getByText(/The money is still owed to you\. Our team pays these back by hand/)).toBeTruthy()
  );
  expect(screen.queryByText(/refused/)).toBeNull();
});
