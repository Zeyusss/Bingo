/**
 * @jest-environment jsdom
 */
// Which sentence a buyer is shown when the card payment cannot start.
//
// The page used to take its own copy for any 5xx, so a route that answered 500 with a code and a
// sentence - RECORD_UNREADABLE says retrying will not clear it and to contact support - had that
// sentence thrown away and replaced with an invitation to retry the thing the code exists to stop.
// The work landed and its effect never reached anyone.
//
// These cases assert WHICH sentence was chosen rather than either sentence's text: the server's
// message is on screen and the page's retry offer is not, or the reverse. A rewording of either
// copy must not red a case for the wrong reason, so the page's own line is never asserted - the
// retry control that only exists on the transient path is the witness instead.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({
  useSearchParams: () => ({ get: () => "session-1" }),
  useRouter: () => ({ push: mockPush }),
}));
jest.mock("@stripe/stripe-js", () => ({ loadStripe: () => Promise.resolve({}) }));
jest.mock("@stripe/react-stripe-js", () => ({ __esModule: true, Elements: ({ children }: any) => children }));
jest.mock("apps/user-ui/src/shared/components/checkout/checkoutForm", () => ({
  __esModule: true,
  default: () => <div>card form</div>,
}));
jest.mock("apps/user-ui/src/shared/components/checkout/orderSummary", () => ({
  __esModule: true,
  default: () => <div>order summary</div>,
}));

const getMock = jest.fn();
const postMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => getMock(...args),
    post: (...args: any[]) =>
      String(args[0]).includes("verify-payment-session") ? getMock(...args) : postMock(...args),
  },
}));

import "./support/checkout-stripe-key";
import CheckoutPage from "../../apps/user-ui/src/app/(routes)/checkout/page";

const sessionBody = {
  data: {
    session: {
      totalAmount: 200,
      sellers: [{ stripeAccountId: "acct_1" }],
      cart: [],
      coupon: null,
    },
  },
};

// The sentence a coded refusal carries. Deliberately not one of the page's own lines, so finding
// it on screen can only mean the server's sentence was chosen.
const SERVER_SENTENCE = "This seller's verification record cannot be read, so a card payment cannot start. Contact support and they will correct it; trying again will not clear this.";

afterEach(cleanup);

beforeEach(() => {
  mockPush.mockClear();
  postMock.mockClear();
  getMock.mockResolvedValue(sessionBody);
});

it("shows the server's sentence for a 500 that carries a code, and offers no retry", async () => {
  postMock.mockRejectedValue({
    response: { status: 500, data: { status: "error", code: "RECORD_UNREADABLE", message: SERVER_SENTENCE } },
  });

  render(<CheckoutPage />);

  await waitFor(() => expect(screen.getByText(SERVER_SENTENCE)).toBeTruthy());
  // The witness for "the page's copy was not chosen": the retry control only exists on the
  // transient path, and a coded refusal is not transient.
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
});

it("still shows the page's own copy for a 500 with no code, and offers the retry", async () => {
  // The uncoded 5xx may genuinely be transient - the error middleware's "Internal Server Error"
  // is not a sentence for a buyer - so this path keeps the page copy and the retry, unchanged.
  postMock.mockRejectedValue({
    response: { status: 500, data: { status: "error", message: "Internal Server Error" } },
  });

  render(<CheckoutPage />);

  await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy());
  expect(screen.queryByText(/Internal Server Error/)).toBeNull();
});

it("keeps a 4xx refusal exactly as it was", async () => {
  const refusal = "This seller cannot receive card payments yet. Please choose cash on delivery.";
  postMock.mockRejectedValue({
    response: { status: 400, data: { status: "error", code: "seller_no_payouts", message: refusal } },
  });

  render(<CheckoutPage />);

  await waitFor(() => expect(screen.getByText(refusal)).toBeTruthy());
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
});

it("shows the server's sentence for a coded 500 on the session read too, with no retry and no retry tail", async () => {
  // The second site: the session and client secret read. Same distinction, same witness.
  // Every read fails here: the point is which sentence the session read's own catch chooses, and
  // the page makes more than one read on mount.
  getMock.mockRejectedValue({
    response: { status: 500, data: { status: "error", code: "RECORD_UNREADABLE", message: SERVER_SENTENCE } },
  });

  render(<CheckoutPage />);

  // The failure screen renders the sentence inside a paragraph, so this matches on the sentence
  // inside the element's text rather than on the element's whole text.
  const paragraph = await waitFor(() => {
    const found = screen.getByText(new RegExp(SERVER_SENTENCE.slice(0, 40)));
    expect(found).toBeTruthy();
    return found;
  });
  // Nothing appended: the paragraph holds the server's sentence and no more. The page's own copy
  // carries a "go back and try checking out again" tail, and under a sentence that has just refused
  // a retry that tail contradicts it - so the assertion is that the element's text ends where the
  // sentence ends, not that any particular words are missing.
  expect(paragraph.textContent?.trim()).toBe(SERVER_SENTENCE);
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
});

it("keeps the retry and the page's own copy when the session read fails uncoded", async () => {
  // The transient arm, unchanged: an uncoded 5xx may be a blip, the retry is the right advice,
  // and the page's copy is what the buyer reads.
  getMock.mockRejectedValue({
    response: { status: 500, data: { status: "error", message: "Internal Server Error" } },
  });

  render(<CheckoutPage />);

  await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy());
  expect(screen.queryByText(/Internal Server Error/)).toBeNull();
});
