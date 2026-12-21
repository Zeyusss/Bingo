/**
 * @jest-environment jsdom
 */
// Row 3422: the admin cancel route had no screen calling it.
//
// `/admin-cancel-order/:orderId` is gated, refuses a shipped parcel, refuses an order whose money
// a case holds, and requires a reason it keeps on the order - and until this control existed the
// only mention of it in `apps/admin-ui/src` was a comment. A fraud, a duplicate or a wrong item had
// no door a person using the admin could open.
//
// The control is present but disabled when the route would refuse, and it says why. A grey button
// with no sentence reads as a missing feature, and an operator who cannot see the reason opens a
// case instead - which is the wrong door and a slower one.
import React from "react";
import { render, screen, waitFor, cleanup, fireEvent } from "@testing-library/react";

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
    post: (...args: any[]) => postMock(...args),
    put: jest.fn(),
  },
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
}));
// The step-up gate is the route's, not this control's: the page's own wrapper is exercised by the
// step-up spec, and a modal here would only assert that a modal opens.
jest.mock("../../apps/admin-ui/src/utils/adminStepUp", () => ({
  useAdminStepUp: () => ({ ensure: jest.fn(async () => true), modal: null }),
  withStepUp: (_ensure: any, run: any) => run(),
}));

import OrderPage from "../../apps/admin-ui/src/app/order/[id]/page";
import { OPERATOR_CANCEL_SETTLED } from "@packages/utils/operator-cancel-copy";

afterEach(() => {
  cleanup();
  getMock.mockReset();
  postMock.mockReset();
});

const read = (file: string) => require("fs").readFileSync(require("path").join(__dirname, "../..", file), "utf8");

const orderWith = (extra: any = {}) => ({
  id: "o1",
  status: "Paid",
  deliveryStatus: "Packed",
  total: 300,
  discountAmount: 0,
  refundedMinor: 0,
  refundSettledMinor: 0,
  createdAt: "2026-12-01T10:00:00Z",
  items: [],
  ...extra,
});

const wire = (orderBody: any) => {
  getMock.mockImplementation((url: string) => {
    if (String(url).includes("/order/api/cases/")) return Promise.reject({ response: { status: 404 } });
    return Promise.resolve({ data: { order: orderBody } });
  });
};

const renderPage = async (orderBody: any) => {
  wire(orderBody);
  render(React.createElement(OrderPage));
  await waitFor(() => expect(screen.getByText("Order status:")).toBeTruthy());
};

const cancelCard = () => screen.getByTestId("cancel-order");

