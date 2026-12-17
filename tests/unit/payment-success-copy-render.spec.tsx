/**
 * @jest-environment jsdom
 */
import React from "react";
import { readFileSync } from "fs";
import { join } from "path";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { hrefIsServed } from "@packages/utils/spec-tree";

const USER_APP = join(__dirname, "../../apps/user-ui/src/app");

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

// The sections the profile page can actually draw. It sets its active tab from `?tab=` and then
// branches the content area on the exact labels, with no fallback, so a key outside this list is a
// page that opens with nothing under the navigation - which is what `?tab=Orders` did to a buyer
// who had just paid. Read from the page rather than listed here: a renamed section has to red this
// case, and a list copied into the spec would go on agreeing with itself.
const PROFILE_PAGE = readFileSync(
  join(__dirname, "../../apps/user-ui/src/app/(routes)/profile/page.tsx"),
  "utf8"
);
const profileTabKeys = () =>
  Array.from(PROFILE_PAGE.matchAll(/activeTab === "([^"]+)"/g)).map((match) => match[1]);
const support = () => {
  const href = screen.getByRole("link", { name: "Contact support" }).getAttribute("href");
  expect(href).toBe("/contact");
  // The literal above is only a destination while the app serves that page, which is the
  // question a string equality cannot ask.
  expect(hrefIsServed(USER_APP, href)).toBe(true);
};

it("states the unknown payment status without blaming the bank and offers support", async () => {
  await open();
  expect(screen.getByText("We are checking your payment")).toBeTruthy();
  expect(screen.getByText(/Your payment may already have been taken/)).toBeTruthy();
  expect(screen.getByText(/Do not pay again while we check/)).toBeTruthy();
  // The phrase this case used to assert absent - "Your bank has not confirmed" - is written
  // nowhere in apps/ or packages/, so the assertion could not fail: it was about a sentence
  // that no longer exists anywhere rather than about this screen. A negative case asserts the
  // absence of the thing itself; when the thing is gone, so is the case.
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
  // Where it goes, and whether that place can draw anything: the key has to be one of the profile
  // page's own section labels. This is the assertion the old one was not - it pinned the string
  // `/profile?tab=Orders`, which is a page that exists and renders an empty content area.
  const target = String(push.mock.calls.at(-1)?.[0] ?? "");
  const key = (target.match(/^\/profile\?tab=(.+)$/) ?? [])[1] ?? "";
  const keys = profileTabKeys();
  // Non-vacuous: if the branches were renamed away, membership would pass on an empty list.
  expect(keys).toContain("My Orders");
  expect(keys).toContain(decodeURIComponent(key));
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

it("does not ask a buyer whose cash order is already paid to pay again on delivery", async () => {
  get.mockResolvedValue({
    data: {
      orders: [
        { sessionId: "session-1", id: "ord_paid_cash", status: "Paid", paymentMethod: "Cash on Delivery" },
      ],
    },
  });
  await open();
  expect(screen.getByText("Order Placed")).toBeTruthy();
  // Same shape as the phrase removed above: "You will pay in cash when it is delivered" is
  // written nowhere in the source, so its absence proves nothing about this render. What the
  // case is about - a cash order that is already paid - is asserted on the next line.
  expect(screen.getByText(/already paid/)).toBeTruthy();
  expect(clearCart).toHaveBeenCalled();
});

it("does not tell a delivered cash order that was already remitted to pay on delivery", async () => {
  // The courier remitted the money and the status is still Pending (wallet.ts:251-278,
  // :288-294). The page cannot see that, so it must not promise a future payment.
  get.mockResolvedValue({
    data: {
      orders: [
        {
          sessionId: "session-1",
          id: "ord_remitted_cash",
          status: "Pending",
          deliveryStatus: "Delivered",
          paymentMethod: "Cash on Delivery",
        },
      ],
    },
  });
  await open();
  expect(screen.getByText("Order Placed")).toBeTruthy();
  expect(screen.queryByText(/pay in cash when it is delivered/)).toBeNull();
  expect(screen.getByText(/cash-on-delivery order/)).toBeTruthy();
  // Nor may it swing the other way and call a Pending order paid: the page cannot see
  // the remittance, so both claims are unearned.
  expect(screen.queryByText(/already paid/)).toBeNull();
});

it("takes the success sentence from the row that qualified, not from a cash sibling", async () => {
  get.mockImplementation(async (url: string) => {
    if (String(url).includes("whatsapp-link")) {
      return { data: { url: `https://wa.me/15550000000?text=${String(url).split("/").pop()}` } };
    }
    return {
      data: {
        orders: [
          { sessionId: "session-1", id: "ord_cancelled_cash", status: "Cancelled", paymentMethod: "Cash on Delivery" },
          { sessionId: "session-1", id: "ord_paid_card", status: "Paid", paymentMethod: "Credit Card" },
        ],
      },
    };
  });
  await open();
  expect(screen.getByText("Payment Successful")).toBeTruthy();
  expect(screen.queryByText(/pay in cash/)).toBeNull();

  // Both actions act on the qualifying row: the message to the shop is about the order
  // that made this a success, not about the cancelled cash sibling.
  const shop = screen.getByRole("link", { name: /Send this order to the shop/ });
  expect(shop.getAttribute("href")).toBe("https://wa.me/15550000000?text=ord_paid_card");
  expect(shop.getAttribute("href")).not.toContain("ord_cancelled_cash");

  fireEvent.click(screen.getByRole("button", { name: "Track Order" }));
  expect(push).toHaveBeenCalledWith("/order/ord_paid_card");
});
