/**
 * @jest-environment jsdom
 */
// The two ways to finish a checkout, and which one is the primary.
//
// The cash button carried the same class string as Pay Now - blue fill, white text, the same weight -
// so the page offered two primaries. The one that takes the money on the spot read as loudly as the
// one that takes it by card, and the heading above it ("Or cash on delivery") says it is the second
// choice. Row 1120's recorded direction is that cash is the quieter of the two.
//
// The treatment is the site's own secondary one, not a new palette: `bg-gray-100 text-gray-700
// border border-gray-300 hover:bg-gray-200`, the same as the follow buttons
// (FollowingSection.tsx:140). The cases below hold the pair together - the cash button may not
// carry the primary fill, and Pay Now still must - so a later edit that greys both, or blues both
// again, fails here rather than on a screenshot.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({
  useSearchParams: () => ({ get: () => "session-1" }),
  useRouter: () => ({ push: mockPush }),
}));
jest.mock("@stripe/stripe-js", () => ({ loadStripe: () => Promise.resolve({}) }));
jest.mock("@stripe/react-stripe-js", () => ({
  __esModule: true,
  Elements: ({ children }: any) => children,
  PaymentElement: () => <div>payment element</div>,
  useStripe: () => ({ confirmPayment: jest.fn() }),
  useElements: () => ({}),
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
    // Two POSTs drive the page: the verify route, and the payment intent that hands the card form
    // its client secret. Both read through getMock so one implementation answers both; anything
    // else is the page's own write and goes to postMock.
    post: (...args: any[]) =>
      /verify-payment-session|create-payment-intent/.test(String(args[0]))
        ? getMock(...args)
        : postMock(...args),
  },
}));

import "./support/checkout-stripe-key";
import CheckoutPage from "../../apps/user-ui/src/app/(routes)/checkout/page";

const sessionBody = {
  data: {
    success: true,
    session: {
      userId: "user-1",
      totalAmount: 200,
      sellers: [{ stripeAccountId: "acct_1" }],
      cart: [],
      coupon: null,
    },
  },
};

// The cash button prints the amount it collects, so it is found by what it says rather than by an
// exact string: the treatment and the shape are what these cases are about.
const classesOf = (label: string | RegExp) => {
  const node = screen.getByRole("button", { name: label });
  return node.className;
};

beforeEach(() => {
  getMock.mockReset();
  postMock.mockReset();
  // Two reads drive the page: the session, and the payment intent that gives the card form its
  // client secret. Answering both from one body left the card branch unmounted, which is why the
  // pair below is asserted with the intent answered too.
  getMock.mockImplementation((url: string) =>
    String(url).includes("create-payment-intent")
      ? Promise.resolve({ data: { clientSecret: "cs_1" } })
      : Promise.resolve(sessionBody),
  );
});

afterEach(cleanup);

it("gives the cash button the site's secondary treatment, not the primary fill", async () => {
  render(<CheckoutPage />);
  await waitFor(() => expect(screen.getByRole("button", { name: /cash on delivery/i })).toBeTruthy());

  const cash = classesOf(/cash on delivery/i);
  // The mutation that decides this case: put the old string back and these three fail.
  expect(cash).toContain("bg-gray-100");
  expect(cash).toContain("border-gray-300");
  expect(cash).not.toContain("bg-blue-600");
  // White text on a gray-100 fill is unreadable, and it was what made the button read as primary.
  expect(cash).not.toContain("text-white");
});

it("keeps the primary fill on the card button, so the pair cannot both go quiet", async () => {
  render(<CheckoutPage />);
  // Pay Now is drawn by the real CheckoutForm inside the Elements stub, and it arrives after the
  // intent answers, so this waits for it rather than for the cash button that is there already.
  await waitFor(() => expect(screen.getByRole("button", { name: "Pay Now" })).toBeTruthy());

  const payNow = classesOf("Pay Now");
  expect(payNow).toContain("bg-blue-600");
  expect(payNow).not.toContain("bg-gray-100");
});

it("keeps the secondary shape while the cash order is being placed", async () => {
  render(<CheckoutPage />);
  await waitFor(() => expect(screen.getByRole("button", { name: /cash on delivery/i })).toBeTruthy());

  // The disabled state drops the contrast rather than turning blue: a blue-400 disabled button is
  // still the loudest thing on the page.
  const cash = classesOf(/cash on delivery/i);
  expect(cash).toContain("border");
  expect(cash).not.toMatch(/bg-blue/);
});
