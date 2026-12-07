/**
 * @jest-environment jsdom
 */
// The buyer's order page for a cash order.
//
// refundStatusOf answers null for a cash order on purpose: nothing was paid
// online, and the dispute cancel still records a "manual" row on the order
// because the cash sits with the seller. That guard is what stops a cash buyer
// reading a sentence about a statement refund. The cost of it was that a cash
// order whose case had been decided showed a total and no money line at all,
// while the case page showed the case row's state in the cash voice.
//
// These cases pin both halves: the case row is read alongside the guard, and the
// guard stays.
import React from "react";
import { render, screen, cleanup, waitFor } from "@testing-library/react";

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
  formatEgp: (value: number) => `${value} EGP`,
}));

const getMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: jest.fn(), put: jest.fn() },
}));

import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";

const cashOrder = {
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  status: "Cancelled",
  paymentMethod: "Cash on delivery",
  total: 500,
  items: [],
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
};

const route = (order: any, caseRow: any | "missing") =>
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) {
      if (caseRow === "missing") {
        throw Object.assign(new Error("no case"), { response: { status: 404 } });
      }
      return { data: { case: caseRow } };
    }
    if (String(url).includes("/help-request/")) {
      return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    }
    return { data: { order } };
  });

afterEach(cleanup);

it("prints the case row's cash sentence for a cash order the case decided", async () => {
  route(cashOrder, { id: "case-1", status: "decided", refundStatus: "manual_settled" });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Refund:/)).toBeTruthy());
  // The copy module's sentence, in the voice of money already handed over.
  expect(screen.getByText("Our team has paid this refund to you.")).toBeTruthy();
  // Not the card voice: this buyer never sent a card payment, so nothing about a
  // statement can be true of them.
  expect(screen.queryByText(/statement/)).toBeNull();
});

it("prints the promise, not the payment, for a cash refund that is still owed", async () => {
  route(cashOrder, { id: "case-1", status: "decided", refundStatus: "manual_pending" });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Refund:/)).toBeTruthy());
  expect(screen.getByText(/You will still be refunded/)).toBeTruthy();
  expect(screen.queryByText("Our team has paid this refund to you.")).toBeNull();
});

it("prints no refund line for a cash order with no case", async () => {
  route(cashOrder, "missing");

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Order total/)).toBeTruthy());
  expect(screen.queryByText(/Refund:/)).toBeNull();
});

// The guard this row must not trade away: the dispute cancel records refundStatus
// "manual" on the order itself for a cash order, and printing that would tell a
// buyer a refund was issued against money they never sent.
it("still prints no refund line for a cash order carrying the dispute cancel's manual row", async () => {
  route({ ...cashOrder, refundStatus: "manual" }, "missing");

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Order total/)).toBeTruthy());
  expect(screen.queryByText(/Refund:/)).toBeNull();
  expect(screen.queryByText(/could not be refunded automatically/)).toBeNull();
});

it("still prints the card sentence for a card order's own refund status", async () => {
  route({ ...cashOrder, paymentMethod: "Credit Card", refundStatus: "refunded" }, "missing");

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Refund:/)).toBeTruthy());
  expect(screen.getByText(/issued to your payment method/)).toBeTruthy();
});
