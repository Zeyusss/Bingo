/**
 * @jest-environment jsdom
 */
// The delivery-problem panel disables Send until a reason is chosen, and said nothing about it.
//
// A buyer who types first - the natural order for someone describing what went wrong - saw the
// counter read "That is enough for the seller to answer" beside a Send that would not fire. The
// counter speaks about length; nothing spoke about the missing reason, and the disabled button
// carried no description of its own. This case drives that path and asserts the buyer is told.
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";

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
  toMinorUnits: (value: number) => Math.round(Number(value) * 100),
  formatEgp: (value: number) => `${value} EGP`,
}));

const getMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: jest.fn() },
}));

import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";
import { CASE_NOTE_MIN_CHARS } from "@packages/utils/case-note";

const order = () => ({
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  paymentMethod: "Credit Card",
  status: "Paid",
  deliveryStatus: "Delivered",
  total: 200,
  items: [],
  createdAt: new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString(),
});

const answer = () => {
  getMock.mockImplementation(async () => ({
    data: {
      order: {
        ...order(),
        orderSupport: { action: "report", closesAt: null, refundLimitAt: null, sellerNotifiedAt: null, caseUnlockedAt: null },
      },
    },
  }));
};

afterEach(cleanup);

const problemButton = () => screen.queryByRole("button", { name: /there's a problem|it hasn't arrived/i });
const sendButton = () => screen.queryByRole("button", { name: /send to the seller/i });

const openPanelAndTypeOnly = async () => {
  answer();
  render(<OrderPage />);
  await waitFor(() => expect(problemButton()).toBeTruthy());
  fireEvent.click(problemButton() as HTMLElement);
  const message = await screen.findByLabelText(/what happened/i);
  fireEvent.change(message, { target: { value: "x".repeat(CASE_NOTE_MIN_CHARS) } });
};

describe("the delivery-problem panel with a message typed and no reason chosen", () => {
  it("tells the buyer the reason is what Send is waiting for", async () => {
    await openPanelAndTypeOnly();

    // The counter's own line is the trap: it reads as though the form is ready.
    expect(screen.getByText(/That is enough for the seller to answer/)).toBeTruthy();
    expect(screen.getByText(/Choose what went wrong above/)).toBeTruthy();
    expect((sendButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it("names both conditions in the state where the message is still missing", async () => {
    // The refusal this case answers: the sentence said the reason was what Send waited for, and a buyer
    // who opened the panel with nothing typed chose a reason and found Send still disabled for length.
    // A sentence about one gate, written as though it were the only gate.
    answer();
    render(<OrderPage />);
    await waitFor(() => expect(problemButton()).toBeTruthy());
    fireEvent.click(problemButton() as HTMLElement);
    await screen.findByLabelText(/what went wrong/i);

    expect(screen.getByText(/Choose what went wrong above and say what happened/)).toBeTruthy();
    expect((sendButton() as HTMLButtonElement).disabled).toBe(true);

    // Choosing a reason is not enough on its own, and the sentence said so before the buyer tried.
    fireEvent.change(screen.getByLabelText(/what went wrong/i), { target: { value: "other" } });
    await waitFor(() => expect((sendButton() as HTMLButtonElement).disabled).toBe(true));
  });

  it("puts the reason on the disabled button itself, not only in a paragraph beside it", async () => {
    await openPanelAndTypeOnly();

    const send = sendButton() as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    expect(send.getAttribute("aria-describedby")).toBe("help-type-required");
    expect(document.getElementById("help-type-required")?.textContent).toContain("Choose what went wrong");
  });

  it("stops saying it once a reason is chosen", async () => {
    await openPanelAndTypeOnly();

    fireEvent.change(screen.getByLabelText(/what went wrong/i), { target: { value: "other" } });

    await waitFor(() => expect(screen.queryByText(/Choose what went wrong above/)).toBeNull());
    expect((sendButton() as HTMLButtonElement).disabled).toBe(false);
  });
});
