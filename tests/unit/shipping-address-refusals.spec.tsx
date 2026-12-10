/**
 * @jest-environment jsdom
 */
// Row 1475, on the buyer's address book: three of its four writes had no error path.
//
// The mutations for edit, delete and set-default had an onSuccess and nothing else,
// so a refusal from the server was a click that did nothing: the modal stayed exactly
// as it was and the card said nothing at all. The reachable refusals are the server's
// own sentences - "Address not found or unauthorized" (404), "Nothing to update." and
// the input refusals (400), "Invalid address ID format" (400) - plus the address
// limiter's 429.
//
// What is asserted here is what the buyer sees, on the rendered component with the
// request stubbed to refuse: the server's sentence, in the modal for an edit and on
// the card that was acted on for delete and set-default, with the card's own id so one
// card's refusal cannot print on another. Where there is no answer to repeat - the
// request never reached the server - the surface says so in its own words instead of
// inventing one. And a 429 is left alone: the shared interceptor already says the
// request was not sent, so the card adds nothing.
//
// The add path's surface arrives with the 1115 cut and is not touched here; this spec
// covers the three this cut owns.
import { render, screen, cleanup, waitFor, within, fireEvent, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() },
}));

import axiosInstance from "apps/user-ui/src/utils/axiosInstance";
import ShippingAddressSection from "../../apps/user-ui/src/shared/components/shippingAddress/index";

const http = axiosInstance as any;

const addresses = [
  {
    id: "a1",
    label: "Home",
    name: "Nour Hassan",
    phone: "+201000000000",
    street: "1 Nile St",
    city: "Cairo",
    state: "Cairo",
    zip: "11111",
    country: "Egypt",
    isDefault: true,
  },
  {
    id: "a2",
    label: "Work",
    name: "Nour Hassan",
    phone: "+201000000001",
    street: "2 Tahrir St",
    city: "Cairo",
    state: "Cairo",
    zip: "22222",
    country: "Egypt",
    isDefault: false,
  },
];

const refusal = (status: number, message: string) => ({
  response: { status, data: { success: false, message } },
});

const mount = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ShippingAddressSection />
    </QueryClientProvider>,
  );
};

// The card whose street line this is, found by walking up until the element carries
// the card's action row.
const cardFor = (street: string) => {
  let el: HTMLElement | null = screen.getByText(street);
  while (el && el.querySelectorAll("button").length < 3) el = el.parentElement;
  if (!el) throw new Error(`no card around ${street}`);
  return el;
};

// The card's action row, in the order it is drawn: set-default, edit, delete. The two
// icon buttons carry no accessible name today, which is its own row and not this one.
const actionsOf = (street: string) => {
  const buttons = within(cardFor(street)).getAllByRole("button");
  return { setDefault: buttons[0], edit: buttons[1], delete: buttons[2] };
};

