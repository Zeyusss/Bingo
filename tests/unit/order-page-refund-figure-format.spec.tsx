/**
 * @jest-environment jsdom
 */
// The refund line with the page's real currency helper.
//
// The other order-page specs mock formatEgp as a template string, so they prove the
// sentence builder and not the formatting. Buyer-facing copy about money reads
// "150.00 EGP of 500.00 EGP has been refunded.", with the piastre and the thousands
// separator the rest of the page uses; a sentence builder that quietly got "150 EGP"
// would pass every mocked case and still ship the wrong line. Nothing in this file mocks @packages/utils/currency.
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
  default: { get: (...args: any[]) => getMock(...args), post: jest.fn(), put: jest.fn() },
}));

import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";

const partlyRefunded = {
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  status: "Paid",
  paymentMethod: "Credit Card",
  total: 500,
  refundSettledMinor: 15000,
  items: [],
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
};

afterEach(cleanup);

it("prints both figures in the page's own money format", async () => {
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) {
      throw Object.assign(new Error("no case"), { response: { status: 404 } });
    }
    if (String(url).includes("/help-request/")) {
      return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    }
    return { data: { order: partlyRefunded } };
  });

  render(<OrderPage />);

  // The two figures are the block's lines now, each printed once: the settled amount under
  // "Refunded" and the order's total under the cost line. The sentence under them is the view's
  // state form, which names no figure - so the two numbers on the screen are the two lines.
  await waitFor(() => expect(screen.getByText("Refunded")).toBeTruthy());
  expect(screen.getByText("150.00 EGP")).toBeTruthy();
  expect(screen.getByText("Part of this order has been refunded.")).toBeTruthy();
  // The line under it carries no figure at all, so it cannot disagree with these two.
  expect(
    screen.getByText(
      "It can take 5 to 10 business days to appear in your bank or wallet, depending on your provider."
    ),
  ).toBeTruthy();
  // The total line uses the same helper, so the two figures on the screen agree to the
  // piastre; a difference between them would be the page contradicting itself.
  expect(screen.getByText("500.00 EGP")).toBeTruthy();
});
