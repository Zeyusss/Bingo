/** @jest-environment jsdom */
// Row 1431 on the admin order page, the page #1194 did not touch. It kept its own
// five-name list, so a cancelled delivery made the select fall back to its first
// option and read "Ordered", and a status outside the list did the same with
// "Ordered" as the only option - wrong, and with no way to act on it either. This
// pins what an operator sees now, and that the page reads the shared list.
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
import { DELIVERY_STEPS } from "@packages/utils/delivery-status";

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
  // "Order Items" is on every state of the page; the status heading is not, which
  // is half of what this file is about.
  await screen.findByText("Order Items");
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

describe("the admin order page's delivery control", () => {
  it("offers the step it is on and the one after it, from the shared list", async () => {
    await renderOrder("Packed");
    const select = document.getElementById("status-select") as HTMLSelectElement;
    expect(select.disabled).toBe(false);
    expect(select.value).toBe("Packed");
    const offered = Array.from(select.options)
      .filter((option) => !option.disabled)
      .map((option) => option.textContent);
    expect(offered).toEqual(["Packed", "Shipped"]);
    // The page's own five-name array is gone: the options are the shared list.
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual([
      ...DELIVERY_STEPS,
    ]);
  });

  it("draws the shared stepper for a delivery that is walking the steps", async () => {
    await renderOrder("Packed");
    // Row 1443: the page drew its own five circles for this case - blue where the
    // shared stepper is orange, smaller, with a thinner connector - so the admin and
    // the seller saw two different pictures of one delivery. The shared component
    // marks itself, and the page's own copy is gone.
    const stepper = screen.getByTestId("delivery-stepper");
    expect(stepper).toBeTruthy();
    // The step in progress says it is the current one, so the case does not depend on the colour
    // it is painted. The page's own blue marking is gone as a state: exactly one step is current,
    // and it is the second. "No element carries the old class" would have passed on a page that
    // still drew its own five circles in any other colour.
    const current = stepper.querySelectorAll('[aria-current="step"]');
    expect(current).toHaveLength(1);
    expect(current[0].textContent).toContain("2");
  });

  it("says a cancelled delivery cannot move, and shows no control at all", async () => {
    await renderOrder("Cancelled");
    expect(document.getElementById("status-select")).toBeNull();
    // No "Update Delivery Status" heading over an action the screen does not have.
    expect(screen.queryByText("Update Delivery Status:")).toBeNull();
    expect(screen.getByTestId("status-cancelled").textContent).toContain("Nothing on this screen can put it back");
    expect(screen.queryByText(/Ordered/)).toBeNull();
    // The same card the seller's page draws, from the shared component.
    expect(screen.getByTestId("delivery-cancelled")).toBeTruthy();
  });

  it("says the same when the order carries the word and the delivery does not", async () => {
    await renderOrder("Packed", "Cancelled");
    expect(document.getElementById("status-select")).toBeNull();
    expect(screen.getByTestId("status-cancelled")).toBeTruthy();
    // And the card, which is what an operator actually reads. This page fed the card the delivery
    // column alone while the seller's page folded the order's own word in first, so the same
    // cancelled order drew step 1 of five in orange here and the red banner there. The control
    // assertion above never looked at the card, which is how that survived (row 1431's card, on the
    // screen that work did not finish).
    const card = screen.getByTestId("delivery-cancelled");
    expect(card.textContent).toContain("This delivery was cancelled");
    expect(card.textContent).toContain("there is no step in progress");
    // The mutation that decides this case: feed the card `deliveryProgressOf(order.deliveryStatus)`
    // again and this page draws the stepper for a cancelled order, so this fails.
    expect(screen.queryByTestId("delivery-stepper")).toBeNull();
  });

  it("keeps a delivered parcel delivered when the order says cancelled", async () => {
    // #1545's close: the cash never came, the parcel did. The order ends and the delivery stays
    // where it is, so the card may not tell an operator the parcel was not delivered.
    await renderOrder("Delivered", "Cancelled");
    expect(screen.queryByTestId("delivery-cancelled")).toBeNull();
    expect(screen.queryByText("The order will not be delivered, so there is no step in progress.")).toBeNull();
    // The parcel's own fact is on the card instead.
    expect(document.body.textContent).toContain("Delivered");
  });

  it("names a status it does not know and offers the one step the route accepts", async () => {
    await renderOrder("Returned");
    const select = document.getElementById("status-select") as HTMLSelectElement;
    expect(select.disabled).toBe(false);
    expect(select.value).toBe("Returned");
    expect(Array.from(select.options)[0].textContent).toBe("Stored: Returned");
    expect(Array.from(select.options)[0].disabled).toBe(true);
    const offered = Array.from(select.options)
      .filter((option) => !option.disabled)
      .map((option) => option.textContent);
    expect(offered).toEqual(["Ordered"]);
    expect(screen.getByTestId("status-unknown").textContent).toContain("not a delivery step this page knows");
    // The shared card, with the sentence it cannot say on this page: telling an
    // admin to check the admin panel is advice the reader cannot take.
    expect(screen.getByTestId("delivery-unrecognised").textContent).toContain(
      "Nothing here can tell you how far it has got.",
    );
    expect(screen.getByTestId("delivery-unrecognised").textContent).not.toContain("admin panel");
  });

  it("sends the recovery to the admin route when the operator takes it", async () => {
    await renderOrder("Returned");
    put.mockResolvedValue({ data: { success: true } });
    get.mockResolvedValue({ data: { order: order("Ordered") } });
    const select = document.getElementById("status-select") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "Ordered" } });
    // The picker asks before it moves the order; this case is about where the
    // recovery is sent, so it answers the question.
    await act(async () => {
      fireEvent.click(screen.getByTestId("delivery-step-confirm-yes"));
    });
    await screen.findByText("Status updated successfully!");
    expect(put).toHaveBeenCalledWith("/order/api/admin-update-status/order-1", {
      deliveryStatus: "Ordered",
    });
  });
});
