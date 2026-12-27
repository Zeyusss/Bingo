/** @jest-environment jsdom */
// #1545 landed a close that ends an order without unsaying that the parcel arrived: the seller
// shuts a delivered cash order whose cash never came, and the route writes status Cancelled while
// leaving deliveryStatus at Delivered on purpose ("No deliveryStatus: the parcel arrived, and
// `order_closed` is the event that ends an order without unsaying that").
//
// The seller's page answered the delivery question from the order's status, so that order drew
// "This delivery was cancelled / The order will not be delivered, so there is no step in
// progress." over a parcel the same page could see had arrived. This renders the two shapes the
// condition has to tell apart: the closed order whose parcel arrived, and a cancelled order whose
// parcel did not.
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

// The payload the close leaves behind: the order is over, the parcel is at Delivered, the seller
// ended it because the cash was never collected, and no money was ever taken.
const closedDelivered = (extra: any = {}) => ({
  id: "order-1",
  status: "Cancelled",
  deliveryStatus: "Delivered",
  total: 450,
  paymentMethod: "cod",
  cancelledBy: "seller",
  cancelledCause: "cod_uncollected",
  cancelledRefunded: null,
  createdAt: "2026-12-08T10:00:00.000Z",
  items: [],
  shippingAddress: { name: "Buyer", street: "1 Road", city: "Cairo", zip: "1", country: "EG" },
  ...extra,
});

const renderOrder = async (body: any) => {
  get.mockResolvedValue({ data: { order: body } });
  render(<OrderPage />);
  await screen.findByText("Order Items");
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("shows a delivered parcel as delivered instead of saying it will not be delivered", async () => {
  await renderOrder(closedDelivered());

  // The false sentence, and the banner that carried it.
  expect(screen.queryByTestId("delivery-cancelled")).toBeNull();
  expect(screen.queryByText("This delivery was cancelled")).toBeNull();
  expect(
    screen.queryByText("The order will not be delivered, so there is no step in progress."),
  ).toBeNull();

  // The five steps are drawn, and the last one - the one that happened - is the one marked.
  const stepper = screen.getByTestId("delivery-stepper");
  const labels = Array.from(stepper.querySelectorAll("span"));
  expect(labels.map((el) => el.textContent)).toEqual([
    "Ordered",
    "Packed",
    "Shipped",
    "Out for Delivery",
    "Delivered",
  ]);
  const delivered = labels.find((el) => el.textContent === "Delivered")!;
  expect(String(delivered.className).split(/\s+/)).toContain("text-green-600");
  // Nothing is left "in progress" ahead of a parcel that already arrived: the delivered step is the
  // current one, and it is the only step that is. Asked as state rather than as "no label is
  // orange", which a repaint would satisfy while the stepper still pointed at the wrong step.
  const current = Array.from(stepper.querySelectorAll('[aria-current="step"]'));
  expect(current).toHaveLength(1);
  expect(current[0].textContent).toContain("Delivered");
});

it("still takes the control away, because the route refuses every change to a closed order", async () => {
  // The delivery column alone would offer the select here: it says Delivered, which is a step.
  // The status is what makes the order unmovable (row 1439), and it still has to.
  await renderOrder(closedDelivered());
  expect(screen.queryByLabelText("Update Delivery Status:")).toBeNull();
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.getByTestId("status-cancelled").textContent).toContain(
    "Nothing on this screen can put it back",
  );
});

it("still says the delivery was cancelled when the parcel never arrived", async () => {
  // The fix must not silence a banner that is true: a cancelled order whose parcel is still at
  // Packed will not be delivered, and the page says so.
  await renderOrder(closedDelivered({ deliveryStatus: "Packed", cancelledBy: "buyer", cancelledCause: null }));
  expect(screen.getByTestId("delivery-cancelled")).toBeTruthy();
  expect(screen.getByText("This delivery was cancelled")).toBeTruthy();
  expect(screen.queryByTestId("delivery-stepper")).toBeNull();
  expect(screen.queryByLabelText("Update Delivery Status:")).toBeNull();
});
