/**
 * @jest-environment jsdom
 */
// The buyer's order page on the two controls that answer "something has changed".
//
// The case-note refusals used to send the buyer to "message the seller from the order page". This
// page draws that button only when `canMessageSeller` holds, which requires `!hasSupportLink`, and
// `hasSupportLink` is true exactly when the payload carries a case (`view_case`) or a request
// (`view_request`). The refusals are reachable only from an order that has a case, so the control
// is absent in every state that prints them.
//
// The arm here is the case-present one, and it is checked against its own positive: the same
// fixture must draw the case link, which proves the support block rendered and the case gate was
// the thing doing the work. The other half - that the button does appear when no case is on the
// payload - is already pinned in `order-page-late-and-windowless.spec.tsx`, on a fixture built for
// that gate, and is not duplicated here.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

const mockOrderId = "64b7f0f0f0f0f0f0f0f0f0f3";
jest.mock("next/navigation", () => ({ useParams: () => ({ orderId: mockOrderId }) }));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => (
    <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a>
  ),
}));
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
  toast: { success: jest.fn(), error: jest.fn() },
}));

const getMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: jest.fn(), put: jest.fn() },
}));

import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";

const CREATED_AT = "2026-12-01T10:00:00Z";

// The payload carries a refund limit, which `canMessageSeller` also requires: a control missing
// because that date is absent would prove nothing about the case gate.
const support = {
  action: "view_case",
  closesAt: null,
  refundLimitAt: "2027-06-01T00:00:00Z",
  sellerNotifiedAt: null,
  caseUnlockedAt: null,
  caseState: "closed",
  reportedAt: "2026-12-02T10:00:00Z",
};

const payload = {
  id: mockOrderId,
  status: "Paid",
  deliveryStatus: "Shipped",
  paymentMethod: "Credit Card",
  total: 500,
  refundStatus: null,
  refundSettledMinor: 0,
  items: [],
  createdAt: CREATED_AT,
  orderSupport: support,
  state: {
    status: "Paid",
    deliveryStatus: "Shipped",
    moneyState: "paid",
    headline: "placed",
    paymentTerms: "prepaid",
    problemOpen: false,
    problemResolved: false,
    caseOpen: false,
    refundedMinor: 0,
    unknownKinds: [],
  },
};

const route = (order: any) =>
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) {
      throw Object.assign(new Error("no case"), { response: { status: 404 } });
    }
    if (String(url).includes("/help-request/")) {
      return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    }
    return { data: { order } };
  });

afterEach(cleanup);

it("draws the case link and no message-the-seller control on an order that has a case", async () => {
  route(payload);

  render(<OrderPage />);
  await waitFor(() => expect(screen.getByText("See your case")).toBeTruthy());
  await new Promise((resolve) => setTimeout(resolve, 40));

  // The positive: the support block rendered, so the absence below is the gate rather than a page
  // that drew nothing at all.
  expect(screen.getByText("See your case")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Message the seller" })).toBeNull();
});
