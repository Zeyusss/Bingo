/**
 * @jest-environment jsdom
 */
// Row 2873: the recent-orders card prints the headline's label and drops its sentence. For an
// ordinary row that is right - the label is the whole answer - but for a row whose label came
// from the record rather than from a live state ("Ordered" off an order with no history), the
// bare word reads as the first step of a progress the record cannot show.
//
// The arm is named by the payload's `recordStep` field, which the same reader that builds the
// label and sentence sets. The first version of this cut compared the served sentence against
// this bundle's copy of it instead, and that arm went quiet the moment the two deployments
// disagreed on a word - no error, just the pre-fix screen back. The case below that serves a
// recordStep headline with a sentence this bundle has never seen is the one that catches it,
// and it can only catch it because the fixture writes the server's words rather than importing
// the client's constant.
import { render, screen, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const ordersGet = jest.fn();
const instanceGet = jest.fn();

jest.mock("axios", () => ({
  __esModule: true,
  default: { get: (...a: any[]) => ordersGet(...a), post: jest.fn(), put: jest.fn() },
}));
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...a: any[]) => instanceGet(...a), post: jest.fn(), put: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("apps/user-ui/src/hooks/useRequiredAuth", () => ({
  __esModule: true,
  default: () => ({ user: { id: "user-1", name: "Zeyad", email: "z@example.com" }, isLoading: false }),
}));
jest.mock("apps/user-ui/src/store", () => ({
  useStore: Object.assign(() => ({}), { getState: () => ({ clearSessionData: jest.fn() }) }),
}));
jest.mock("apps/user-ui/src/shared/components/profile/ProfilePictureUpload", () => ({ __esModule: true, default: () => <div /> }));
jest.mock("apps/user-ui/src/shared/components/profile/FollowingSection", () => ({ __esModule: true, default: () => <div /> }));
jest.mock("apps/user-ui/src/shared/components/shippingAddress", () => ({ __esModule: true, default: () => <div /> }));
jest.mock("apps/user-ui/src/shared/components/change-password", () => ({ __esModule: true, default: () => <div /> }));
jest.mock("apps/user-ui/src/shared/components/cards/quick-action.card", () => ({ __esModule: true, default: () => <div /> }));

import { LEGACY_RECORD_SENTENCE, orderHeadlineForScreen, recordStepHeadline } from "@packages/utils/order-headline";
import ProfilePage from "../../apps/user-ui/src/app/(routes)/profile/page";

afterEach(cleanup);

const serve = (orders: any[]) => {
  ordersGet.mockImplementation(async () => ({ data: { orders } }));
  instanceGet.mockImplementation(async (url: string) =>
    String(url).includes("get-user-orders")
      ? { data: { orders } }
      : { data: { notifications: [], meta: { totalNotifications: 0, unreadCount: 0, totalPages: 0, currentPage: 1 } } },
  );
};

const order = (extra: any = {}) => ({
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  status: "Paid",
  deliveryStatus: "Ordered",
  paymentMethod: "Credit Card",
  total: 120,
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
  ...extra,
});

const renderPage = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ProfilePage />
    </QueryClientProvider>,
  );

it("the reader marks a record-step headline with its own field", () => {
  // The field the card keys on has to come from the reader, or the card has nothing but the text.
  expect(recordStepHeadline("Ordered")?.recordStep).toBe(true);
});

it("marks the field on the plain no-log arm as well as on the composite one", () => {
  // The two ways a row with no fold state reaches the record step: the tail of
  // orderHeadlineForScreen, and the disputed arm above. Both have to carry the field.
  const tail = orderHeadlineForScreen(
    null,
    { total: 80, refundStatus: null, refundedMinor: null, refundSettledMinor: null, paymentMethod: "card" } as any,
    {},
    { deliveryStatus: "Shipped" },
  );
  expect(tail.sentence).toBe(LEGACY_RECORD_SENTENCE);
  expect(tail.recordStep).toBe(true);
});

it("prints the served sentence under the chip when the payload says it is a record step", async () => {
  serve([order({ orderHeadline: { label: "Ordered", sentence: LEGACY_RECORD_SENTENCE, buyerUpdate: false, recordStep: true } })]);
  renderPage();

  const chip = await screen.findByTestId("recent-order-status");
  expect(chip.textContent).toBe("Ordered");
  expect(screen.getByTestId("recent-order-record-step").textContent).toBe(LEGACY_RECORD_SENTENCE);
});

it("prints the served sentence even when this bundle has never seen its words", async () => {
  // Version skew: a newer service moved a word in the sentence and this bundle still carries the
  // old one. The field is what makes the card speak; the text comparison cannot.
  const servedSentence =
    "This order is from before we started keeping its history, so this is the step its record shows, not its progress.";
  serve([order({ orderHeadline: { label: "Ordered", sentence: servedSentence, buyerUpdate: false, recordStep: true } })]);
  renderPage();

  expect((await screen.findByTestId("recent-order-record-step")).textContent).toBe(servedSentence);
});

it("prints nothing when the payload carries the words but not the field", async () => {
  // The one-deploy cost, written down rather than covered by a fallback. A payload served before
  // the field existed - or by a composite arm that forgot to set it - prints no sentence on this
  // card, even when its words match this bundle's copy of them. A text comparison would print
  // here and be wrong in both directions: a seller's own sentence that happens to match, or the
  // record sentence that stops matching after a copy change.
  serve([order({ orderHeadline: { label: "Ordered", sentence: LEGACY_RECORD_SENTENCE, buyerUpdate: false } })]);
  renderPage();

  expect((await screen.findByTestId("recent-order-status")).textContent).toBe("Ordered");
  expect(screen.queryByTestId("recent-order-record-step")).toBeNull();
});

it("prints the record sentence on a disputed row that has no log", async () => {
  // The composite arm at order-headline.ts: the money outcome speaks, the row has no fold state,
  // and the sentence slot is filled from the row's own delivery column. It serves the record
  // sentence, so it has to carry the field - on the previous cut it printed only because the
  // text fallback covered for it.
  const headline = orderHeadlineForScreen(
    null,
    { total: 80, refundStatus: "disputed", refundedMinor: 0, refundSettledMinor: 0, paymentMethod: "card" } as any,
    {},
    { deliveryStatus: "Shipped" },
  );
  expect(headline.sentence).toBe(LEGACY_RECORD_SENTENCE);
  expect(headline.recordStep).toBe(true);

  serve([order({ deliveryStatus: "Shipped", orderHeadline: headline })]);
  renderPage();

  expect((await screen.findByTestId("recent-order-record-step")).textContent).toBe(LEGACY_RECORD_SENTENCE);
});

it("leaves an ordinary headline's card alone", async () => {
  serve([order({ refundStatus: "refunded", orderHeadline: { label: "Refund issued", sentence: "Refund issued", buyerUpdate: false } })]);
  renderPage();

  const chip = await screen.findByTestId("recent-order-status");
  expect(chip.textContent).toBe("Refund issued");
  expect(screen.queryByTestId("recent-order-record-step")).toBeNull();
});
