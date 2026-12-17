/**
 * @jest-environment jsdom
 */
// The shop page on the two ways a read can fail, rendered rather than classified.
//
// `shop-load-failure.ts` decides which answer is about the shop and which is about the
// service, and the limiter spec pins the sentence a 429 gets. Neither of those renders a
// page: the claim that a shopper sees two different things - a busy shop they can retry,
// and a shop that is not there - was true only by reading the component. These two cases
// drive the real page and read each frame, so the two arms are shown to differ on the
// screen and not only in the classifier.
//
// A refusal that rendered as absence is the failure this pins: a shopper told a live shop
// was deleted has no reason to come back, and the sentence for a rate limit says the
// opposite - that nothing has been removed and to try again.
import { render, screen, cleanup } from "@testing-library/react";

const get = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: unknown[]) => get(...args) },
}));

import Page from "apps/user-ui/src/app/(routes)/shop/[id]/page";

// The shape axios rejects with: the status the page classifies on lives under `response`.
const refused = (status: number) => Object.assign(new Error(`Request failed with status code ${status}`), {
  response: { status },
});

const renderShop = async (id: string) => {
  // The page is a server component: an async function that returns the element for this
  // request. Calling it is what the framework does, so the case reads the same element the
  // shopper's request renders - the failure branches are plain markup, which is why this
  // needs no request context around it.
  const element = await Page({ params: Promise.resolve({ id }) });
  return render(element as React.ReactElement);
};

afterEach(() => {
  cleanup();
  get.mockReset();
});

it("renders a busy page, not a missing one, when the limiter refuses the read", async () => {
  get.mockRejectedValueOnce(refused(429));
  await renderShop("nile-crafts");

  expect(screen.getByText("This shop could not be loaded")).toBeTruthy();
  // The busy sentence, which is the one a shopper can act on.
  expect(screen.getByText("This shop is busy right now, try again in a moment.")).toBeTruthy();
  expect(screen.getByText("Try again")).toBeTruthy();
  // And nothing that says the shop is gone.
  expect(screen.queryByText("Shop Not Found")).toBeNull();
  expect(screen.queryByText("No shop with this address exists.")).toBeNull();
});

it("renders the not-found page when the service says there is no such shop", async () => {
  get.mockRejectedValueOnce(refused(404));
  await renderShop("no-such-shop-here");

  expect(screen.getByText("Shop Not Found")).toBeTruthy();
  expect(screen.getByText("No shop with this address exists.")).toBeTruthy();
  // No retry panel, and nothing that says the shop is still there.
  expect(screen.queryByText("This shop could not be loaded")).toBeNull();
  expect(screen.queryByText("This shop is busy right now, try again in a moment.")).toBeNull();
});
