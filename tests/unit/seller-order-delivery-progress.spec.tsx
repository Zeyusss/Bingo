/** @jest-environment jsdom */
// Row 892. The seller's order page drew five grey steps with nothing marked for
// a cancelled delivery, because the stepper took an index from a list that does
// not contain "Cancelled". This renders the page and asserts what a seller
// actually sees on each answer.
import { render, screen, cleanup, within } from "@testing-library/react";

const push = jest.fn();
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "order-1" }),
  useRouter: () => ({ push }),
}));

const get = jest.fn();
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => get(...args), put: jest.fn(), post: jest.fn(), delete: jest.fn() },
}));

import OrderPage from "../../apps/seller-ui/src/app/(routes)/order/[id]/page";

const order = (deliveryStatus: string | null, status = "Paid") => ({
  id: "order-1",
  deliveryStatus,
  status,
  total: 500,
  createdAt: "2026-12-09T10:00:00.000Z",
  items: [],
  shippingAddress: { name: "Buyer", street: "1 Road", city: "Cairo", zip: "1", country: "EG" },
  paidAt: "2026-12-09T10:00:00.000Z",
});

const renderOrder = async (deliveryStatus: string | null, status = "Paid") => {
  get.mockResolvedValue({ data: { order: order(deliveryStatus, status) } });
  render(<OrderPage />);
  await screen.findByText("Order Items");
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

describe("the seller's delivery stepper", () => {
  it("says the delivery was cancelled, and draws no stepper at all", async () => {
    await renderOrder("Cancelled");
    expect(screen.getByTestId("delivery-cancelled")).toBeTruthy();
    expect(screen.getByText("This delivery was cancelled")).toBeTruthy();
    expect(screen.queryByTestId("delivery-stepper")).toBeNull();
  });

  it("reads as a list of five steps, with the current one saying where it is in the sequence", async () => {
    // A step marked current on a generic div is a state with no set behind it: a reader hears
    // "current step" and not "step 2 of 5". The strip is a list, so the position comes with it.
    await renderOrder("Packed");
    const list = screen.getByRole("list", { name: "Delivery progress" });
    const steps = within(list).getAllByRole("listitem");
    expect(steps.map((step) => step.textContent)).toEqual([
      // The step that is done shows a tick instead of its number, so the first one reads without one.
      "Ordered",
      "2Packed",
      "3Shipped",
      "4Out for Delivery",
      "5Delivered",
    ]);
    // One current step, and it is the second of the five - which is what a reader can now say.
    const current = steps.filter((step) => step.getAttribute("aria-current") === "step");
    expect(current).toHaveLength(1);
    expect(steps.indexOf(current[0])).toBe(1);
    // The four connectors between the five steps are decoration, and this is the line that says so:
    // without aria-hidden they are unlabelled generic divs inside the list, and a reader meets nine
    // children of a list that has five steps in it. div, not any aria-hidden element, because the
    // done step's tick is an icon the icon library already hides - counting every aria-hidden
    // descendant gives five.
    expect(list.querySelectorAll('div[aria-hidden="true"]')).toHaveLength(4);
  });

  it("still walks the five steps for an order in progress", async () => {
    await renderOrder("Packed");
    const stepper = screen.getByTestId("delivery-stepper");
    expect(stepper).toBeTruthy();
    expect(screen.queryByTestId("delivery-cancelled")).toBeNull();
    // The step the order is on, marked active, and the four others still there.
    // The step the order is on says it is current. The label's colour was the only thing that
    // carried this before, so a repaint or a theme change moved the answer.
    const active = Array.from(stepper.querySelectorAll('[aria-current="step"]'));
    expect(active).toHaveLength(1);
    // The step container carries the number and the label; the label is what names the step.
    expect(active[0].querySelector("span")?.textContent).toBe("Packed");
  });

  it("says a status it does not know is unknown rather than drawing nothing", async () => {
    await renderOrder("Processing");
    expect(screen.getByTestId("delivery-unrecognised")).toBeTruthy();
    // The seller's version keeps the line that sends them to the admin panel.
    expect(screen.getByTestId("delivery-unrecognised").textContent).toContain("admin panel");
    expect(screen.queryByTestId("delivery-stepper")).toBeNull();
  });
});

describe("the seller's status control", () => {
  // Row 1431. A cancelled delivery used to keep a disabled select named
  // "Cancelled": true, but it read as "you may not" when nobody can, because the
  // route refuses every change to a cancelled order. The seller now gets the fact
  // and no field.
  it("says a cancelled delivery cannot move, and shows no control at all", async () => {
    await renderOrder("Cancelled");
    expect(screen.queryByLabelText("Update Delivery Status:")).toBeNull();
    expect(screen.getByTestId("status-cancelled").textContent).toContain("Nothing on this screen can put it back");
    expect(screen.queryByText(/Ordered/)).toBeNull();
  });

  // Row 1439. The route refuses an order whose status is Cancelled even when its
  // delivery status still names a step ("This order was cancelled."), and the
  // admin page already reads both. The seller page read only the delivery status,
  // so a cancelled order whose delivery status said Packed kept a live select
  // that the route refused on every use.
  it("shows no control for an order whose status is Cancelled while its delivery status names a step", async () => {
    for (const step of ["Ordered", "Packed", "Shipped"]) {
      await renderOrder(step, "Cancelled");
      expect(screen.queryByLabelText("Update Delivery Status:")).toBeNull();
      expect(screen.queryByRole("combobox")).toBeNull();
      expect(screen.getByTestId("status-cancelled")).toBeTruthy();
      expect(screen.getByTestId("delivery-cancelled")).toBeTruthy();
      expect(screen.queryByTestId("delivery-stepper")).toBeNull();
      expect(screen.queryByText("Estimated delivery (optional)")).toBeNull();
      cleanup();
    }
  });

  it("still offers the control for a paid order on the same step", async () => {
    await renderOrder("Packed", "Paid");
    expect((screen.getByLabelText("Update Delivery Status:") as HTMLSelectElement).disabled).toBe(false);
  });

  // The other half of the same row. Naming the stored value was #1194's fix; the
  // route also accepts one step from there ("recovered, not stranded"), so the
  // seller can now take it instead of holding a disabled field.
  it("names a status it does not know and offers the one step the route accepts", async () => {
    await renderOrder("Returned");
    const select = screen.getByLabelText("Update Delivery Status:") as HTMLSelectElement;
    expect(select.disabled).toBe(false);
    expect(select.value).toBe("Returned");
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual([
      "Stored: Returned",
      "Ordered",
      "Packed",
      "Shipped",
      "Out for Delivery",
      "Delivered",
    ]);
    const offered = Array.from(select.options)
      .filter((option) => !option.disabled)
      .map((option) => option.textContent);
    expect(offered).toEqual(["Ordered"]);
    expect(screen.getByTestId("status-unknown").textContent).toContain("not a delivery step this page knows");
  });

  it("leaves an ordinary step enabled, still one step at a time", async () => {
    await renderOrder("Packed");
    const select = screen.getByLabelText("Update Delivery Status:") as HTMLSelectElement;
    expect(select.disabled).toBe(false);
    const offered = Array.from(select.options)
      .filter((option) => !option.disabled)
      .map((option) => option.textContent);
    expect(offered).toEqual(["Packed", "Shipped"]);
  });
});

describe("the estimated-delivery field", () => {
  it("is offered when the next step is Shipped", async () => {
    await renderOrder("Packed");
    expect(screen.getByText("Estimated delivery (optional)")).toBeTruthy();
  });

  it("is not offered for a cancelled delivery", async () => {
    await renderOrder("Cancelled");
    expect(screen.queryByText("Estimated delivery (optional)")).toBeNull();
  });

  it("is not offered for a status the page does not know", async () => {
    await renderOrder("Returned");
    expect(screen.queryByText("Estimated delivery (optional)")).toBeNull();
  });
});
