/**
 * @jest-environment jsdom
 */
// Once a parcel ships, the buyer had no control on this page at all: cancel is refused from
// the moment it leaves, and "There's a problem" only appeared after delivery. The one state
// a buyer actually loses a parcel in - shipped, never arriving - offered nothing.
//
// The ask is a message to the seller. The case behind it is the gate's to allow, and a
// not-received case is refused while the carrier holds the parcel, so the click is the ask
// and not a claim. That is why the reasons offered in this state are the ones a buyer can
// know without the parcel in their hands: "damaged" and "not as described" describe a parcel
// they have opened, and a case opened on one of them freezes the seller's money for a delay
// the seller does not control.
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

const DAY = 24 * 60 * 60 * 1000;
const order = (over: Record<string, any> = {}) => ({
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  paymentMethod: "Credit Card",
  status: "Paid",
  deliveryStatus: "Shipped",
  total: 200,
  items: [],
  createdAt: new Date(Date.now() - 20 * DAY).toISOString(),
  ...over,
});

const answer = (orderRow: Record<string, any>, help: Record<string, any> = {}) => {
  getMock.mockImplementation((url: string) =>
    String(url).includes("help-request")
      ? Promise.resolve({
          data: { helpRequest: null, openCase: null, canOpenCase: false, closesAt: null, refundLimitAt: null, ...help },
        })
      : Promise.resolve({ data: { order: orderRow } }),
  );
};

afterEach(cleanup);

// The label depends on the state: "There's a problem" presumes one, and on a parcel that
// has shipped the buyer's question is where it is. Both are the same control.
const problemButton = () =>
  screen.queryByRole("button", { name: /there's a problem|it hasn't arrived/i });
const cancelButton = () => screen.queryByRole("button", { name: /cancel order/i });

describe("a parcel that has shipped", () => {
  it("offers the problem button, which is the only control left once cancel is gone", async () => {
    answer(order({ deliveryStatus: "Shipped" }));
    render(<OrderPage />);

    await waitFor(() => expect(problemButton()).toBeTruthy());
    // Cancel is the reason this matters: it is refused from the moment the parcel moves,
    // so before this the buyer had nothing to press on a shipped order.
    expect(cancelButton()).toBeNull();
  });

  it("offers it while the parcel is out for delivery too", async () => {
    answer(order({ deliveryStatus: "Out for Delivery" }));
    render(<OrderPage />);

    await waitFor(() => expect(problemButton()).toBeTruthy());
  });

  it("offers only the reasons a buyer can know without the parcel in hand", async () => {
    answer(order({ deliveryStatus: "Shipped" }));
    render(<OrderPage />);

    await waitFor(() => expect(problemButton()).toBeTruthy());
    fireEvent.click(problemButton() as HTMLElement);

    const select = (await screen.findByLabelText(/what went wrong/i)) as HTMLSelectElement;
    const values = Array.from(select.options).map((option) => option.value).filter(Boolean);
    // The claim this state is about, and the one that describes anything at all.
    expect(values).toEqual(["not_received", "other"]);
  });

  it("says why the list is shorter, instead of leaving it reading as an omission", async () => {
    answer(order({ deliveryStatus: "Shipped" }));
    render(<OrderPage />);

    await waitFor(() => expect(problemButton()).toBeTruthy());
    fireEvent.click(problemButton() as HTMLElement);

    await screen.findByLabelText(/what went wrong/i);
    expect(
      screen.getByText('Damage and "not as described" open once the parcel arrives.'),
    ).toBeTruthy();
    cleanup();

    // And not once the goods are in hand, where the list carries both and the sentence
    // would describe a limit that is not there.
    answer(order({ deliveryStatus: "Delivered" }));
    render(<OrderPage />);
    await waitFor(() => expect(problemButton()).toBeTruthy());
    fireEvent.click(problemButton() as HTMLElement);
    await screen.findByLabelText(/what went wrong/i);
    expect(
      screen.queryByText('Damage and "not as described" open once the parcel arrives.'),
    ).toBeNull();
  });

  it("names the control for what the buyer is asking, and only then", async () => {
    answer(order({ deliveryStatus: "Shipped" }));
    render(<OrderPage />);

    await waitFor(() => expect(screen.getByRole("button", { name: "It hasn't arrived" })).toBeTruthy());
    expect(screen.queryByRole("button", { name: /there's a problem/i })).toBeNull();
    cleanup();

    // A delivered parcel has arrived, so the same control says what it is for there.
    answer(order({ deliveryStatus: "Delivered" }));
    render(<OrderPage />);
    await waitFor(() => expect(screen.getByRole("button", { name: /there's a problem/i })).toBeTruthy());
    expect(screen.queryByRole("button", { name: "It hasn't arrived" })).toBeNull();
  });

  it("keeps all four reasons once the parcel is in the buyer's hands", async () => {
    answer(order({ deliveryStatus: "Delivered" }));
    render(<OrderPage />);

    await waitFor(() => expect(problemButton()).toBeTruthy());
    fireEvent.click(problemButton() as HTMLElement);

    const select = (await screen.findByLabelText(/what went wrong/i)) as HTMLSelectElement;
    const values = Array.from(select.options).map((option) => option.value).filter(Boolean);
    expect(values).toEqual(["not_received", "damaged", "not_as_described", "other"]);
  });

  it("leaves a paid, unshipped order with cancel and no problem button", async () => {
    // The state the button must stay out of: cancel is the remedy before the parcel moves,
    // and offering both invites a buyer to open a case they could have cancelled.
    answer(order({ deliveryStatus: "Ordered" }));
    render(<OrderPage />);

    await waitFor(() => expect(cancelButton()).toBeTruthy());
    expect(problemButton()).toBeNull();
  });
});
