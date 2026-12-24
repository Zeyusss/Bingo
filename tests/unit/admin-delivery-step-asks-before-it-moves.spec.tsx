/** @jest-environment jsdom */
// Row on the admin order page: the delivery picker sent the move from its own
// onChange. Its only offered option is the next step, so one notch of the wheel
// moved a real order - and on Delivered the route writes `deliveredAt` and syncs
// the seller's ledger, which starts the release clock. It does not end the buyer's
// window: `caseWindowClosesAt` closes that at the later of the estimate plus thirty
// days and the delivery plus the return window, so a late delivery pushes it out.
// The "reverse one step" control undoes a
// move that already landed (and is refused once the money is released or a refund
// is on the order), so it corrects the accident but does not prevent it.
//
// These cases pin the question that now comes first: a change alone sends nothing,
// the panel names what the chosen step does, and only an answer sends the move.
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";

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

const order = (deliveryStatus: string, status = "Paid") => ({
  id: "order-1",
  deliveryStatus,
  status,
  total: 500,
  discountAmount: 0,
  createdAt: "2026-12-09T10:00:00.000Z",
  shippingAddress: { street: "1 Road", city: "Cairo", zip: "1", country: "EG" },
  items: [],
});

const renderOrder = async (deliveryStatus: string, status = "Paid") => {
  get.mockResolvedValue({ data: { order: order(deliveryStatus, status) } });
  render(<AdminOrderPage />);
  await screen.findByText("Order Items");
};

const select = () => document.getElementById("status-select") as HTMLSelectElement;

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

describe("the delivery step asks before it moves the order", () => {
  it("sends nothing when the picker changes, and names what Delivered does", async () => {
    await renderOrder("Out for Delivery");
    fireEvent.change(select(), { target: { value: "Delivered" } });

    // The defect: a change used to be the move. Nothing has been sent - and the picker
    // did move, so the zero below is a held step rather than a handler that never ran.
    expect(put).not.toHaveBeenCalled();
    expect(select().value).toBe("Delivered");

    const panel = screen.getByTestId("delivery-step-confirm");
    // What the step does, in the route's own terms - the clock, the window, and
    // the two conditions under which the undo is refused.
    expect(panel.textContent).toContain("starts the seller's release clock");
    // The case window is the LATER of the estimate plus thirty days and the delivery plus the
    // return window (caseWindowClosesAt, case-rules.ts:387), so delivering never shuts it: a
    // late delivery pushes the deadline out. The sentence must not claim the shorter reading.
    expect(panel.textContent).toContain("moves the buyer's case deadline");
    expect(panel.textContent).toContain("pushes that deadline out");
    expect(panel.textContent).not.toContain("ends the buyer's window");
    expect(panel.textContent).toContain("once the seller's money has been released");
    // And the step it would move to, so the question is about a step and not a click.
    expect(panel.textContent).toContain("Move this order to Delivered?");
  });

  it("sends the move the page has always sent once it is answered", async () => {
    await renderOrder("Out for Delivery");
    put.mockResolvedValue({ data: { success: true } });
    get.mockResolvedValue({ data: { order: order("Delivered") } });

    fireEvent.change(select(), { target: { value: "Delivered" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("delivery-step-confirm-yes"));
    });

    expect(put).toHaveBeenCalledWith("/order/api/admin-update-status/order-1", {
      deliveryStatus: "Delivered",
    });
    await screen.findByText("Status updated successfully!");
    expect(screen.queryByTestId("delivery-step-confirm")).toBeNull();
  });

  it("sends nothing and puts the picker back when the question is left", async () => {
    await renderOrder("Packed");
    fireEvent.change(select(), { target: { value: "Shipped" } });
    expect(screen.getByTestId("delivery-step-confirm")).not.toBeNull();

    fireEvent.click(screen.getByTestId("delivery-step-confirm-no"));

    expect(put).not.toHaveBeenCalled();
    expect(screen.queryByTestId("delivery-step-confirm")).toBeNull();
    // The control reads the order again, not the step that was declined.
    expect(select().value).toBe("Packed");
  });

  it("names the date a shipment promises rather than the money, for Shipped", async () => {
    await renderOrder("Packed");
    fireEvent.change(select(), { target: { value: "Shipped" } });

    const panel = screen.getByTestId("delivery-step-confirm");
    expect(panel.textContent).toContain("date the buyer is told to expect the parcel");
    // A shipment does not release money, so it must not borrow the delivery's sentence.
    expect(panel.textContent).not.toContain("release clock");
    expect(put).not.toHaveBeenCalled();
  });

  it("says only what the log records for a step with no consequence outside the order", async () => {
    await renderOrder("Ordered");
    fireEvent.change(select(), { target: { value: "Packed" } });

    const panel = screen.getByTestId("delivery-step-confirm");
    expect(panel.textContent).toContain("moves one step on");
    expect(panel.textContent).toContain("records who moved it and when");
    expect(panel.textContent).not.toContain("release clock");
    expect(put).not.toHaveBeenCalled();
  });
});
