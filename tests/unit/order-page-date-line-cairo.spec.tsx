/**
 * @jest-environment jsdom
 */
// The buyer's order page prints the marketplace's day for the order it is showing.
//
// Order 7d1372 has createdAt 2026-12-10T22:50:24Z, which is 00:50 on 11 December in Cairo. The
// page printed "Date : 10 Dec 2026" - a day early - while the admin's order page printed the
// same stored field as "11 Dec 2026, 00:50".
//
// The other three specs that render this page assert the date line by building it with
// formatDay itself, so they passed with the bug in place, and their createdAt is midday, where
// no boundary can appear. This case asserts the literal string the page must print, at the
// instant the defect was found on. It is the only place the claim is checkable without a browser.
import { render, screen, cleanup } from "@testing-library/react";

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

// 00:50 on 11 December in Cairo, still the 10th in UTC.
const CREATED_AT = "2026-12-10T22:50:24Z";

const order = {
  id: mockOrderId,
  status: "Cancelled",
  deliveryStatus: "Cancelled",
  paymentMethod: "Credit Card",
  total: 500,
  refundStatus: null,
  refundSettledMinor: 0,
  items: [],
  createdAt: CREATED_AT,
  state: {
    status: "Cancelled",
    deliveryStatus: "Cancelled",
    moneyState: "unpaid",
    headline: "cancelled",
    paymentTerms: "prepaid",
    problemOpen: false,
    problemResolved: false,
    caseOpen: false,
    refundedMinor: 0,
    unknownKinds: [],
  },
};

beforeEach(() => {
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) {
      throw Object.assign(new Error("no case"), { response: { status: 404 } });
    }
    if (String(url).includes("/help-request/")) {
      return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    }
    return { data: { order } };
  });
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

// The line is a <span> label followed by a text node, so it is read off the paragraph rather
// than matched as one string.
const dateLine = (): string | undefined =>
  Array.from(document.querySelectorAll("p"))
    .map((p) => (p.textContent ?? "").replace(/\s+/g, " ").trim())
    .find((text) => text.startsWith("Date :"));

it("prints the 11th for an order created at 22:50Z, in the marketplace's day", async () => {
  render(<OrderPage />);

  expect(await screen.findByTestId("status-block")).toBeTruthy();
  expect(dateLine()).toBe("Date : 11 Dec 2026");
});
