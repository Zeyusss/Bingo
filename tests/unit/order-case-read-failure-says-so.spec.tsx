/**
 * @jest-environment jsdom
 */
// A failed case read used to look exactly like a buyer who never asked.
//
// The `/cases` call sat in a try/catch whose catch set `orderCase` to the request's own copy
// and let the page fall through to the ask arms - so a 500, a 429 or a 404 rendered "You have
// not asked the seller about this order." over a case that exists. Measured live on ORD-1113,
// where the row cannot be converted into a Prisma record at all and the route answers 500.
//
// The three arms still decide WHETHER to fetch. The outcome is separate now: a read that
// failed says it could not load the case, and says nothing else.
import { act, render, screen, cleanup, waitFor } from "@testing-library/react";

// Mutable, because one case has to move the route param while a read for the old order is
// still in flight - the state the cancellation guard exists for.
let mockOrderId = "64b7f0f0f0f0f0f0f0f0f0f0";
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

const getMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: jest.fn() },
}));

import CasePage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/case/page";

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

const route = (
  caseStatus: number | null,
  supportAction = "view_case",
  over: { openCase?: any; thenSucceed?: boolean } = {},
) => {
  let caseReads = 0;
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) {
      caseReads += 1;
      const fail = over.thenSucceed ? caseReads === 1 : true;
      if (!fail) return { data: { case: { id: "c1", status: "in_review", openedAt: "2026-12-10T10:00:00.000Z" } } };
      if (caseStatus === null) return { data: { case: { id: "c1", status: "in_review", openedAt: "2026-12-10T10:00:00.000Z" } } };
      throw Object.assign(new Error("case read failed"), { response: { status: caseStatus } });
    }
    if (String(url).includes("help-request")) {
      // The window's date is on this payload, which is what made the wrong sentence look
      // plausible: a buyer with a case was offered a deadline for opening one.
      return {
        data: {
          helpRequest: null,
          openCase: over.openCase ?? null,
          canOpenCase: false,
          reason: null,
          unlockAt: null,
          reasonSentence: null,
          closesAt: "2027-06-17T00:00:00.000Z",
          refundLimitAt: "2027-06-17T00:00:00.000Z",
        },
      };
    }
    return {
      data: {
        order: {
          id: ORDER_ID,
          status: "Paid",
          deliveryStatus: "Delivered",
          paymentMethod: "Credit Card",
          total: 500,
          items: [],
          createdAt: "2026-11-23T10:00:00.000Z",
          orderSupport: {
            action: supportAction,
            caseState: supportAction === "view_case" ? "in_review" : null,
            reportedAt: "2026-12-10T10:00:00.000Z",
            closesAt: null,
            refundLimitAt: null,
            sellerNotifiedAt: null,
            caseUnlockedAt: null,
          },
        },
      },
    };
  });
};

const expectNoAccusation = () => {
  expect(document.body.textContent).not.toMatch(/You have not asked the seller/i);
  expect(document.body.textContent).not.toMatch(/last day to open one/i);
  expect(document.body.textContent).not.toMatch(/A case can be opened until/i);
  expect(screen.queryByRole("button", { name: /open a case/i })).toBeNull();
};

beforeEach(() => {
  getMock.mockReset();
  mockOrderId = ORDER_ID;
});
afterEach(cleanup);

it.each([
  ["a 500 from the case route", 500],
  ["a 429 on the buyer's bucket", 429],
  ["a 404 behind a support answer that says a case exists", 404],
])("says the case could not be loaded on %s, and never that the buyer did not ask", async (_label, status) => {
  route(status);

  render(<CasePage />);

  await waitFor(() => expect(screen.getByText(/We could not load your case/i)).toBeTruthy());
  expectNoAccusation();
  // And it offers the one thing that can help: another read.
  expect(screen.getByRole("button", { name: /try again/i })).toBeTruthy();
});

it("still shows the case when the read succeeds, so the sentence is not the whole page", async () => {
  route(null);

  render(<CasePage />);

  await waitFor(() => expect(screen.getByRole("heading", { name: "Your case" })).toBeTruthy());
  expect(document.body.textContent).not.toMatch(/We could not load your case/i);
});