it("offers the cancel on a packed order, because a packed parcel is still in the seller's hands", async () => {
  await renderPage(orderWith({ deliveryStatus: "Packed" }));

  expect(cancelCard().textContent).toContain("Cancel this order");
  expect(screen.getByLabelText("Why:")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Cancel the order" })).toBeTruthy();
  expect(screen.queryByTestId("cancel-blocked")).toBeNull();
});

it("says why it cannot be used on a shipped order, with the control visibly off", async () => {
  await renderPage(orderWith({ deliveryStatus: "Shipped" }));

  const blocked = screen.getByTestId("cancel-blocked").textContent ?? "";
  expect(blocked).toMatch(/already shipped/i);
  expect(blocked).toMatch(/return/i);
  // The control is still on the card, visibly off: a blocked state that removed it reads as a page
  // that failed to load the control, and the operator has no way to tell the difference.
  const button = screen.getByRole("button", { name: "Cancel the order" }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
});

it("prints the case's own sentence when a case holds the order's money", async () => {
  // The sentence is the route's, carried on the payload: this screen must not decide the money
  // rule again from a column, or the disabled state and the refusal drift apart.
  const held = "A case is open on this order, so its money is held. It can only be refunded by that case's decision.";
  await renderPage(orderWith({ deliveryStatus: "Packed", cancelHeldByCase: held }));

  expect(screen.getByTestId("cancel-blocked").textContent).toBe(held);
  const button = screen.getByRole("button", { name: "Cancel the order" }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
});

it("posts the reason and says what the cancel did, in the page rather than only in a toast", async () => {
  // A Paid order's refund is sent to the provider during the cancel, so the route answers
  // `refunded: true`. The notice has to say that, not the queue: the sentence this replaced said
  // every cancel leaves the refund "in the refunds queue for a person to settle", which is the
  // manual arms only - false in the ordinary case, and silent about the one case where a person
  // really does have to act.
  postMock.mockResolvedValue({ data: { success: true, refund: { refunded: true, pending: false } } });
  await renderPage(orderWith({ deliveryStatus: "Packed" }));

  fireEvent.change(screen.getByLabelText("Why:"), { target: { value: "duplicate order, buyer charged twice" } });
  fireEvent.click(screen.getByRole("button", { name: "Cancel the order" }));

  await waitFor(() => expect(postMock).toHaveBeenCalled());
  const [url, body] = postMock.mock.calls[0];
  expect(url).toBe("/order/api/admin-cancel-order/o1");
  expect(body).toEqual({ reason: "duplicate order, buyer charged twice" });

  await waitFor(() => expect(screen.getByTestId("cancel-notice")).toBeTruthy());
  const notice = screen.getByTestId("cancel-notice").textContent ?? "";
  // What goes where, not just that something does: the stock and the coupon come back through the
  // cancel's own machinery, and the money half is read off the route's answer rather than composed
  // here. `sent` is the ordinary case, and the queue is not in it.
  expect(notice).toBe(OPERATOR_CANCEL_SETTLED({ reference: "#O1", refund: "sent" }));
  expect(notice).toMatch(/cancelled/i);
  expect(notice).toMatch(/stock/i);
  expect(notice).toMatch(/sent back through the payment provider/i);
  expect(notice).not.toMatch(/refunds queue/i);
});

it("says a person has to settle it only when the route says the refund went to a person", async () => {
  // The manual arm: no provider payment on record, a total that does not price a refund, or a
  // provider that refused the send. This is the one outcome where the queue is the truth, and the
  // notice names it instead of describing every cancel that way.
  // The shape the route actually sends on that arm: `pending: true` as well, because the
  // reconciliation job re-asks, and `manual: true` because the row is queued for a person. The
  // first version of this case built `{ manual: true }` alone, which no arm sends - it pinned the
  // module against itself.
  postMock.mockResolvedValue({
    data: { success: true, refund: { refunded: false, pending: true, manual: true, manualReason: "provider-refused-send" } },
  });
  await renderPage(orderWith({ deliveryStatus: "Packed" }));

  fireEvent.change(screen.getByLabelText("Why:"), { target: { value: "buyer asked on the phone" } });
  fireEvent.click(screen.getByRole("button", { name: "Cancel the order" }));

  await waitFor(() => expect(screen.getByTestId("cancel-notice")).toBeTruthy());
  const notice = screen.getByTestId("cancel-notice").textContent ?? "";
  expect(notice).toBe(OPERATOR_CANCEL_SETTLED({ reference: "#O1", refund: "manual" }));
  expect(notice).toMatch(/a person has to settle it from the refunds queue/i);
});

it("says nothing was owed when the route answers no refund at all", async () => {
  // Cash on delivery, or an order with nothing charged: the route sends no `refund`, and the
  // notice must not invent one.
  postMock.mockResolvedValue({ data: { success: true } });
  await renderPage(orderWith({ deliveryStatus: "Packed" }));

  fireEvent.change(screen.getByLabelText("Why:"), { target: { value: "buyer asked on the phone" } });
  fireEvent.click(screen.getByRole("button", { name: "Cancel the order" }));

  await waitFor(() => expect(screen.getByTestId("cancel-notice")).toBeTruthy());
  expect(screen.getByTestId("cancel-notice").textContent).toBe(
    OPERATOR_CANCEL_SETTLED({ reference: "#O1", refund: "none" })
  );
});

it("says `manual` only on the arm that actually queued a refund for a person", () => {
  // The arms at the two early returns answer `{ refunded, pending }` and return before the common
  // response that spreads `refundResult` - so `manual` was on the object at the top of the handler
  // and never in the answer. The screen then read `pending: true` and told the operator a job was
  // watching a refund the route had queued for a person.
  //
  // The unattributable arm is the one that changed: it could not read the provider, so it queues
  // nothing for a person and must not carry the flag. The refused arm still does, because a
  // provider that refused permanently is exactly a refund a person has to send.
  const route = read("apps/order-service/src/controllers/order/orders.ts");
  const arm = (marker: string) => {
    const at = route.indexOf(marker);
    expect(at).toBeGreaterThan(-1);
    return route.slice(at, at + 400);
  };
  expect(arm("refund: {\n            refunded: refusedNothingToSend")).toMatch(/manual: true/);
  const unattributable = arm("refund: {\n            refunded: !carriesOwed");
  expect(unattributable).toMatch(/pending: true/);
  expect(unattributable).not.toMatch(/manual: true/);
});

it("shows the route's own refusal in the page when the cancel is refused", async () => {
  postMock.mockRejectedValue({
    response: { data: { message: "A case is open on this order, so its money is held. It can only be refunded by that case's decision." } },
  });
  await renderPage(orderWith({ deliveryStatus: "Packed" }));

  fireEvent.change(screen.getByLabelText("Why:"), { target: { value: "buyer asked on the phone" } });
  fireEvent.click(screen.getByRole("button", { name: "Cancel the order" }));

  await waitFor(() => expect(screen.getByTestId("cancel-notice")).toBeTruthy());
  expect(screen.getByTestId("cancel-notice").textContent).toContain("its money is held");
});
