/**
 * @jest-environment jsdom
 */
// The buyer's order page after a case decided that no refund is owed.
//
// The decision writes nothing on the order, so the page said nothing: the buyer
// waited for a refund that had already been refused, and the notification that
// told them "It is on your order page" pointed at a page that did not say it.
// Worse, an order still carrying "manual" or "refunded" from an earlier writer
// showed a refund line beside a decision that refused one - two stories about one
// order, on the row a case was needed for.
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { hrefIsServed } from "@packages/utils/spec-tree";
import { join } from "path";

const USER_APP = join(__dirname, "../../apps/user-ui/src/app");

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
  default: { get: (...args: any[]) => getMock(...args) },
}));

import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";

const DECIDED = "Your case was reviewed and no refund is due on this order.";
const CONTACT = "If you have another problem with this order, contact us.";

const order = (extra: Record<string, any>) => ({
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  status: "Paid",
  paymentMethod: "Credit Card",
  total: 200,
  items: [],
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
  ...extra,
});

afterEach(cleanup);

it("tells the buyer their case was reviewed and no refund is owed, with a way to raise anything else", async () => {
  getMock.mockResolvedValue({
    data: {
      order: order({
        caseDecision: { outcome: "no_refund", decidedAt: "2026-12-03T10:00:00.000Z" },
      }),
    },
  });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(new RegExp(DECIDED.slice(0, 40)))).toBeTruthy());
  // The route it names is the app's own contact page; the product publishes no
  // support address, so none is written into the copy.
  const link = screen.getByText("contact us") as HTMLAnchorElement;
  expect(link.getAttribute("href")).toBe("/contact");
  // And the app serves it, which the literal alone cannot say.
  expect(hrefIsServed(USER_APP, link.getAttribute("href"))).toBe(true);
  // One line at 390: without this the link breaks after "contact" and leaves
  // "us." alone on the next line. Only this paragraph's link - the identical one
  // in the "If you have questions" paragraph for a manual refund is untouched.
  expect(String(link.className).split(/\s+/)).toContain("whitespace-nowrap");
});

it("never shows a refund line beside the decision that refused it", async () => {
  // The order still carries "manual" from the day-old sweep, which the decision
  // does not clear. Read off the order alone, the page promised a refund that the
  // decision on the same order had already refused.
  getMock.mockResolvedValue({
    data: {
      order: order({
        refundStatus: "manual",
        caseDecision: { outcome: "no_refund", decidedAt: "2026-12-03T10:00:00.000Z" },
      }),
    },
  });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(new RegExp(DECIDED.slice(0, 40)))).toBeTruthy());
  expect(screen.queryByText(/Refund:/)).toBeNull();
  expect(screen.queryByText(/our team has been told/i)).toBeNull();
});

it("shows the refund line as before when the case decided something else", async () => {
  // A replacement, or any other outcome, is not this: the refund line is the
  // page's own and must not be suppressed for it.
  getMock.mockResolvedValue({
    data: {
      order: order({
        refundStatus: "manual",
        caseDecision: { outcome: "replacement", decidedAt: "2026-12-03T10:00:00.000Z" },
      }),
    },
  });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Refund:/)).toBeTruthy());
  expect(screen.queryByText(new RegExp(DECIDED.slice(0, 40)))).toBeNull();
  expect(screen.queryByText(new RegExp(CONTACT.slice(0, 30)))).toBeNull();
});
