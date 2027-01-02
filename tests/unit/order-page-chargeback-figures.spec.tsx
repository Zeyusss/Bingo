/**
 * @jest-environment jsdom
 */
// The buyer's order page on an order the bank decided against.
//
// The page printed a "Refund:" line with no figure at all, beside the block's own "nothing recorded"
// language - a chargeback under a refund heading, stating neither of the two figures a person looking
// at the order needs. They are different facts and they get one name each (chargeback-close-copy): what
// the bank took, which the payload now carries from the dispute row, and the shop's loss, which the
// order row records and which is capped at what the shop earned.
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
import { chargebackBankTookLine } from "@packages/utils/chargeback-close-copy";

const lostOrder = {
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  status: "Paid",
  paymentMethod: "Credit Card",
  total: 380,
  items: [],
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
  // The row's own record of the loss: the shop gave up 28.31 on an order where the bank took 380.00.
  chargebackLostMinor: 2831,
  chargebackLostAt: new Date("2027-01-01T10:00:00Z").toISOString(),
  refundStatus: "disputed",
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

it("prints what the bank took, under its own heading", async () => {
  route({ ...lostOrder, chargebackBankMinor: 38000 });

  render(<OrderPage />);

  // One paragraph, under a chargeback heading rather than inside the refund block, carrying the
  // figure the payload's dispute read answers with.
  await waitFor(() => expect(screen.getAllByText(/Chargeback:/)).toHaveLength(1));
  expect(screen.getByText(chargebackBankTookLine({ bankMinor: 38000, shopLossMinor: null }))).toBeTruthy();
});

it("prints the bank's figure and not the shop's loss - both halves in one case", async () => {
  // The shop's loss is the smaller of the bank's figure and what the shop earned on the order, so
  // printing it on the buyer's page states somebody else's commercial figure. The buyer's fact is
  // what the bank took; whether the shop's loss belongs here is the money lane's decision, and until
  // it makes one this page does not carry it. The payload does not send it either.
  route({ ...lostOrder, chargebackBankMinor: 38000, chargebackLostMinor: null });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getAllByText(/Chargeback:/)).toHaveLength(1));
  // The half that must print: a case pinning only the absence would stay green if the paragraph
  // disappeared entirely, which is the shape that lets a page lose its figure in silence.
  expect(screen.getByText(chargebackBankTookLine({ bankMinor: 38000, shopLossMinor: null }))).toBeTruthy();
  // And the half that must not: the shop's loss is its margin, and a buyer has no business reading it.
  expect(screen.queryByText(/The shop's loss/)).toBeNull();
});

it("prints nothing rather than a zero when no bank figure was recorded", async () => {
  // A close that recorded a loss with no provider amount is a real state. "The bank took 0.00 EGP"
  // would be a claim about the buyer's money that nothing on the row holds, so the block stands down.
  route({ ...lostOrder, chargebackBankMinor: null });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByTestId("order-page")).toBeTruthy());
  expect(screen.queryByText(/Chargeback:/)).toBeNull();
  expect(screen.queryByText(/The bank took 0/)).toBeNull();
});

it("prints nothing about a chargeback on an order that has none", async () => {
  route({ ...lostOrder, chargebackLostMinor: null, chargebackLostAt: null, chargebackBankMinor: null, refundStatus: null });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByTestId("order-page")).toBeTruthy());
  expect(screen.queryByText(/Chargeback:/)).toBeNull();
});
