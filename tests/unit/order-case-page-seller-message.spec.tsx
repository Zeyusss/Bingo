/**
 * @jest-environment jsdom
 */
// What the buyer's case page says while the seller has the case.
//
// The old sentence - "We have asked the seller for an answer. They have 48 hours
// to reply." - is false in the one situation that matters: the seller has
// written, and what they wrote is a question. A buyer reading it concludes they
// are being ignored. The page now has a fact for that (order_cases.
// sellerMessagedAt) and prints it, and where it does not have the fact it claims
// nothing either way rather than guessing.
//
// A message is never called a reply or an answer here: it does not decide
// anything, and the seller's own 48 hours are still running.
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

const WAITING = {
  helpRequest: { id: "h1", createdAt: "2026-12-01T10:00:00Z", caseOpenedAt: "2026-12-03T10:00:00Z" },
  openCase: { id: "c1", status: "awaiting_seller" },
  canOpenCase: false,
  reason: "case_already_open",
  unlockAt: null,
  reasonSentence: "This order already has a case open.",
};

const serve = (orderCase: any) => {
  getMock.mockImplementation((url: string) => {
    if (String(url).includes("/get-order-details/")) return Promise.resolve({ data: { order: null } });
    if (String(url).includes("/help-request/")) return Promise.resolve({ data: WAITING });
    if (String(url).includes("/cases/")) return Promise.resolve({ data: { case: orderCase } });
    return Promise.reject(new Error(`unexpected read ${url}`));
  });
};

const caseRow = (overrides: any = {}) => ({
  id: "c1",
  status: "awaiting_seller",
  openedAt: "2026-12-03T10:00:00Z",
  ...overrides,
});

beforeEach(() => jest.clearAllMocks());
afterEach(cleanup);

it("says the seller has written, and that it is a question rather than their answer", async () => {
  serve(caseRow({ sellerMessagedAt: "2026-12-10T09:00:00Z" }));

  render(<CasePage />);

  await waitFor(() =>
    expect(
      screen.getByText(
        "We have asked the seller for an answer. The seller has written to you in the conversation, and that is a question, not their answer. They have 48 hours to decide.",
      ),
    ).toBeTruthy(),
  );
  // A message is not an answer, and the page must not soften it into one.
  expect(screen.queryByText(/has replied/i)).toBeNull();
  expect(screen.queryByText(/has answered/i)).toBeNull();
  expect(screen.queryByText(/They have 48 hours to reply/i)).toBeNull();
});

it("claims nothing about writing when the case has no such fact", async () => {
  serve(caseRow());

  render(<CasePage />);

  await waitFor(() =>
    expect(
      screen.getByText(
        "We have asked the seller for an answer. They have 48 hours to decide, and anything they say in the conversation is a question, not their answer.",
      ),
    ).toBeTruthy(),
  );
  expect(screen.queryByText(/has written/i)).toBeNull();
  expect(screen.queryByText(/has answered/i)).toBeNull();
});

it("prints the same sentence that claims nothing when the buyer has more than one case open", async () => {
  // A message names no case, so with two waiting at the same shop neither is
  // stamped - this page then holds no fact that the seller wrote about this
  // order, and it says nothing rather than guessing. It prints the same words as
  // the case above on purpose: the page has no count of the buyer's cases, so
  // the two situations are one situation here.
  serve(caseRow());

  render(<CasePage />);

  await waitFor(() =>
    expect(
      screen.getByText(
        "We have asked the seller for an answer. They have 48 hours to decide, and anything they say in the conversation is a question, not their answer.",
      ),
    ).toBeTruthy(),
  );
  expect(screen.queryByText(/has written/i)).toBeNull();
});
