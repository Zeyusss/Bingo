/** @jest-environment jsdom */
// Row 892. The seller's order page drew five grey steps with nothing marked for
// a cancelled delivery, because the stepper took an index from a list that does
// not contain "Cancelled". This renders the page and asserts what a seller
// actually sees on each answer.
import { render, screen, cleanup } from "@testing-library/react";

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

const order = (deliveryStatus: string | null) => ({
  id: "order-1",
  deliveryStatus,
  status: "Paid",
  total: 500,
  createdAt: "2026-12-09T10:00:00.000Z",
  items: [],
  shippingAddress: { name: "Buyer", street: "1 Road", city: "Cairo", zip: "1", country: "EG" },
  paidAt: "2026-12-09T10:00:00.000Z",
});

const renderOrder = async (deliveryStatus: string | null) => {
  get.mockResolvedValue({ data: { order: order(deliveryStatus) } });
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

  it("still walks the five steps for an order in progress", async () => {
    await renderOrder("Packed");
    const stepper = screen.getByTestId("delivery-stepper");
    expect(stepper).toBeTruthy();
    expect(screen.queryByTestId("delivery-cancelled")).toBeNull();
    // The step the order is on, marked active, and the four others still there.
    const active = Array.from(stepper.querySelectorAll("span")).filter(
      (el) => el.className.includes("text-orange-600"),
    );
    expect(active.map((el) => el.textContent)).toEqual(["Packed"]);
  });

  it("says a status it does not know is unknown rather than drawing nothing", async () => {
    await renderOrder("Processing");
    expect(screen.getByTestId("delivery-unrecognised")).toBeTruthy();
    expect(screen.queryByTestId("delivery-stepper")).toBeNull();
  });
});

describe("the seller's status control", () => {
  it("names a cancelled delivery and disables the control instead of falling back to Ordered", async () => {
    await renderOrder("Cancelled");
    const select = screen.getByLabelText("Update Delivery Status:") as HTMLSelectElement;
    expect(select.disabled).toBe(true);
    expect(select.value).toBe("Cancelled");
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual(["Cancelled"]);
    expect(select.textContent).not.toContain("Ordered");
  });

  it("names a status it does not know as Unrecognised, and disables the control", async () => {
    await renderOrder("Returned");
    const select = screen.getByLabelText("Update Delivery Status:") as HTMLSelectElement;
    expect(select.disabled).toBe(true);
    expect(select.value).toBe("Unrecognised");
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual(["Unrecognised"]);
    expect(select.textContent).not.toContain("Ordered");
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
