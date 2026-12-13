/**
 * @jest-environment jsdom
 */
// The case screen told a buyer who had reported a problem that they had not.
//
// It read `help_requests` first, and when that table held no row it never fetched the case at
// all - while the order page, one click away, said "You've already reported a problem" from
// `order_cases`. So the screen said "You have not asked the seller about this order" over a
// case that existed, with a 180-day line inviting a second one.
//
// The reads are now taken together and the case is fetched when anything says one exists,
// including the order's own support answer, which is the one read from order_cases.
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
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: jest.fn() },
}));

import CasePage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/case/page";

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

// The state all six rows are in: the order says there is a case, the request table holds
// nothing, and the window's date is still on the payload - which is what made the wrong
// sentence so plausible.
const route = (over: { helpRequest?: any; supportAction?: string; caseRow?: any } = {}) => {
  const action = over.supportAction ?? "view_case";
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) {
      if (over.caseRow === null) {
        throw Object.assign(new Error("no case"), { response: { status: 404 } });
      }
      return {
        data: {
          case: over.caseRow ?? {
            id: "64c1d2e3f4a5b6c7d8e9f0a1",
            status: "in_review",
            openedAt: "2026-12-10T10:00:00.000Z",
            photos: null,
          },
        },
      };
    }
    if (String(url).includes("help-request")) {
      return {
        data: {
          helpRequest: over.helpRequest ?? null,
          openCase: null,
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
            // The service answers these two together: caseState is set on the arm that says
            // view_case and null everywhere else, so a payload that claims a case in one
            // field and not the other is not one it can produce.
            action: action,
            caseState: action === "view_case" ? "in_review" : null,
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

beforeEach(() => {
  // Call records are what the second case reads, and they accumulate across tests otherwise.
  getMock.mockReset();
});

afterEach(cleanup);

it("shows the case, and never tells a buyer with a case that they have not asked", async () => {
  route();

  render(<CasePage />);

  await waitFor(() => expect(screen.getByRole("heading", { name: "Your case" })).toBeTruthy());
  // The sentence the wrong screen printed, over a case that existed.
  expect(document.body.textContent).not.toMatch(/You have not asked the seller/i);
  // And the ask-only arms are unreachable behind the case: no control, no window date.
  expect(screen.queryByRole("button", { name: /open a case/i })).toBeNull();
  expect(document.body.textContent).not.toMatch(/last day to open one/i);
  expect(document.body.textContent).not.toMatch(/A case can be opened until/i);
});

it("does not fetch the case at all when nothing says one exists", async () => {
  // The other direction: a buyer who has asked nothing gets the ask arm, and the screen must
  // not go looking for a case that is not there.
  route({ supportAction: "report" });

  render(<CasePage />);

  // The sentence renders only after the effect has finished, so the absence below is about a
  // decision the page made rather than about a request still in flight.
  await waitFor(() => expect(document.body.textContent).toMatch(/You have not asked the seller/i));
  expect(getMock.mock.calls.some(([url]) => String(url).includes("/cases/"))).toBe(false);
});