it("decides the 404 on the support answer, not on the request's copy of the case", async () => {
  // The clause that makes a 404 a failure: the request still names an open case, so a page that
  // trusted it would render a case card for a case the case read says is not there. The support
  // answer is what decides, and it says one exists.
  route(404, "view_case", { openCase: { id: "c1", status: "awaiting_seller", openedAt: "2026-12-10T10:00:00.000Z" } });

  render(<CasePage />);

  await waitFor(() => expect(screen.getByText(/We could not load your case/i)).toBeTruthy());
  expectNoAccusation();
});

it("keeps the case's word in the heading when the read failed", async () => {
  route(500);

  render(<CasePage />);

  await waitFor(() => expect(screen.getByText(/We could not load your case/i)).toBeTruthy());
  expect(screen.getByRole("heading", { name: "Your case" })).toBeTruthy();
});

it("clears the failure when the retry succeeds", async () => {
  // The retry this cut adds: without clearing the state at the top of the effect the failure
  // sentence outlives the read that replaced it, because the render checks it first.
  route(500, "view_case", { thenSucceed: true });

  render(<CasePage />);

  await waitFor(() => expect(screen.getByText(/We could not load your case/i)).toBeTruthy());
  screen.getByRole("button", { name: /try again/i }).click();

  await waitFor(() => expect(screen.getByRole("heading", { name: "Your case" })).toBeTruthy());
  expect(document.body.textContent).not.toMatch(/We could not load your case/i);
  expect(document.body.textContent).not.toMatch(/You have not asked the seller/i);
});

it("does not let a late failure from the previous order's read land on the next one", async () => {
  // The guard in the catch, which nothing else pins. Order A's case read is still open when the
  // route moves to order B; B loads its case; then A's read rejects. Without the guard that
  // rejection overwrites B with "We could not load your case." on an order that loaded fine -
  // the same wrong sentence this cut exists to remove, on the other side of a navigation.
  const orderA = "64b7f0f0f0f0f0f0f0f0f0f0";
  const orderB = "64c8a1b2c3d4e5f6a7b8c9d0";
  let rejectA: ((reason?: any) => void) | null = null;

  getMock.mockImplementation((url: string) => {
    const target = String(url);
    if (target.includes(`/cases/${orderA}`)) {
      return new Promise((_resolve, reject) => {
        rejectA = reject;
      });
    }
    if (target.includes(`/cases/${orderB}`)) {
      return Promise.resolve({ data: { case: { id: "case-b", status: "in_review", openedAt: "2026-12-10T10:00:00.000Z" } } });
    }
    if (target.includes("help-request")) {
      return Promise.resolve({
        data: {
          helpRequest: null,
          openCase: null,
          canOpenCase: false,
          reason: null,
          unlockAt: null,
          reasonSentence: null,
          closesAt: "2027-06-17T00:00:00.000Z",
          refundLimitAt: "2027-06-17T00:00:00.000Z",
        },
      });
    }
    return Promise.resolve({
      data: {
        order: {
          id: target.includes(orderB) ? orderB : orderA,
          status: "Paid",
          deliveryStatus: "Delivered",
          paymentMethod: "Credit Card",
          total: 500,
          items: [],
          createdAt: "2026-11-23T10:00:00.000Z",
          orderSupport: {
            action: "view_case",
            caseState: "in_review",
            reportedAt: "2026-12-10T10:00:00.000Z",
            closesAt: null,
            refundLimitAt: null,
            sellerNotifiedAt: null,
            caseUnlockedAt: null,
          },
        },
      },
    });
  });

  const { rerender } = render(<CasePage />);
  await waitFor(() => expect(rejectA).not.toBeNull());

  mockOrderId = orderB;
  rerender(<CasePage />);
  await waitFor(() => expect(screen.getByRole("heading", { name: "Your case" })).toBeTruthy());
  expect(document.body.textContent).not.toMatch(/We could not load your case/i);

  // Now the abandoned read for A fails, after B is on screen. Inside act(), because a state
  // update from a promise nobody awaited does not flush on its own and the assertion would
  // then pass whether or not the guard is there.
  await act(async () => {
    rejectA!(Object.assign(new Error("late failure"), { response: { status: 500 } }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  expect(document.body.textContent).not.toMatch(/We could not load your case/i);
  expect(screen.getByRole("heading", { name: "Your case" })).toBeTruthy();
});
