/**
 * @jest-environment jsdom
 */
// The buyer's order page after a refused delivery case (row 504).
//
// The report button used to stay live after a refusal: the page toasted the
// server's sentence and left its own state alone, so the order looked the same
// as before the click and the buyer could click again for another refusal. What
// a failed request has to leave on screen is the order as it actually is, and
// only the server knows that, so the page asks it again.
import React from "react";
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

// Delivered, cash on delivery, no case open: the state that offers both buttons.
const deliveredCodOrder = () => ({
  id: ORDER_ID,
  status: "Pending",
  paymentMethod: "Cash on Delivery",
  deliveryStatus: "Delivered",
  total: 80,
  items: [],
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
});

const REPORT_BUTTON = /problem/i;

const openTheCaseForm = async () => {
  const button = await screen.findByRole("button", { name: REPORT_BUTTON });
  fireEvent.click(button);
  return button;
};

beforeEach(() => {
  jest.clearAllMocks();
  (window as any).prompt = jest.fn(() => "");
});

afterEach(cleanup);

it("refetches the order after a refusal, so the button stops being live", async () => {
  // The first read is the page as the buyer found it; the second is the order
  // after the refusal, which is what the server has known all along.
  getMock
    .mockResolvedValueOnce({ data: { order: deliveredCodOrder() } })
    .mockResolvedValueOnce({
      data: { order: { ...deliveredCodOrder(), deliveryDisputedAt: new Date().toISOString() } },
    });
  postMock.mockRejectedValue({
    response: { status: 400, data: { message: "A dispute is already open for this order." } },
  });

  render(<OrderPage />);
  await openTheCaseForm();

  await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
  // The server's sentence is still what the buyer reads.
  expect(toast.error).toHaveBeenCalledWith("A dispute is already open for this order.");
  // And the page now shows the order it is in: no live button, the notice instead.
  await waitFor(() => expect(screen.queryByRole("button", { name: REPORT_BUTTON })).toBeNull());
  expect(screen.getByText(/You reported a problem with this delivery/)).toBeTruthy();
});

it("refetches after a gateway timeout without a second copy of its sentence", async () => {
  // The interceptor already toasted the timeout, and the write may still be
  // completing; the page must not toast again, and must still ask the order what
  // happened rather than assume either answer.
  const timeout = Object.assign(new Error("timeout"), {
    response: { status: 504, data: { code: "upstream_timeout", message: "The server took too long." } },
    __timeoutToastShown: true,
  });
  getMock
    .mockResolvedValueOnce({ data: { order: deliveredCodOrder() } })
    .mockResolvedValueOnce({ data: { order: deliveredCodOrder() } });
  postMock.mockRejectedValue(timeout);

  render(<OrderPage />);
  await openTheCaseForm();

  await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
  expect(toast.error).not.toHaveBeenCalled();
});

it("does not refetch when the report landed, and shows the notice from the answer", async () => {
  getMock.mockResolvedValueOnce({ data: { order: deliveredCodOrder() } });
  postMock.mockResolvedValue({ data: { success: true } });

  render(<OrderPage />);
  await openTheCaseForm();

  await waitFor(() => expect(screen.getByText(/You reported a problem with this delivery/)).toBeTruthy());
  expect(toast.success).toHaveBeenCalledWith(
    "We reported the problem to the seller. They will be in touch, and the order will not be marked as received automatically."
  );
  expect(getMock).toHaveBeenCalledTimes(1);
});
