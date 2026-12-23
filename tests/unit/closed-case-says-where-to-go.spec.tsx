/**
 * @jest-environment jsdom
 */
// A closed case, and the one thing a buyer can still do.
//
// Row 3768. The page said "This case is closed. Only an admin can reopen it." - the rule, and no way
// to reach the person the rule names. The note route's refusal carries the next move ("use the
// contact page and tell us what has changed"), and the page deliberately withholds the note field on
// a closed case so that refusal is what a buyer would read - except a buyer never reaches it, because
// nothing on the page offers the field. So the two sentences never met a reader in one place.
//
// The sentence now travels with the closed state, from the shared copy module beside the route's own
// version of the same move. The control matters as much as the case: an open case must not tell the
// buyer to go to the contact page, because there the field is on screen and a note is the right move.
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
import { CASE_CLOSED_NEXT_MOVE } from "../../packages/utils/case-note";

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

const ASK = {
  helpRequest: { id: "h1", createdAt: "2026-12-01T10:00:00Z", type: "damaged" },
  openCase: { id: "c1", status: "closed" },
  canOpenCase: false,
  reason: "case_already_open",
  unlockAt: null,
  reasonSentence: null,
};

const closedCase = {
  id: "c1",
  status: "closed",
  decisionOutcome: "no_refund",
  decidedAt: "2026-12-09T10:00:00Z",
  openedAt: "2026-12-03T10:00:00Z",
};

const serve = (payload: any, orderCase: any) => {
  getMock.mockImplementation((url: string) => {
    if (String(url).includes("/get-order-details/"))
      return Promise.resolve({ data: { order: { id: ORDER_ID, status: "Paid", paymentMethod: "Credit Card", total: 200 } } });
    if (String(url).includes("/help-request/")) return Promise.resolve({ data: payload });
    if (String(url).includes("/cases/")) return Promise.resolve({ data: { case: orderCase } });
    return Promise.reject(new Error(`unexpected read ${url}`));
  });
};

beforeEach(() => jest.clearAllMocks());
afterEach(cleanup);

it("tells a buyer on a closed case where to go, not only who can reopen it", async () => {
  serve(ASK, closedCase);

  render(<CasePage />);

  await waitFor(() => expect(screen.getByText(/This case is closed\. Only an admin can reopen it\./)).toBeTruthy());
  expect(screen.getByText(new RegExp(CASE_CLOSED_NEXT_MOVE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))).toBeTruthy();
});

it("does not send a buyer on a live case to the contact page", async () => {
  serve({ ...ASK, openCase: { id: "c1", status: "open" } }, { ...closedCase, status: "open", decisionOutcome: null });

  render(<CasePage />);

  // The live case's own control is the anchor: the note field is on screen here, so the page is
  // rendering this case and the contact-page move has no business beside it.
  await waitFor(() => expect(screen.getByRole("button", { name: "Add to case" })).toBeTruthy());
  expect(screen.queryByText(/contact page/)).toBeNull();
});