beforeEach(() => {
  http.get.mockResolvedValue({ data: { success: true, addresses } });
});

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("says the server's sentence when an edit is refused, and keeps the modal open", async () => {
  http.put.mockRejectedValue(refusal(404, "Address not found or unauthorized"));
  mount();
  await screen.findByText("1 Nile St");

  fireEvent.click(actionsOf("1 Nile St").edit);
  await screen.findByText("Edit Address");
  fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(/Address not found or unauthorized/);
  // Still in the modal, with the buyer's changes in it: a refused edit is not a
  // closed form and not a reset one.
  expect(screen.getByText("Edit Address")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Save Changes" })).toBeTruthy();
  // And not on the card behind it.
  expect(cardFor("1 Nile St").contains(alert)).toBe(false);
});

it("says the server's sentence when a delete is refused, on that card", async () => {
  http.delete.mockRejectedValue(refusal(404, "Address not found or unauthorized"));
  mount();
  await screen.findByText("2 Tahrir St");

  fireEvent.click(actionsOf("2 Tahrir St").delete);

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(/Address not found or unauthorized/);
  // On the card it was pressed on, and only there: the other card is untouched.
  expect(cardFor("2 Tahrir St").contains(alert)).toBe(true);
  expect(cardFor("1 Nile St").contains(alert)).toBe(false);
  // The address is still listed, because the delete did not happen.
  expect(screen.getByText("2 Tahrir St")).toBeTruthy();
});

it("says the server's sentence when set-default is refused, on that card", async () => {
  http.put.mockRejectedValue(refusal(400, "Invalid address ID format"));
  mount();
  await screen.findByText("2 Tahrir St");

  fireEvent.click(actionsOf("2 Tahrir St").setDefault);

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(/Invalid address ID format/);
  expect(cardFor("2 Tahrir St").contains(alert)).toBe(true);
  expect(cardFor("1 Nile St").contains(alert)).toBe(false);
  // The other card's button still says what it said: no default was set.
  expect(within(cardFor("2 Tahrir St")).getByText("Set as Default")).toBeTruthy();
});

it("says its own sentence when there was no answer to repeat", async () => {
  // No response at all: the request never reached the server, or the answer was lost.
  http.delete.mockRejectedValue({ message: "Network Error" });
  mount();
  await screen.findByText("1 Nile St");

  fireEvent.click(actionsOf("1 Nile St").delete);

  const alert = await screen.findByRole("alert");
  // It must not claim the delete did not happen: it does not know that.
  expect(alert.textContent).toMatch(/could not reach the server/);
  expect(alert.textContent).toMatch(/may already be deleted/);
  expect(cardFor("1 Nile St").contains(alert)).toBe(true);
});

it("leaves a rate-limit refusal to the toast and adds nothing to the card", async () => {
  http.delete.mockRejectedValue(
    refusal(429, "Too many address changes. Please wait a minute and try again."),
  );
  mount();
  await screen.findByText("1 Nile St");

  fireEvent.click(actionsOf("1 Nile St").delete);

  // Give the rejection its turn: the point is that nothing appears.
  await waitFor(() => expect(http.delete).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(screen.queryByRole("alert")).toBeNull();
});

// A refusal that reached the server is not a server the screen could not reach. The
// fallback used to be one string for both, so a 500 with an empty body - and a 401 -
// printed "We could not reach the server" over a server that had just answered.
it("says the server refused the delete when the answer carries no sentence", async () => {
  http.delete.mockRejectedValue({ response: { status: 500, data: {} } });
  mount();
  await screen.findByText("1 Nile St");

  fireEvent.click(actionsOf("1 Nile St").delete);

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(/refused the delete/);
  expect(alert.textContent).not.toMatch(/could not reach the server/);
  // The reload advice belongs to the case where the connection really dropped, so it
  // is not printed over a server that answered.
  expect(alert.textContent).not.toMatch(/reload the page/);
});

it("tells a buyer whose session ended that it ended, and offers the way back in", async () => {
  // A 401 is the one answer that says what happened to the session. Reloading cannot
  // fix it - the page comes back the same and the next press fails the same way - so
  // the card must not advise a reload, and must offer the sign-in instead.
  http.delete.mockRejectedValue({ response: { status: 401, data: {} } });
  mount();
  await screen.findByText("1 Nile St");

  fireEvent.click(actionsOf("1 Nile St").delete);

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(/session has ended/);
  expect(alert.textContent).not.toMatch(/could not reach the server/);
  expect(alert.textContent).not.toMatch(/reload the page/);
  expect(within(alert).getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe("/login");
});

it("treats a 403 as a refusal the server made, not as a session that ended", async () => {
  http.delete.mockRejectedValue({ response: { status: 403, data: {} } });
  mount();
  await screen.findByText("1 Nile St");

  fireEvent.click(actionsOf("1 Nile St").delete);

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(/refused the delete/);
  expect(alert.textContent).not.toMatch(/could not reach the server/);
  expect(alert.textContent).not.toMatch(/session has ended/);
});

// The client retries a 5xx, so the last writer used to win across cards: a slow retry
// of a delete on one card landed after a delete on another and took the single slot,
// leaving the card whose refusal carried a real sentence with nothing printed.
it("keeps each card's refusal in its own slot when a slow answer lands last", async () => {
  const slow: any = {};
  const fast: any = {};
  slow.promise = new Promise((_res, rej) => (slow.reject = rej));
  fast.promise = new Promise((_res, rej) => (fast.reject = rej));
  http.delete.mockImplementation((url: string) => (url.includes("a1") ? slow.promise : fast.promise));

  mount();
  await screen.findByText("1 Nile St");

  fireEvent.click(actionsOf("1 Nile St").delete);
  fireEvent.click(actionsOf("2 Tahrir St").delete);

  fast.reject(refusal(404, "Address not found or unauthorized"));
  await waitFor(() =>
    expect(cardFor("2 Tahrir St").textContent).toMatch(/Address not found or unauthorized/),
  );

  slow.reject({ response: { status: 500, data: {} } });
  await waitFor(() => expect(cardFor("1 Nile St").textContent).toMatch(/refused the delete/));

  // Both cards say their own thing: the late answer wrote its own slot and no other.
  expect(cardFor("2 Tahrir St").textContent).toMatch(/Address not found or unauthorized/);
  expect(cardFor("2 Tahrir St").textContent).not.toMatch(/refused the delete/);
});

// And a success on one card must not clear another card's message, which the single
// slot did on every successful write.
it("does not let one card's success clear another card's refusal", async () => {
  const failing: any = {};
  const succeeding: any = {};
  failing.promise = new Promise((_res, rej) => (failing.reject = rej));
  succeeding.promise = new Promise((res) => (succeeding.resolve = res));
  http.delete.mockImplementation((url: string) =>
    url.includes("a2") ? failing.promise : succeeding.promise,
  );

  mount();
  await screen.findByText("2 Tahrir St");

  fireEvent.click(actionsOf("2 Tahrir St").delete);
  failing.reject(refusal(404, "Address not found or unauthorized"));
  await waitFor(() =>
    expect(cardFor("2 Tahrir St").textContent).toMatch(/Address not found or unauthorized/),
  );

  fireEvent.click(actionsOf("1 Nile St").delete);
  succeeding.resolve({ data: { success: true } });
  await waitFor(() => expect(http.delete).toHaveBeenCalledTimes(2));
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(cardFor("2 Tahrir St").textContent).toMatch(/Address not found or unauthorized/);
});

// The counter was per card, so one action on a card could silence another's refusal:
// press delete, press set-default, and the delete's answer arrives holding a sequence
// the later press had already outdated - dropped, though it answers its own question.
// Two actions on one card, answered out of order, both refusals true.
it("still says the delete was refused when the card's set-default is pressed afterwards", async () => {
  const del: any = {};
  del.promise = new Promise((_res, rej) => (del.reject = rej));
  http.delete.mockImplementation(() => del.promise);
  http.put.mockResolvedValue({ data: { success: true } });

  mount();
  await screen.findByText("2 Tahrir St");

  fireEvent.click(actionsOf("2 Tahrir St").delete);
  fireEvent.click(actionsOf("2 Tahrir St").setDefault);

  await waitFor(() => expect(http.put).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 0));

  del.reject(refusal(404, "Address not found or unauthorized"));
  await waitFor(() =>
    expect(cardFor("2 Tahrir St").textContent).toMatch(/Address not found or unauthorized/),
  );
  // And the set-default's success did not retract it.
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(cardFor("2 Tahrir St").textContent).toMatch(/Address not found or unauthorized/);
});

// Two presses of the same action on one card, answered out of order: the later press is
// the one the buyer is waiting on, so an earlier press's answer landing last must not
// print over it. Without the guard - or with the counter pinned to a constant - the
// stale answer wins and the card shows a sentence about a press the buyer has moved on
// from.
it("keeps the later delete's sentence when an earlier press answers last", async () => {
  const first: any = {};
  const second: any = {};
  first.promise = new Promise((_res, rej) => (first.reject = rej));
  second.promise = new Promise((_res, rej) => (second.reject = rej));
  let call = 0;
  http.delete.mockImplementation(() => (call++ === 0 ? first.promise : second.promise));

  mount();
  await screen.findByText("2 Tahrir St");

  fireEvent.click(actionsOf("2 Tahrir St").delete);
  fireEvent.click(actionsOf("2 Tahrir St").delete);
  await waitFor(() => expect(http.delete).toHaveBeenCalledTimes(2));

  second.reject(refusal(400, "Invalid address ID format"));
  await waitFor(() =>
    expect(cardFor("2 Tahrir St").textContent).toMatch(/Invalid address ID format/),
  );

  // The stale answer lands and is dropped: settle a turn so a write, if one happened,
  // would have reached the DOM before the card is read.
  await act(async () => {
    first.reject(refusal(404, "Address not found or unauthorized"));
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  expect(cardFor("2 Tahrir St").textContent).toMatch(/Invalid address ID format/);
  expect(cardFor("2 Tahrir St").textContent).not.toMatch(/Address not found or unauthorized/);
});

it("keeps the later set-default's sentence when an earlier press answers last", async () => {
  const first: any = {};
  const second: any = {};
  first.promise = new Promise((_res, rej) => (first.reject = rej));
  second.promise = new Promise((_res, rej) => (second.reject = rej));
  let call = 0;
  http.put.mockImplementation(() => (call++ === 0 ? first.promise : second.promise));

  mount();
  await screen.findByText("2 Tahrir St");

  fireEvent.click(actionsOf("2 Tahrir St").setDefault);
  fireEvent.click(actionsOf("2 Tahrir St").setDefault);
  await waitFor(() => expect(http.put).toHaveBeenCalledTimes(2));

  second.reject(refusal(400, "Invalid address ID format"));
  await waitFor(() =>
    expect(cardFor("2 Tahrir St").textContent).toMatch(/Invalid address ID format/),
  );

  // The stale answer lands and is dropped: settle a turn so a write, if one happened,
  // would have reached the DOM before the card is read.
  await act(async () => {
    first.reject(refusal(404, "Address not found or unauthorized"));
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  expect(cardFor("2 Tahrir St").textContent).toMatch(/Invalid address ID format/);
  expect(cardFor("2 Tahrir St").textContent).not.toMatch(/Address not found or unauthorized/);
});

// And the reverse: a set-default that succeeds is no answer to a delete the server
// refused. Its success clears the card's slot only when the message in it is its own.
it("does not let a set-default success retract a refused delete on the same card", async () => {
  http.delete.mockRejectedValue(refusal(404, "Address not found or unauthorized"));
  http.put.mockResolvedValue({ data: { success: true } });

  mount();
  await screen.findByText("2 Tahrir St");

  fireEvent.click(actionsOf("2 Tahrir St").delete);
  await waitFor(() =>
    expect(cardFor("2 Tahrir St").textContent).toMatch(/Address not found or unauthorized/),
  );

  fireEvent.click(actionsOf("2 Tahrir St").setDefault);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  expect(cardFor("2 Tahrir St").textContent).toMatch(/Address not found or unauthorized/);
});

