/**
 * @jest-environment jsdom
 */
// A dead end on the seller's order page says so, and stops asking for a retry.
//
// The page's case read and its answer both read the server's `message` and nothing else, so a
// refusal that arrived without one printed the same line as a transient failure - and on the answer
// that line is "Try again in a moment", which is the one action a dead end cannot survive: the row
// behind it is what is broken, and the server's own sentence for `RECORD_UNREADABLE` says the
// request may already have gone through.
//
// The withdrawals panel has made this distinction since it was written (`readRefusalOf`, its
// `deadEnd` and `hasOwnMessage` flags). This page did not, and it is the only one of the four money
// screens whose handlers can actually receive either code - the case controller is what emits them.
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import { RECORD_UNREADABLE_MESSAGE } from "@packages/error-handler/unreadable-record";

jest.mock("next/navigation", () => ({
  useParams: () => ({ orderId: "64b7f0f0f0f0f0f0f0f0f0f0", id: "64b7f0f0f0f0f0f0f0f0f0f0" }),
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

const sellerGetMock = jest.fn();
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => sellerGetMock(...args), post: jest.fn(), put: jest.fn() },
}));

import SellerOrderPage, { refusalSentenceOf } from "../../apps/seller-ui/src/app/(routes)/order/[id]/page";

afterEach(() => {
  cleanup();
  sellerGetMock.mockReset();
});

const order = (extra: any = {}) => ({
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  status: "Paid",
  deliveryStatus: "Ordered",
  total: 200,
  discountAmount: 0,
  paymentMethod: "Credit Card",
  createdAt: "2026-12-01T10:00:00Z",
  items: [],
  ...extra,
});

/** The order loads; the case read fails with whatever the caller hands over. */
const withCaseRead = (failure: any) =>
  sellerGetMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) throw failure;
    return { data: { order: order() } };
  });

it("names a dead end that arrived without words, and says a retry will not clear it", async () => {
  withCaseRead({ response: { status: 409, data: { code: "RECORD_UNREADABLE" } } });

  render(<SellerOrderPage />);

  const line = await screen.findByTestId("seller-case-line");
  // Case-insensitive, because the fact now comes only from the package constant, which capitalises
  // it. The old lowercase form existed only in the prefix clause this cut removed - so this line
  // was pinned to the duplication rather than to the sentence.
  expect(line.textContent).toMatch(/retrying will not clear it/i);
  expect(line.textContent).toContain(RECORD_UNREADABLE_MESSAGE);
  // Said once, and that assertion is the one that would have caught the sentence this cut first
  // printed: the prefix carried its own "retrying will not clear it" and the constant carries one
  // too, so the seller read the same fact twice in a row. `toContain` could not see it - both
  // assertions above are satisfied by the constant alone, whatever the prefix says.
  expect(line.textContent?.match(/retrying will not clear it/gi) ?? []).toHaveLength(1);
});

it("does not call an ordinary failed read a dead end", async () => {
  // The same screen, the same sentence, without the code: a transient failure must keep saying the
  // plain line, because a retry is exactly the right answer there.
  withCaseRead({ response: { status: 500, data: {} } });

  render(<SellerOrderPage />);

  const line = await screen.findByTestId("seller-case-line");
  await waitFor(() => expect(line.textContent).toContain("could not read whether there is a case"));
  expect(line.textContent).not.toContain("retrying will not clear it");
  expect(line.textContent).not.toContain(RECORD_UNREADABLE_MESSAGE);
});

it("routes the close-order catch through the shared sentence, not a raw read", async () => {
  // The handler the row is about: a delivered cash order whose cash never came, closed through the
  // card, with the route answering a dead end and no sentence. Before this cut it toasted
  // `err?.response?.data?.message || "Could not close the order. Try again in a moment."` - a retry
  // prompt over a refusal that says the data behind the request is what is broken.
  sellerGetMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) return { data: { case: null } };
    return { data: { order: order({ uncollectedCodClose: { kind: "available" } }) } };
  });
  const postMock = (require("apps/seller-ui/src/utils/axiosInstance").default as any).post as jest.Mock;
  postMock.mockRejectedValue({ response: { status: 409, data: { code: "RECORD_UNREADABLE" } } });

  render(<SellerOrderPage />);

  const reason = await screen.findByLabelText(/why are you closing it/i);
  fireEvent.change(reason, { target: { value: "The courier brought the cash back." } });
  fireEvent.click(screen.getByRole("button", { name: /close this order/i }));

  await waitFor(() => expect(screen.getByText(RECORD_UNREADABLE_MESSAGE)).toBeTruthy());
  expect(screen.queryByText(/Could not close the order\. Try again in a moment\./)).toBeNull();
});

describe("refusalSentenceOf", () => {
  // The decision itself, driven directly: the three answers this page can give, and the one it used
  // to give for all three.
  it("is the shared reading, not a copy of it", () => {
    // The page re-exports the sentence it used to own, because this spec imports it from here. A copy
    // would pass every case below and drift the first time either side changed, which is how five
    // surfaces came to answer a dead end with "Try again in a moment" in the first place.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const shared = require("../../apps/seller-ui/src/utils/refusal").refusalSentenceOf;
    expect(refusalSentenceOf).toBe(shared);
  });

  it("prefers the server's own sentence", () => {
    expect(refusalSentenceOf({ response: { data: { code: "RECORD_UNREADABLE", message: "Repair this row." } } }, "fallback"))
      .toBe("Repair this row.");
  });

  it("prints the dead-end sentence when a dead-end code arrives without one", () => {
    for (const code of ["RECORD_UNREADABLE", "WALLET_FIGURES_UNREADABLE"]) {
      expect(refusalSentenceOf({ response: { data: { code } } }, "Try again in a moment."))
        .toBe(RECORD_UNREADABLE_MESSAGE);
    }
  });

  it("keeps the caller's retry line for everything else", () => {
    expect(refusalSentenceOf({ response: { status: 500, data: {} } }, "Try again in a moment."))
      .toBe("Try again in a moment.");
    expect(refusalSentenceOf({ message: "Network Error" }, "Try again in a moment."))
      .toBe("Try again in a moment.");
  });
});
