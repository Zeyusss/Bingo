/** @jest-environment jsdom */
// The admin order page's delivery select commits on change, and the step it can commit is
// Delivered - which writes the delivery time and starts the seller's release clock in the same
// request. So a wheel scrolling over a focused select was enough to start paying a seller for
// goods that had not arrived, and the route refuses every step backwards, so the accident was
// permanent.
//
// These cases pin the confirm: the select asks, the confirm sends, and cancelling puts the select
// back to the step the order is on.
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "order-1" }),
  useRouter: () => ({ push: jest.fn() }),
}));

const get = jest.fn();
const put = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => get(...args),
    put: (...args: any[]) => put(...args),
    post: jest.fn(),
    delete: jest.fn(),
  },
}));

import AdminOrderPage from "../../apps/admin-ui/src/app/order/[id]/page";

const order = (deliveryStatus: string) => ({
  id: "order-1",
  deliveryStatus,
  status: "Paid",
  total: 500,
  discountAmount: 0,
  createdAt: "2026-12-09T10:00:00.000Z",
  shippingAddress: { street: "1 Road", city: "Cairo", zip: "1", country: "EG" },
  items: [],
});

const renderOrder = async (deliveryStatus: string) => {
  get.mockResolvedValue({ data: { order: order(deliveryStatus) } });
  render(<AdminOrderPage />);
  await screen.findByText("Order Items");
};

const select = () => document.getElementById("status-select") as HTMLSelectElement;

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

describe("the admin delivery step asks before it moves", () => {
  it("does not send the change when the select is changed, and says what the step does", async () => {
    await renderOrder("Out for Delivery");

    fireEvent.change(select(), { target: { value: "Delivered" } });

    // Nothing was sent: the select is a question now, not the commit.
    expect(put).not.toHaveBeenCalled();
    const confirm = await screen.findByTestId("status-confirm");
    // The consequence, not "are you sure": the sentence names the payout clock and the window.
    expect(confirm.textContent).toContain("starts the seller's release clock");
    expect(confirm.textContent).toContain("ends the buyer's window");
  });

  it("sends the change once the operator confirms it", async () => {
    await renderOrder("Out for Delivery");
    put.mockResolvedValue({ data: { success: true } });

    fireEvent.change(select(), { target: { value: "Delivered" } });
    fireEvent.click(await screen.findByTestId("status-confirm-yes"));

    await waitFor(() =>
      expect(put).toHaveBeenCalledWith("/order/api/admin-update-status/order-1", {
        deliveryStatus: "Delivered",
      }),
    );
    // And the question goes away with the answer, once the request has settled.
    await waitFor(() => expect(screen.queryByTestId("status-confirm")).toBeNull());
  });

  it("puts the select back to the step the order is on when the operator cancels", async () => {
    await renderOrder("Out for Delivery");

    fireEvent.change(select(), { target: { value: "Delivered" } });
    fireEvent.click(await screen.findByTestId("status-confirm-no"));

    expect(put).not.toHaveBeenCalled();
    expect(select().value).toBe("Out for Delivery");
    expect(screen.queryByTestId("status-confirm")).toBeNull();
  });
});
