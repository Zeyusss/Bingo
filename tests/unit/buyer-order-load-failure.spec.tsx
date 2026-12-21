/**
 * @jest-environment jsdom
 */
// Row B: the failure toast outlives the recovery, and the panel outlives the order.
//
// A failed `GET get-order-details` produced two sentences about one failure: the page's own
// "We could not load this order" panel, which stays where the retry button is, and the
// interceptor's red toast, which floats over whatever is on screen next. When a later fetch
// succeeded the panel went and the toast did not, so the buyer read "we could not load this
// order" over a page that had loaded - on a cancelled order, where they are already anxious.
//
// The decision (the row's own): the successful fetch dismisses the failure toast, and the
// page-level sentence shows only while the page has no data. A refetch that fails while the
// order is on screen leaves the order on screen; the failure is a fact about a read, not about
// the order.
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";

const mockOrderId = "64b7f0f0f0f0f0f0f0f0f0f0";
jest.mock("next/navigation", () => ({
  useParams: () => ({ orderId: mockOrderId }),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => (
    <a href="#" {...rest}>
      {children}
    </a>
  ),
}));
const toastMock = { success: jest.fn(), error: jest.fn(), dismiss: jest.fn() };
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: toastMock,
  toast: toastMock,
}));
jest.mock("@packages/utils/currency", () => ({
  toMinorUnits: (value: number) => Math.round(Number(value) * 100),
  formatEgp: (value: number) => `${value} EGP`,
}));

const getMock = jest.fn();
const postMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => getMock(...args),
    post: (...args: any[]) => postMock(...args),
    put: jest.fn(),
  },
}));

import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";

const state = (over: Record<string, any> = {}) => ({
  status: "Paid",
  deliveryStatus: "Processing",
  moneyState: "paid",
  headline: "placed",
  problemOpen: false,
  problemResolved: false,
  caseOpen: false,
  refundedMinor: 0,
  unknownKinds: [],
  ...over,
});

const order = (over: Record<string, any> = {}) => ({
  id: mockOrderId,
  status: "Paid",
  paymentMethod: "Credit Card",
  total: 500,
  refundStatus: null,
  refundSweepStopped: null,
  items: [],
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
  state: state(),
  ...over,
});

// Every request the page makes: the order read, the case read (404), the help-request read.
const answerWith = (body: any) =>
  getMock.mockImplementation(async (url: string, config?: any) => {
    if (String(url).includes("/cases/")) {
      throw Object.assign(new Error("no case"), { response: { status: 404 } });
    }
    if (String(url).includes("/help-request/")) {
      return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    }
    if (typeof body === "function") return body(url, config);
    return { data: { order: body } };
  });

const serverError = () => Object.assign(new Error("boom"), { response: { status: 500 } });
const failurePanel = () => screen.queryByText(/We could not load this order/);

afterEach(() => {
  cleanup();
  getMock.mockReset();
  postMock.mockReset();
  toastMock.error.mockReset();
  toastMock.dismiss.mockReset();
});

it("asks for the order quietly, because the page states the failure itself", async () => {
  // Two sentences about one failure is the defect: the interceptor's toast is written for a
  // request whose caller says nothing. This caller says something, in the panel that holds the
  // retry button, so the request is quiet and the toast is never raised.
  answerWith(order());
  render(<OrderPage />);
  await waitFor(() => expect(screen.getByText(/Order #/)).toBeTruthy());

  const orderCall = getMock.mock.calls.find(([url]) => String(url).includes("/get-order-details/"));
  expect(orderCall).toBeDefined();
  expect(orderCall![1]).toMatchObject({ quiet: true });
});

it("shows the page-level sentence and no second sentence when the order cannot be loaded", async () => {
  answerWith(() => {
    throw serverError();
  });
  render(<OrderPage />);

  await waitFor(() => expect(failurePanel()).toBeTruthy());
  // The panel is the sentence, and the retry is the way out of it.
  expect(screen.getByText(/Your order itself is unaffected/)).toBeTruthy();
  expect(screen.getByRole("button", { name: /try again/i })).toBeTruthy();
});

it("dismisses the failure toast when a later fetch loads the order", async () => {
  // The toast a failed attempt left behind must not outlive the page that recovered: the buyer
  // is looking at a loaded order and the red sentence is now false on screen.
  let attempt = 0;
  answerWith(() => {
    attempt += 1;
    if (attempt === 1) throw serverError();
    return { data: { order: order() } };
  });

  render(<OrderPage />);
  await waitFor(() => expect(failurePanel()).toBeTruthy());

  fireEvent.click(screen.getByRole("button", { name: /try again/i }));

  await waitFor(() => expect(screen.getByText(/Order #/)).toBeTruthy());
  expect(failurePanel()).toBeNull();
  expect(toastMock.dismiss).toHaveBeenCalledWith("server-maintenance-toast");
});

it("keeps the order on screen when a refetch fails, instead of replacing it with a load error", async () => {
  // The panel is about a read, not about the order. A failed confirmation re-reads the order; when
  // that re-read fails the buyer must not lose the order they were just looking at and be told it
  // could not be loaded - they can see it.
  let orderReads = 0;
  answerWith((url: string) => {
    if (!String(url).includes("/get-order-details/")) return { data: { order: order() } };
    orderReads += 1;
    if (orderReads === 1) {
      // A cash order delivered and not yet confirmed: the one row that offers "Received the order",
      // whose failed click is what re-reads the order.
      return {
        data: {
          order: order({ status: "Pending", paymentMethod: "Cash on Delivery", deliveryStatus: "Delivered" }),
        },
      };
    }
    throw serverError();
  });
  postMock.mockRejectedValue(serverError());

  render(<OrderPage />);
  await waitFor(() => expect(screen.getByRole("button", { name: /received the order/i })).toBeTruthy());
  fireEvent.click(screen.getByRole("button", { name: /received the order/i }));

  await waitFor(() => expect(orderReads).toBeGreaterThan(1));
  // The order is still there, and the panel that says otherwise is not.
  expect(screen.getByText(/Order #/)).toBeTruthy();
  expect(failurePanel()).toBeNull();
});
