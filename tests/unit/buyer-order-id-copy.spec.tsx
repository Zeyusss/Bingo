/**
 * @jest-environment jsdom
 */
// The buyer's order header printed `Order #{id.slice(-6)}` - the last six characters - and
// support's search matches a PREFIX of the id (`orderIdSearchClause`: a term under 24
// characters searches a prefix range, minimum six). So a buyer who quoted exactly what the
// header said handed support a string that found nothing, or found a different order.
//
// The suffix is the discriminating end and stays as the short form: the first six hex
// characters of a Mongo ObjectId are a timestamp, so every order in a four-minute burst
// shares them. What was missing is the whole id, in a form a person can paste.
//
// The id here is hex, because a real order id is hex and the search the row is about is
// hex-only. A case built on a word would not exercise it.
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";

const ORDER_ID = "64b7f0a1c2d3e4f5a6b7c8d9";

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

beforeEach(() => {
  jest.clearAllMocks();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  writeText.mockResolvedValue(undefined);
  http.get.mockImplementation(async (url: string) => {
    if (String(url).includes("/get-order-details/")) {
      return {
        data: {
          order: {
            id: ORDER_ID,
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
});

afterEach(cleanup);

const mount = async () => {
  render(<OrderPage />);
  await waitFor(() => expect(screen.getByTestId("full-order-id")).toBeTruthy());
};

it("prints the whole id, so support has something its search matches", async () => {
  await mount();
  expect(screen.getByTestId("full-order-id").textContent?.trim()).toBe(ORDER_ID);
  // The short form stays as the thing to say out loud, and it is the END of the id.
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(`Order #${ORDER_ID.slice(-6)}`);
});

it("copies the whole id rather than the six characters on screen", async () => {
  await mount();
  fireEvent.click(screen.getByTestId("copy-order-id"));

  await waitFor(() => expect(writeText).toHaveBeenCalled());
  expect(writeText).toHaveBeenCalledWith(ORDER_ID);
  // The failure this row is about: the copied value being the printed suffix.
  expect(writeText).not.toHaveBeenCalledWith(ORDER_ID.slice(-6));
  // And it says so, rather than leaving the buyer guessing whether the press landed.
  await waitFor(() => expect(screen.getByTestId("copy-order-id").textContent).toBe("Copied"));
});

it("says the copy failed instead of looking like it worked", async () => {
  // A refused clipboard - no permission, or not a secure context. A button that does nothing
  // and says nothing is the same defect as a badge reading zero when the read failed.
  writeText.mockRejectedValue(new Error("clipboard refused"));
  await mount();
  fireEvent.click(screen.getByTestId("copy-order-id"));

  await waitFor(() => expect(screen.getByTestId("copy-order-id").textContent).toBe("Copy failed"));
  // The id is still on screen and selectable, so the button is never the only way to get it.
  expect(screen.getByTestId("full-order-id").textContent?.trim()).toBe(ORDER_ID);
  expect(screen.getByTestId("copy-order-id").textContent).not.toBe("Copied");
});
