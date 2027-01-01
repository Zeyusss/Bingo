/**
 * @jest-environment jsdom
 */
// The buyer's order page after a failed "Received the order" (row 504, confirm
// path).
//
// Same rule as the report button: the confirmation used to fail silently on
// screen, leaving the button live over work that may already have been done, so
// a second click was invited on the strength of an answer that never arrived.
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";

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
const postMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: (...args: any[]) => postMock(...args) },
}));

import { toast } from "react-hot-toast";
import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

const deliveredCodOrder = () => ({
  id: ORDER_ID,
  status: "Pending",
  paymentMethod: "Cash on Delivery",
  deliveryStatus: "Delivered",
  total: 80,
  items: [],
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
});

const CONFIRM_BUTTON = /received the order/i;

const confirm = async () => {
  fireEvent.click(await screen.findByRole("button", { name: CONFIRM_BUTTON }));
};

const HELP_PATH = "/help-request/";
// The cash order page also reads its case row, which is not an order read: counting
// it as one made a refetch assertion pass before the refetch happened.
const CASE_PATH = "/cases/";

// The page reads the ask on mount as well as the order, so the mock answers by
// path and only the order reads are counted as refetches.
const orderReads: any[] = [];
const queueOrderReads = (...orders: any[]) => {
  orderReads.length = 0;
  orderReads.push(...orders);
};
const orderReadCount = () =>
  getMock.mock.calls.filter(([url]) => !String(url).includes(HELP_PATH) && !String(url).includes(CASE_PATH)).length;

beforeEach(() => {
  jest.clearAllMocks();
  orderReads.length = 0;
  getMock.mockImplementation((url: string) => {
    if (String(url).includes(CASE_PATH)) return Promise.resolve({ data: { case: null } });
    if (String(url).includes(HELP_PATH)) {
      return Promise.resolve({
        data: { helpRequest: null, openCase: null, canOpenCase: false, reason: null, unlockAt: null },
      });
    }
    return Promise.resolve(orderReads.shift() ?? { data: { order: deliveredCodOrder() } });
  });
});

afterEach(cleanup);

it("refetches after a failed confirmation, so the button stops being live", async () => {
  // The second read is the order after the failure: the confirmation had landed
  // and only the answer was lost, so the order is Paid and neither button applies.
  queueOrderReads(
    { data: { order: deliveredCodOrder() } },
    { data: { order: { ...deliveredCodOrder(), status: "Paid" } } }
  );
  postMock.mockRejectedValue({
    response: { status: 400, data: { message: "This order cannot be confirmed." } },
  });

  render(<OrderPage />);
  await confirm();

  await waitFor(() => expect(orderReadCount()).toBe(2));
  expect(toast.error).toHaveBeenCalledWith("This order cannot be confirmed.");
  await waitFor(() => expect(screen.queryByRole("button", { name: CONFIRM_BUTTON })).toBeNull());
});

it("says what confirming does, and never that it releases the payment", async () => {
  // Row 4502. The sentence beside the button said "Confirming releases the payment to the seller".
  // It does not: a confirmed cash order earns nothing until the courier's cash is recorded as
  // remitted (recordCashRemittance, wallet.ts), and on the card path the earning is written at the
  // delivery transition. The buyer was told their click moves money, which is the same claim the
  // seller's payments page made about the buyer's confirmation.
  queueOrderReads({ data: { order: deliveredCodOrder() } });
  render(<OrderPage />);

  await waitFor(() => expect(screen.getByRole("button", { name: CONFIRM_BUTTON })).toBeTruthy());
  const text = document.body.textContent || "";
  expect(text).toContain("Confirming tells us the order arrived");
  expect(text).not.toContain("releases the payment");
});

it("refetches after a gateway timeout without a second copy of its sentence", async () => {
  const timeout = Object.assign(new Error("timeout"), {
    response: { status: 504, data: { code: "upstream_timeout", message: "The server took too long." } },
    __timeoutToastShown: true,
  });
  queueOrderReads(
    { data: { order: deliveredCodOrder() } },
    { data: { order: deliveredCodOrder() } }
  );
  postMock.mockRejectedValue(timeout);

  render(<OrderPage />);
  await confirm();

  await waitFor(() => expect(orderReadCount()).toBe(2));
  expect(toast.error).not.toHaveBeenCalled();
});

it("does not refetch when the confirmation lands, and marks the order paid", async () => {
  queueOrderReads({ data: { order: deliveredCodOrder() } });
  postMock.mockResolvedValue({ data: { success: true } });

  render(<OrderPage />);
  await confirm();

  await waitFor(() =>
    expect(toast.success).toHaveBeenCalledWith("Thank you! The order is marked as received."),
  );
  await waitFor(() => expect(screen.queryByRole("button", { name: CONFIRM_BUTTON })).toBeNull());
  expect(orderReadCount()).toBe(1);
});
