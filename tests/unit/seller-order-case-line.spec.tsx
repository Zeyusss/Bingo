/**
 * @jest-environment jsdom
 */
// The seller's order page said nothing about a case.
//
// Measured on the running stack: on an order whose case was open and whose payment was
// disputed with the loss recorded, the page read "Payment Status: Paid, chargeback lost /
// Total Paid: 1,000.00 EGP / The bank has taken this payment back" and the word "case" did
// not appear anywhere on it. A seller whose case is waiting on a person cannot act, cannot
// prepare, and cannot tell an admin anything they might need, because the page they would
// look at only says what happened to the money.
//
// The money block is right and stays; the line beside it states the case and the next step.
// These cases pin the four states the line has to tell apart - waiting on this seller, with
// an admin, decided, and no case at all - and the two ways a case read can fail, because a
// failed read that renders as "no case" is the same silence in a new place.
//
// The last two pin the separation the service already makes: the answer is the route that
// moves the case, and a message to the buyer is not an answer. Both are offered at once, so
// the answer cannot read as something that waits for a reply.
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";

jest.mock("next/navigation", () => ({
  __esModule: true,
  useParams: () => ({ id: "64b7f0f0f0f0f0f0f0f0f0f0" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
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
  formatEgp: (value: number) => `${value.toFixed(2)} EGP`,
}));

const sellerGetMock = jest.fn();
const sellerPostMock = jest.fn();
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => sellerGetMock(...args),
    post: (...args: any[]) => sellerPostMock(...args),
    put: jest.fn(),
  },
}));

import SellerOrderPage from "../../apps/seller-ui/src/app/(routes)/order/[id]/page";

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

const order = (extra: any = {}) => ({
  id: ORDER_ID,
  status: "Paid",
  deliveryStatus: "Delivered",
  total: 1000,
  discountAmount: 0,
  paymentMethod: "Credit Card",
  createdAt: "2026-12-01T10:00:00Z",
  items: [],
  ...extra,
});

/** A case row as the seller's own read returns it, with only what the line reads. */
const caseRow = (over: Record<string, any> = {}) => ({
  status: "awaiting_seller",
  openedAt: "2026-12-09T12:00:00Z",
  adminRequestAt: "2026-12-10T12:00:00Z",
  adminRequestDueAt: "2026-12-12T12:00:00Z",
  sellerAnsweredAt: null,
  decidedAt: null,
  helpRequestId: "req-1",
  ...over,
});

const route = (options: { row?: any; caseFailure?: "missing" | "error"; secondRow?: any } = {}) => {
  let caseCalls = 0;
  sellerGetMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) {
      caseCalls += 1;
      if (options.caseFailure === "missing") {
        throw Object.assign(new Error("no case"), { response: { status: 404 } });
      }
      if (options.caseFailure === "error") {
        throw Object.assign(new Error("boom"), { response: { status: 500 } });
      }
      const row = caseCalls > 1 && options.secondRow ? options.secondRow : options.row;
      return { data: { case: row ?? null } };
    }
    return { data: { order: order() } };
  });
  return () => caseCalls;
};

const mount = async (options: Parameters<typeof route>[0] = {}) => {
  const caseCalls = route(options);
  render(<SellerOrderPage />);
  // The money block is the page's own evidence that the order loaded, so every case
  // below starts from a page that is actually rendering this order.
  await screen.findByRole("heading", { name: "Order Items" });
  return caseCalls;
};

afterEach(() => {
  cleanup();
  sellerGetMock.mockReset();
  sellerPostMock.mockReset();
});

it("says a case is waiting on the seller, with the deadline that is real", async () => {
  await mount({ row: caseRow() });

  const line = await screen.findByTestId("seller-case-line");
  expect(line.textContent).toContain("A case is open on this order and waiting on your answer.");
  // The month is written out, because 12/12 is 12 December here and 12 December to a
  // reader who expects MM/DD only by luck - 08/12 is the case that differs. The hour is
  // pinned too, and to the shop's clock rather than the device's: the fixture is
  // 2026-12-12T12:00:00Z, which is 14:00 in Cairo and 12:00 UTC, so a device-clock reader
  // reds here. The comment that used to sit here said the hour was "the reader's own
  // clock, and a test that pins it fails in another timezone without anything being
  // wrong" - it was the device's clock, and pinning it is what caught that.
  expect(line.textContent).toContain("Answer by 12 December 2026 at 14:00.");
  // Who acts next is said once, in the state sentence, and the deadline stands alone.
  expect(line.textContent).toContain("If you do not answer, an admin decides it.");
});

