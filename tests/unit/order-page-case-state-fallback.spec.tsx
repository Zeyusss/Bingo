/**
 * @jest-environment jsdom
 */
// A case row in a state this build does not name - two live rows carry `awaiting_admin` -
// still has to reach the buyer as the case they already have. What the page must NOT do is
// print a guess about where that case is: "Our team is looking at it" is a claim about a
// holder, and a build that has just admitted it cannot name the state has no business
// making it. So the fallback says only what the page knows, and it is the same sentence for
// this status and for the next one nobody has written yet.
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
jest.mock("@packages/utils/currency", () => ({
  toMinorUnits: (value: number) => Math.round(Number(value) * 100),
  formatEgp: (value: number) => `${value} EGP`,
}));

const getMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: jest.fn() },
}));

import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";

const reportedAt = "2026-12-08T10:00:00.000Z";

const answerWith = (caseState: string) => {
  getMock.mockImplementation(async (url: string) => {
    if (url.includes("help-request")) {
      throw Object.assign(new Error("Case bucket limited"), { response: { status: 429 } });
    }
    return {
      data: {
        order: {
          id: "64b7f0f0f0f0f0f0f0f0f0f0",
          paymentMethod: "Credit Card",
          status: "Paid",
          deliveryStatus: "Delivered",
          total: 200,
          items: [],
          createdAt: new Date(Date.now() - 20 * 86400000).toISOString(),
          orderSupport: {
            action: "view_case",
            closesAt: null,
            refundLimitAt: null,
            sellerNotifiedAt: null,
            caseUnlockedAt: null,
            caseState,
            reportedAt,
          },
        },
      },
    };
  });
};

afterEach(cleanup);

it("prints only what it knows for a state it cannot name, and never a guess at where the case is", async () => {
  answerWith("in_review");
  render(<OrderPage />);

  await waitFor(() =>
    expect(screen.getByText("You've already reported a problem on this order.")).toBeTruthy(),
  );
  // No holder, no promise, no timeline - the three things a fallback must not invent.
  expect(screen.queryByText(/looking at it/i)).toBeNull();
  expect(screen.queryByText(/a decision has been made/i)).toBeNull();
  // And the case itself is still reachable.
  expect(screen.getByRole("link", { name: /case/i })).toBeTruthy();
});

it("prints no undefined for a state the page has never heard of", async () => {
  // The string a service that ships ahead of this build would send. The map has no key for
  // it and the type does not know it, so the only thing standing between the buyer and
  // "You reported a problem on 10 Dec 2026. undefined" is the lookup being total.
  answerWith("awaiting_admin");
  render(<OrderPage />);

  await waitFor(() =>
    expect(screen.getByText("You've already reported a problem on this order.")).toBeTruthy(),
  );
  expect(document.body.textContent).not.toContain("undefined");
});

it("keeps the named states on their own sentences", async () => {
  answerWith("awaiting_seller");
  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/the shop is looking at it/i)).toBeTruthy());
  expect(screen.queryByText("You've already reported a problem on this order.")).toBeNull();
});
