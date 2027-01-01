/**
 * @jest-environment jsdom
 */
// The confirm control on a cash-on-delivery order, gated on the fact the sentence beside it reads.
//
// The button keyed on `isPendingCod` - the status word "Pending" plus the payment method - while
// the cash sentence beside it is gated on `deliveryConfirmedAt`. So a delivered cash order whose
// status column had moved past "Pending" printed "You still owe the courier 500.00 EGP in cash: the
// payment has not been recorded as collected." and offered no way to record it. The sentence was
// right and the button was reading a different question.
//
// These cases pin one fact behind both readers: no deliveryConfirmedAt means the buyer is told the
// cash is outstanding AND offered the control that records it; a deliveryConfirmedAt means neither.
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

import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";
const HELP_PATH = "/help-request/";
const CASE_PATH = "/cases/";
const CONFIRM_BUTTON = /received the order/i;
const CASH_OWED = /still owe the courier/i;
// A fact only a loaded order produces. Every case that asserts something is ABSENT waits on this
// first: a button and a sentence are both absent on the first render, before the payload lands, so
// an absence asserted without it passes on the wrong state and cannot tell the two apart.
const ORDER_LOADED = /Total Paid|Order total/;

// A delivered cash order whose status column is neither "Pending" (what the button used to
// require) nor "Paid" or "Cancelled" (the two facts that make the cash sentence itself wrong).
const deliveredCodOrder = (over: Record<string, any> = {}) => ({
  id: ORDER_ID,
  status: "Confirmed",
  paymentMethod: "Cash on Delivery",
  deliveryStatus: "Delivered",
  total: 500,
  items: [],
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
  ...over,
});

const serve = (order: any) => {
  getMock.mockImplementation((url: string) => {
    if (String(url).includes(CASE_PATH)) return Promise.resolve({ data: { case: null } });
    if (String(url).includes(HELP_PATH)) {
      return Promise.resolve({
        data: { helpRequest: null, openCase: null, canOpenCase: false, reason: null, unlockAt: null },
      });
    }
    return Promise.resolve({ data: { order } });
  });
};

beforeEach(() => {
  jest.clearAllMocks();
});

afterEach(cleanup);

it("offers the confirm control on a delivered cash order whose status left Pending", async () => {
  // The defect: the sentence below it already said the cash was outstanding, and the button that
  // records it was missing because the status word was not "Pending".
  serve(deliveredCodOrder());

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(CASH_OWED)).toBeTruthy());
  expect(screen.getByRole("button", { name: CONFIRM_BUTTON })).toBeTruthy();
});

it("offers neither the sentence nor the control once the cash is recorded", async () => {
  // The other side of the same fact: `deliveryConfirmedAt` is what says the cash was accounted for,
  // so with it set the order is neither described as outstanding nor offered a confirmation.
  serve(deliveredCodOrder({ deliveryConfirmedAt: new Date("2026-12-02T10:00:00Z").toISOString() }));

  render(<OrderPage />);

  // After the order, not before it: see ORDER_LOADED.
  await screen.findByText(ORDER_LOADED);
  expect(screen.queryByRole("button", { name: CONFIRM_BUTTON })).toBeNull();
  expect(screen.queryByText(CASH_OWED)).toBeNull();
});

it("offers no control on a delivered cash order the column calls Paid", async () => {
  // The older-model row the Paid guard exists for: a cash order paid before deliveryConfirmedAt
  // existed carries status "Paid" and no stamp, so the cash sentence is wrong there and the
  // control would ask the buyer to record collection of money the column already says was
  // accounted for. Without this case, deleting the Paid condition from the gate changes nothing
  // any case can see.
  serve(deliveredCodOrder({ status: "Paid" }));

  render(<OrderPage />);

  await screen.findByText(ORDER_LOADED);
  expect(screen.queryByRole("button", { name: CONFIRM_BUTTON })).toBeNull();
  expect(screen.queryByText(CASH_OWED)).toBeNull();
});

it("offers no control on a cancelled cash order, where confirming collection is meaningless", async () => {
  serve(deliveredCodOrder({ status: "Cancelled" }));

  render(<OrderPage />);

  await screen.findByText(ORDER_LOADED);
  expect(screen.queryByRole("button", { name: CONFIRM_BUTTON })).toBeNull();
});

it("posts the confirmation the server accepts, and the order reads received afterwards", async () => {
  // The page and the server have to agree, and the page's own spec could not see it while it mocked
  // the POST and asserted only that a button rendered: the endpoint answered 400 for exactly this
  // row and every case stayed green. So this asserts the request the page makes (its path) and the
  // page's state after it succeeds. The server side of the same fixture is
  // tests/unit/cash-receipt-confirm-server-gate.spec.ts, which proves this state is accepted.
  serve(deliveredCodOrder());
  postMock.mockResolvedValue({ data: { success: true } });

  render(<OrderPage />);

  fireEvent.click(await screen.findByRole("button", { name: CONFIRM_BUTTON }));

  await waitFor(() => expect(postMock).toHaveBeenCalledWith(`/order/api/confirm-delivery/${ORDER_ID}`));
  // The page marks the order received off the same answer, so the control is gone.
  await waitFor(() => expect(screen.queryByRole("button", { name: CONFIRM_BUTTON })).toBeNull());
});

it("offers the control on a card order, which the release clock now runs from", async () => {
  // This control used to be cash-only, because a cash order is the one that becomes Paid on the
  // tap. The tap is the anchor the shop's release clock runs from now, so a card buyer gets it too
  // - and the sentence under it says what the tap does on that method, which is not the same thing.
  serve(deliveredCodOrder({ paymentMethod: "Credit Card", status: "Paid" }));

  render(<OrderPage />);

  await screen.findByText(ORDER_LOADED);
  expect(screen.getByRole("button", { name: CONFIRM_BUTTON })).toBeTruthy();
  // "Starts", not "releases": the release is floored at the delivery plus its buffer, so a tap
  // cannot pay the shop on the tap. The sentence says what the tap does - starts the clock - and the
  // dated line beside it says when the money lands when nobody taps.
  expect(document.body.textContent).toContain("starts the shop's payment");
  // And it does not tell a card buyer that they owe the courier anything.
  expect(screen.queryByText(CASH_OWED)).toBeNull();
});

it("offers no control on a cash order the courier has not delivered yet", async () => {
  serve(deliveredCodOrder({ deliveryStatus: "Shipped" }));

  render(<OrderPage />);

  await screen.findByText(ORDER_LOADED);
  expect(screen.queryByRole("button", { name: CONFIRM_BUTTON })).toBeNull();
});

it("offers no control while a delivery problem is open", async () => {
  serve(deliveredCodOrder({ deliveryDisputedAt: new Date("2026-12-02T10:00:00Z").toISOString() }));

  render(<OrderPage />);

  await screen.findByText(ORDER_LOADED);
  expect(screen.queryByRole("button", { name: CONFIRM_BUTTON })).toBeNull();
});