it("offers the two answers and the way to the buyer at the same time", async () => {
  await mount({ row: caseRow() });

  // The answer is not gated on having messaged the buyer first: both are on the line
  // the moment it renders, and nothing has been written.
  expect(await screen.findByTestId("seller-case-answer-accept")).toBeTruthy();
  expect(screen.getByTestId("seller-case-answer-decline")).toBeTruthy();
  const message = screen.getByTestId("seller-case-message-buyer");
  expect(message.getAttribute("href")).toBe("/dashboard/inbox");
  // And the line says which is which, because the two write different things.
  expect(screen.getByTestId("seller-case-line").textContent).toContain(
    "Asking the buyer a question is a message, not your answer",
  );
  expect(sellerPostMock).not.toHaveBeenCalled();
});

it("sends the answer for the request the case was opened from, then re-reads the case", async () => {
  const caseCalls = await mount({
    row: caseRow(),
    // The answer moved the case to open, which is what the second read answers.
    secondRow: caseRow({ status: "open", sellerAnsweredAt: "2026-12-10T12:30:00Z" }),
  });
  sellerPostMock.mockResolvedValue({ data: { conversationId: "conv-1" } });

  fireEvent.click(await screen.findByTestId("seller-case-answer-accept"));

  await waitFor(() => expect(sellerPostMock).toHaveBeenCalled());
  expect(sellerPostMock.mock.calls[0][0]).toBe(
    "/order/api/seller/help-requests/req-1/answer",
  );
  expect(sellerPostMock.mock.calls[0][1]).toEqual({ answer: "accept" });

  // The route stays the authority on what the case is now: the page re-reads rather than
  // flipping its own copy of the status.
  await waitFor(() => expect(caseCalls()).toBe(2));
  // The toast says the message is in the conversation, which is what a 200 guarantees. It
  // does not say the buyer has been told: the buyer's notification is sent after the
  // commit and is best effort, so a failed publish would leave the seller reading a claim
  // that is not true.
  await waitFor(() =>
    expect(screen.getByText("Your answer is in the conversation with the buyer.")).toBeTruthy(),
  );
  expect(screen.queryByText(/has been told/)).toBeNull();
  const line = await screen.findByTestId("seller-case-line");
  await waitFor(() =>
    expect(line.textContent).toContain("You answered on 10 December 2026 at 14:30. The case is with an admin"),
  );
});

it("says a case is with an admin, and offers nothing to press", async () => {
  await mount({ row: caseRow({ status: "open", adminRequestDueAt: null }) });

  const line = await screen.findByTestId("seller-case-line");
  expect(line.textContent).toContain(
    "A case is open on this order and is with an admin for a decision.",
  );
  expect(line.textContent).toContain("Nothing is needed from you right now.");
  expect(screen.queryByTestId("seller-case-answer-accept")).toBeNull();
  expect(screen.queryByTestId("seller-case-answer-decline")).toBeNull();
});

it("says the seller already answered, so the wait is the admin's", async () => {
  await mount({
    row: caseRow({ status: "open", sellerAnsweredAt: "2026-12-10T12:30:00Z" }),
  });

  const line = await screen.findByTestId("seller-case-line");
  expect(line.textContent).toContain("You answered on 10 December 2026 at 14:30");
  expect(line.textContent).toContain("The case is with an admin for a decision.");
});

it("says when a case was decided and that nothing is needed", async () => {
  await mount({
    row: caseRow({
      status: "decided",
      decidedAt: "2026-12-08T12:00:00Z",
      adminRequestDueAt: null,
    }),
  });

  const line = await screen.findByTestId("seller-case-line");
  // The decided date is the one that was ambiguous on screen: 08/12 reads as 8 December
  // or 12 August, and the second one tells a seller the decision is months old.
  expect(line.textContent).toContain("A case on this order was decided on 8 December 2026 at 14:00");
  expect(line.textContent).toContain("Nothing is needed from you.");
  expect(screen.queryByTestId("seller-case-answer-accept")).toBeNull();
});

it("renders no line at all on an order with no case", async () => {
  await mount({ caseFailure: "missing" });

  // The route's 404 is the fact: this order has no case. A line for it would put a case
  // sentence on every order in the shop.
  await waitFor(() => expect(sellerGetMock).toHaveBeenCalledTimes(2));
  expect(screen.queryByTestId("seller-case-line")).toBeNull();
  expect(await screen.findByRole("heading", { name: "Order Items" })).toBeTruthy();
});

it("does not read a failed case read as no case", async () => {
  await mount({ caseFailure: "error" });

  const line = await screen.findByTestId("seller-case-line");
  expect(line.textContent).toBe("This page could not read whether there is a case on this order.");
  // It says nothing about the case's state, because it does not know it.
  expect(line.textContent).not.toContain("Nothing is needed");
});
