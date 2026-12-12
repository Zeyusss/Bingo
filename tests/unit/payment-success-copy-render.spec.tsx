/**
 * @jest-environment jsdom
 */
import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

const push = jest.fn();
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams("sessionId=session-1&redirect_status=succeeded"),
  useRouter: () => ({ push }),
}));
const get = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({ __esModule: true, default: { get: (...args: any[]) => get(...args) } }));
const clearCart = jest.fn();
jest.mock("apps/user-ui/src/store", () => ({ useStore: { setState: (...args: any[]) => clearCart(...args) } }));
jest.mock("canvas-confetti", () => ({ __esModule: true, default: jest.fn() }));

import PaymentSuccessPage from "../../apps/user-ui/src/app/(routes)/payment-success/page";

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  get.mockResolvedValue({ data: { orders: [] } });
});
afterEach(() => { cleanup(); jest.useRealTimers(); });

const open = async () => { await act(async () => { render(<PaymentSuccessPage />); }); };
const support = () => expect(screen.getByRole("link", { name: "Contact support" }).getAttribute("href")).toBe("/contact");

it("states the unknown payment status without blaming the bank and offers support", async () => {
  await open();
  expect(screen.getByText("We are checking your payment")).toBeTruthy();
  expect(screen.getByText(/Your payment may already have been taken/)).toBeTruthy();
  expect(screen.getByText(/Do not pay again while we check/)).toBeTruthy();
  expect(screen.queryByText(/Your bank has not confirmed/)).toBeNull();
  support();
  expect(clearCart).not.toHaveBeenCalled();
});

it("stops polling after a minute, explains the uncertainty and keeps a support path", async () => {
  await open();
  for (let i = 0; i < 12; i++) {
    await act(async () => { jest.advanceTimersByTime(5000); });
  }
  expect(screen.getByText("We could not confirm this payment")).toBeTruthy();
  expect(screen.getByText(/This does not mean the payment failed/)).toBeTruthy();
  expect(screen.getByText(/contact support with your checkout reference before paying again/)).toBeTruthy();
  expect(screen.getByText("session-1")).toBeTruthy();
  support();
  const calls = get.mock.calls.length;
  await act(async () => { jest.advanceTimersByTime(30000); });
  expect(get).toHaveBeenCalledTimes(calls);
  expect(clearCart).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "View My Orders" }));
  expect(push).toHaveBeenCalledWith("/profile?tab=Orders");
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Check again" })); });
  expect(get).toHaveBeenCalledTimes(calls + 1);
});

it("offers the same support path when the order lookup fails instead of claiming failure", async () => {
  get.mockRejectedValue(new Error("temporary outage"));
  await open();
  // A lookup that failed says the check failed. The sentence it used to print -
  // "we could not confirm this payment" - is about the money, and a dropped
  // connection is not evidence about the money. While looks remain it keeps
  // checking; when the window is spent it says only what it knows.
  expect(screen.getByText("We are checking your payment")).toBeTruthy();
  expect(screen.queryByText("We could not confirm this payment")).toBeNull();
  for (let i = 0; i < 12; i++) {
    await act(async () => { jest.advanceTimersByTime(5000); });
  }
  expect(screen.getByText("We could not check just now")).toBeTruthy();
  expect(screen.getByText(/we do not know yet whether it went through/)).toBeTruthy();
  expect(screen.queryByText("We could not confirm this payment")).toBeNull();
  expect(screen.getByText(/This does not mean the payment failed/)).toBeTruthy();
  support();
  expect(clearCart).not.toHaveBeenCalled();
});
