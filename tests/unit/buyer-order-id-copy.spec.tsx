/**
 * @jest-environment jsdom
 */
// The buyer's order header used to print `Order #{id.slice(-6)}` - the last six characters of
// a 24-character id - with the whole id under it and a button that copied the whole id. None
// of that is something a person keeps in their head, writes on a slip of paper or reads down
// a phone, which is what the owner said when he saw it.
//
// Now every order carries a short number (ORD-1042), the heading prints it, and the copy
// control copies it. The hex id stays on the page because support and the URLs still use it,
// but it is no longer what the page puts in the buyer's hand.
//
// The id here is hex, because a real order id is hex. A case built on a word would not
// exercise the fallback.
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";

const ORDER_ID = "64b7f0a1c2d3e4f5a6b7c8d9";
const ORDER_NUMBER = "ORD-1042";

jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ orderId: "64b7f0a1c2d3e4f5a6b7c8d9" }),
}));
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

import axiosInstance from "apps/user-ui/src/utils/axiosInstance";
import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";

const http = axiosInstance as any;
const writeText = jest.fn();

// A row as the detail route answers it. `orderNumber` is null on the legacy case: every order
// written before the column existed answers null until the backfill has run, and the page has
// to name the order anyway.
const serveOrder = (orderNumber: string | null) => {
  http.get.mockImplementation(async (url: string) => {
    if (String(url).includes("/get-order-details/")) {
      return {
        data: {
          order: {
            id: ORDER_ID,
            orderNumber,
            status: "Paid",
            deliveryStatus: "Ordered",
            paymentMethod: "Credit Card",
            total: 500,
            createdAt: "2026-12-09T10:00:00.000Z",
            items: [],
            user: { name: "Nour" },
          },
        },
      };
    }
    if (String(url).includes("/help-request/")) {
      return { data: { helpRequest: null, openCase: null, canOpenCase: true, reason: null, unlockAt: null } };
    }
    if (String(url).includes("/cases/")) return { data: { case: null } };
    return { data: {} };
  });
};

beforeEach(() => {
  jest.clearAllMocks();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  writeText.mockResolvedValue(undefined);
  serveOrder(ORDER_NUMBER);
});

afterEach(cleanup);

const mount = async () => {
  render(<OrderPage />);
  await waitFor(() => expect(screen.getByTestId("full-order-id")).toBeTruthy());
};

it("puts the short number in the heading, not six characters of the id", async () => {
  await mount();
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(`Order ${ORDER_NUMBER}`);
  // The fragment the page used to print is gone from the heading.
  expect(screen.getByRole("heading", { level: 1 }).textContent).not.toContain(ORDER_ID.slice(-6));
});

it("keeps the whole id on the page, labelled for support", async () => {
  await mount();
  expect(screen.getByTestId("full-order-id").textContent?.trim()).toBe(ORDER_ID);
});

it("copies the short number, because that is what the buyer is offered", async () => {
  await mount();
  fireEvent.click(screen.getByTestId("copy-order-id"));

  await waitFor(() => expect(writeText).toHaveBeenCalled());
  expect(writeText).toHaveBeenCalledWith(ORDER_NUMBER);
  // The failure this replaces: the button copying something other than what it sits beside.
  expect(writeText).not.toHaveBeenCalledWith(ORDER_ID);
  await waitFor(() => expect(screen.getByTestId("copy-order-id").textContent).toBe("Copied"));
});

it("names a legacy order with the old fragment rather than a blank heading", async () => {
  serveOrder(null);
  await mount();
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
    `Order #${ORDER_ID.slice(-6).toUpperCase()}`,
  );
  // The id is still there for support, as on every other order.
  expect(screen.getByTestId("full-order-id").textContent?.trim()).toBe(ORDER_ID);
});

it("says the copy failed instead of looking like it worked", async () => {
  // A refused clipboard - no permission, or not a secure context. A button that does nothing
  // and says nothing is the same defect as a badge reading zero when the read failed.
  writeText.mockRejectedValue(new Error("clipboard refused"));
  await mount();
  fireEvent.click(screen.getByTestId("copy-order-id"));

  await waitFor(() => expect(screen.getByTestId("copy-order-id").textContent).toBe("Copy failed"));
  // The number is still on screen and selectable, so the button is never the only way to get it.
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(`Order ${ORDER_NUMBER}`);
  expect(screen.getByTestId("copy-order-id").textContent).not.toBe("Copied");
});
