/**
 * @jest-environment jsdom
 */
// The seam: a stopped refund driven from the payload into the rendered page.
//
// The server computes which of the refund sweep's three guards stopped the row and sends it
// as one token; the resolver picks the sentence from that token. Each half has its own spec,
// and two halves pinned separately are not the same as pinned together - this is the seam a
// money-copy defect lives in, so one case drives the whole way.
//
// The row below is the shape that made the seam matter: an unverified refund held by the
// buyer's own case. The page must name the case, must not mention the payment provider, and
// must not promise a retry.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

const mockOrderId = "64b7f0f0f0f0f0f0f0f0f0f0";
jest.mock("next/navigation", () => ({
  useParams: () => ({ orderId: mockOrderId }),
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
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: jest.fn(), put: jest.fn() },
}));

import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";
import {
  UNVERIFIED_CASE_HOLD,
  UNVERIFIED_DISPUTE_STAMP,
  refundLineFor,
  CHARGEBACK_LOST_LINE,
} from "../../packages/utils/refund-copy";

const order = (over: Record<string, any> = {}) => ({
  id: mockOrderId,
  status: "Cancelled",
  paymentMethod: "Credit Card",
  total: 500,
  refundStatus: "unverified",
  refundSettledMinor: 0,
  items: [],
  createdAt: "2026-12-01T10:00:00Z",
  state: {
    status: "Cancelled",
    deliveryStatus: "Cancelled",
    moneyState: "refund_unverified",
    headline: "cancelled",
    paymentTerms: "prepaid",
    problemOpen: false,
    problemResolved: false,
    caseOpen: true,
    refundedMinor: 0,
    unknownKinds: [],
  },
  ...over,
});

const route = (payload: any) =>
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) {
      throw Object.assign(new Error("no case"), { response: { status: 404 } });
    }
    if (String(url).includes("/help-request/")) {
      return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    }
    return { data: { order: payload } };
  });

afterEach(cleanup);

it("names the buyer's case on the page for a row a case is holding", async () => {
  route(order({ refundSweepStopped: "caseHold" }));

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(UNVERIFIED_CASE_HOLD)).toBeTruthy());
  expect(screen.queryByText(refundLineFor("unverified"))).toBeNull();
  expect(screen.queryByText(/payment provider/i)).toBeNull();
});

it("reads the bank's answer on the page for a lost chargeback", async () => {
  route(order({ refundSweepStopped: "chargebackLoss" }));

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(CHARGEBACK_LOST_LINE)).toBeTruthy());
  expect(screen.queryByText(UNVERIFIED_DISPUTE_STAMP)).toBeNull();
  expect(screen.queryByText(refundLineFor("unverified"))).toBeNull();
});

it("stops promising a check on a pending row a case is holding", async () => {
  // The sweep asks about pending rows under the same three guards, so a stopped pending row
  // is one nobody asks about again. Its money line promises a check, and this is the arm
  // that has to stop promising it.
  route(
    order({
      refundStatus: "pending",
      refundSweepStopped: "caseHold",
      state: { ...order().state, moneyState: "refund_pending" },
    }),
  );

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(UNVERIFIED_CASE_HOLD)).toBeTruthy());
  expect(screen.queryByText(refundLineFor("pending"))).toBeNull();
});

it("keeps the pending sentence on a pending row nobody has stopped", async () => {
  route(
    order({
      refundStatus: "pending",
      refundSweepStopped: null,
      state: { ...order().state, moneyState: "refund_pending" },
    }),
  );

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(refundLineFor("pending"))).toBeTruthy());
  expect(screen.queryByText(UNVERIFIED_CASE_HOLD)).toBeNull();
});

it("still promises the retry on a row nothing has stopped", async () => {
  // The control: the same page, the same state, no stop. Without it these cases would pass
  // on a page that never printed the unverified sentence at all.
  route(order({ refundSweepStopped: null }));

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(refundLineFor("unverified"))).toBeTruthy());
  expect(screen.queryByText(UNVERIFIED_CASE_HOLD)).toBeNull();
});
