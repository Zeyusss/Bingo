/**
 * @jest-environment jsdom
 */
// The admin order page can undo a delivery step, with a reason, and shows the route's refusal.
//
// The forward select offers one step ahead and disables everything behind it, which is right -
// and it left a mis-click with no correction: the parcel never arrived, the order says it did,
// and the seller's release clock counts from a delivery that did not happen. The control here is
// the correction, and two things about it are the point of these cases:
//
//   the reason is the operator's, so the button stays disabled until one is typed - a default
//   would be a reason nobody gave, recorded on the order;
//
//   and a refusal reaches the screen as the route's own sentence. The route refuses a
//   money-attached order with a sentence naming which (a refund, or released money), and a
//   generic "could not reverse" would hide the one thing the operator has to act on.
import { render, screen, waitFor, cleanup, fireEvent } from "@testing-library/react";

if (!window.matchMedia) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

jest.mock("../../apps/admin-ui/src/app/global.css", () => ({}), { virtual: true });
jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);

const getMock = jest.fn();
const postMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => getMock(...args),
    put: jest.fn(),
    post: (...args: any[]) => postMock(...args),
  },
  setToastFunction: jest.fn(),
}));

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "64b7f0f0f0f0f0f0f0f0f0f0" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn(), prefetch: jest.fn() }),
  usePathname: () => "/order/64b7f0f0f0f0f0f0f0f0f0f0",
  useSearchParams: () => new URLSearchParams(),
}));

import { AdminProviders } from "../../apps/admin-ui/src/app/layout";
import OrderPage from "../../apps/admin-ui/src/app/order/[id]/page";

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

const orderRow = (extra: any = {}) => ({
  id: ORDER_ID,
  orderNumber: "ORD-000001",
  status: "Paid",
  deliveryStatus: "Delivered",
  deliveredAt: new Date().toISOString(),
  total: 500,
  paymentMethod: "Credit Card",
  refundStatus: null,
  refundedMinor: 0,
  refundSettledMinor: 0,
  user: { name: "Buyer", email: "buyer@example.com" },
  shop: { name: "Shop" },
  items: [],
  ...extra,
});

const mount = async (row: any) => {
  getMock.mockImplementation((url: string) => {
    if (String(url).includes("/order/api/cases/")) return Promise.reject({ response: { status: 404 } });
    return Promise.resolve({ data: { order: row } });
  });
  render(
    <AdminProviders>
      <OrderPage />
    </AdminProviders>
  );
  await waitFor(() => expect(screen.getByText("Order status:")).toBeTruthy());
};

afterEach(() => {
  cleanup();
  getMock.mockReset();
  postMock.mockReset();
});

it("keeps the control shut until a reason is written, then sends it with the step", async () => {
  postMock.mockResolvedValue({ data: { success: true } });
  await mount(orderRow());

  const reason = screen.getByPlaceholderText("Why is this step being undone?");
  const button = screen.getByRole("button", { name: "Reverse one step" });
  // No reason, no reversal: the button is disabled rather than sending an empty one the route
  // would refuse.
  expect((button as HTMLButtonElement).disabled).toBe(true);

  fireEvent.change(reason, { target: { value: "the parcel went back to the shop" } });
  expect((button as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(button);

  await waitFor(() => expect(postMock).toHaveBeenCalled());
  expect(postMock.mock.calls[0][0]).toBe(`/order/api/admin-reverse-status/${ORDER_ID}`);
  expect(postMock.mock.calls[0][1]).toEqual({ reason: "the parcel went back to the shop" });
});

it("shows the route's own refusal when money is attached to the delivery", async () => {
  const sentence =
    "The seller's money for this delivery has already been released to them, so the delivery cannot be walked back. Settle the money first.";
  postMock.mockRejectedValue({ response: { status: 400, data: { message: sentence } } });
  await mount(orderRow());

  fireEvent.change(screen.getByPlaceholderText("Why is this step being undone?"), {
    target: { value: "wrong step" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Reverse one step" }));

  // The sentence the route wrote, not a generic failure: it names the money, which is the job the
  // operator has to do before the step can move.
  await waitFor(() => expect(screen.getByText(sentence)).toBeTruthy());
});

it("offers no reversal at the first step, and none on a cancelled order", async () => {
  await mount(orderRow({ deliveryStatus: "Ordered" }));
  expect(screen.queryByTestId("reverse-step")).toBeNull();

  cleanup();
  getMock.mockReset();
  await mount(orderRow({ deliveryStatus: "Delivered", status: "Cancelled" }));
  expect(screen.queryByTestId("reverse-step")).toBeNull();
});
