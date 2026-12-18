/**
 * @jest-environment jsdom
 */
// The two facts the payout-destination response has carried since the retirement landed and the
// withdrawals screen never printed: whether a rail can receive money at all, and when its money
// is final.
//
// The endpoint sends `capability` and `settlement` on every row and a `rails` list beside them.
// The page declared neither field, filtered its options on `row.id` alone, and so offered a
// retired rail as a normal choice: a seller whose saved destination was Stripe Connect picked it,
// typed an amount, and only then met a 409. This renders the page against the endpoint's own
// shape and checks that the state decides the options, that the retirement is said where the
// seller lands, and that the window is shown with the source it was read from.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/withdrawals",
}));

jest.mock("react-hot-toast", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

import React from "react";
import { render, waitFor, cleanup, screen, fireEvent, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage, { destinationNameOf } from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

// The sentence the endpoint sends for a retired rail, copied from
// packages/utils/seller-payout-retired.ts rather than paraphrased: the screen must print the
// server's words, so a test that accepted its own would pass while the real one changed.
const RETIRED_SENTENCE =
  "Stripe isn't available for seller payouts here, so this account can't receive your money. " +
  "If you have a balance waiting on it, a person has to move that money for you - contact " +
  "support. Choose another destination to get paid.";

const stripeRow = {
  id: "dest-stripe",
  type: "stripe_connect",
  masked: "•••• 4242",
  holderName: "Zeyad Ali",
  verifiedStatus: "verified",
  capability: { state: "unsupported", payable: false, reason: RETIRED_SENTENCE },
  settlement: { known: false, label: RETIRED_SENTENCE },
};

const payoneerRow = {
  id: "dest-payoneer",
  type: "payoneer",
  masked: "•••• 8891",
  holderName: "Zeyad Ali",
  verifiedStatus: "verified",
  capability: {
    state: "needs_account",
    payable: false,
    reason: "We do not have a Payoneer payout programme yet, so this cannot be paid.",
  },
  settlement: { known: true, promise: { kind: "working_days", days: 3, label: "Arrives within 3 business days" } },
};

const vodafoneRow = {
  id: "dest-vodafone",
  type: "vodafone",
  masked: "•••• 4750",
  holderName: "Zeyad Ali",
  verifiedStatus: "verified",
  capability: { state: "live", payable: true, reason: null },
  settlement: { known: true, promise: { kind: "instant", label: "Arrives immediately" } },
  // What is left of the caps on this number, which the destinations endpoint sends with every
  // row: the wallet's per-day and per-month ceilings minus what has been sent against them. The
  // screen computes its ceiling from these, and a wallet rail with neither field reads as nothing
  // left - so a fixture without them is a destination that cannot be asked for at all.
  remainingTodayMinor: 6000000,
  remainingThisMonthMinor: 20000000,
};

// The names the page prints, built from the page's own table rather than typed here. The row is
// found by its label, the control by "Archive " plus that label, and the confirmation by the same
// pair again - one value each, so a reworded rail name does not red a case about which row a
// control belongs to. Typing them is what pinned "Stripe" in four places.
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const stripeName = `${destinationNameOf(stripeRow.type)} · ${stripeRow.masked}`;
const stripeRowLabel = new RegExp(escapeRegExp(stripeName));
const stripeTrigger = `Archive ${stripeName}`;
// The panel's own sentence begins with the trigger and goes on to say what archiving does not do,
// so this one is a pattern over the same value rather than an exact string.
const stripeConfirmation = new RegExp(escapeRegExp(stripeTrigger));

const handTransferRow = {
  id: "dest-manual",
  type: "manual_bank_transfer",
  masked: "•••• 3310",
  holderName: "Zeyad Ali",
  verifiedStatus: "verified",
  capability: { state: "live", payable: true, reason: null },
  settlement: {
    known: false,
    label:
      "A person sends this transfer by hand and records the reference, so no window is promised for it.",
  },
};

const serve = (destinations: any[]) => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          wallet: {
            currency: "EGP",
            withdrawalsOpen: true,
            availableMinor: 45000,
            owedMinor: 0,
            pendingRequestMinor: 0,
          },
        },
      });
    }
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({ data: { success: true, destinations, rails: [], coolingMinutes: 1440 } });
    }
    return Promise.resolve({ data: { success: true, withdrawals: [] } });
  });
};

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)),
  );
};

const optionText = () =>
  Array.from(document.querySelectorAll("option"))
    .map((option) => String(option.textContent ?? "").replace(/\s+/g, " ").trim())
    .join(" | ");

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("does not offer a retired destination as a choice, and says at the top that it is retired", async () => {
  serve([stripeRow, vodafoneRow]);

  renderPage();

  await waitFor(() => expect(screen.getByText(/A payout destination you saved is retired/)).toBeTruthy());
  // The reason, in the endpoint's words, on the page rather than behind a submit.
  expect(screen.getByText(RETIRED_SENTENCE)).toBeTruthy();
  // The row is still named, so the seller can see which destination it is.
  expect(screen.getByText(stripeRowLabel, { selector: "p" })).toBeTruthy();
  // And it is not in the select: the only option is the rail that can actually be paid.
  await waitFor(() => expect(optionText()).toContain(destinationNameOf(vodafoneRow.type)));
  expect(optionText()).not.toMatch(/stripe/i);
});

it("offers the archive control on the retired row itself, and names that row in the confirmation", async () => {
  // The control beside the picker is bound to the selected row, and a retired rail is never an
  // option in the picker - so before this the amber block named a destination the seller could
  // not remove, and a retired row stayed in their view for good. Archiving is the act that takes
  // it out: the route writes archivedAt and keeps the row.
  serve([stripeRow, vodafoneRow]);

  renderPage();

  await waitFor(() => expect(screen.getByText(/A payout destination you saved is retired/)).toBeTruthy());
  const retiredRow = screen.getByText(stripeRowLabel, { selector: "p" }).closest("li");
  expect(retiredRow).toBeTruthy();


  // The control is inside the retired row, not only beside the picker: the picker's own control
  // is there too, for the live destination it has selected.
  const control = within(retiredRow as HTMLElement).getByRole("button", { name: stripeTrigger });
  expect(screen.getAllByRole("button", { name: /^archive /i }).length).toBe(2);

  // Two archive controls can be on this page at once and they archive different rails. A bare
  // "Archive this destination" on both read the same while doing different things, and there is
  // no unarchive route - so each one names the rail it stops.
  const names = screen
    .getAllByRole("button", { name: /^archive /i })
    .map((node) => (node.textContent ?? "").trim());
  expect(names).toContain(stripeTrigger);
  expect(names.some((name) => name.includes(destinationNameOf(vodafoneRow.type)))).toBe(true);
  expect(new Set(names).size).toBe(names.length);

  fireEvent.click(control);
  // The same two-step panel, and it names the rail and the last four it is about to stop.
  // Scoped to the paragraph: the commit button now carries the same string as the heading, so a
  // text match alone would find two elements and pin neither.
  await waitFor(() =>
    expect(within(retiredRow as HTMLElement).getByText(stripeConfirmation, { selector: "p" })).toBeTruthy(),
  );

  // And the control that commits names the rail too, so the two archive controls on the page are
  // still distinct with this panel open - which is the state where a shared "Archive it" was
  // measured on two panels at once. One panel open, one trigger: two controls, two names.
  const openNames = screen
    .getAllByRole("button", { name: /^archive /i })
    .map((node) => (node.textContent ?? "").trim());
  expect(openNames).toHaveLength(2);
  // The commit names the rail without the mask, because the full label wrapped the row at 390.
  expect(openNames).toContain(`Archive ${destinationNameOf(stripeRow.type)}`);
  expect(new Set(openNames).size).toBe(openNames.length);
});

it("shows the window of the chosen destination, and the source the window was read from", async () => {
  serve([payoneerRow]);

  renderPage();

  await waitFor(() => expect(screen.getByText("Arrives within 3 business days")).toBeTruthy());
  // The citation, not a paraphrase: the same string SETTLEMENT_WINDOW_SOURCE_BY_TYPE carries.
  const source = screen.getByText(/^Source:/);
  expect(source.textContent).toContain("payoneer.custhelp.com/app/answers/detail/a_id/33930");
});

it("moves the window with the selection, and prints no source for a rail that carries none", async () => {
  serve([payoneerRow, vodafoneRow]);

  renderPage();

  await waitFor(() => expect(screen.getByText("Arrives within 3 business days")).toBeTruthy());
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "dest-vodafone" } });
  await waitFor(() => expect(screen.getByText("Arrives immediately")).toBeTruthy());
  // The seven Paymob channels state their windows in seller-withdrawal.ts without a citation in
  // the source table, so nothing is printed rather than a source invented for them.
  expect(screen.queryByText(/^Source:/)).toBeNull();
});

it("prints the reason a rail publishes no window instead of leaving the line empty", async () => {
  serve([handTransferRow]);

  renderPage();

  await waitFor(() =>
    expect(
      screen.getByText(
        "A person sends this transfer by hand and records the reference, so no window is promised for it.",
      ),
    ).toBeTruthy(),
  );
  expect(screen.queryByText(/^Source:/)).toBeNull();
});

it("keeps a rail we have no account on in the list, and says it cannot be paid yet", async () => {
  serve([payoneerRow, vodafoneRow]);

  renderPage();

  // Offered, because the address is kept for the day the rail opens - not hidden like the
  // retired one, and not dressed as ready either.
  await waitFor(() => expect(optionText()).toContain("Payoneer"));
  // The option names the destination; the state is the line under the field. It was a suffix
  // on the option until the half-width column ellipsised it mid-word at 1024 and 1440, so the
  // pin moved to the sentence that can wrap. What this case is about - the rail stays in the
  // list and the screen says it cannot be paid yet - is asserted on that sentence below.
  expect(optionText()).not.toContain("cannot be paid yet");
  expect(screen.queryByText(/A payout destination you saved is retired/)).toBeNull();
  // The reason the endpoint gives, and the way out of it, before an amount is typed.
  const reason = screen.getByText(/We do not have a Payoneer payout programme yet/);
  expect(reason.textContent).toContain(
    "Choose a destination that can be paid today, or wait until this one opens.",
  );
  // The window and its source are still shown: the seller can read what will happen once it is
  // set up, and the citation is not gated on the rail being payable.
  expect(screen.getByText("Arrives within 3 business days")).toBeTruthy();
  expect(screen.getByText(/^Source:/).textContent).toContain("payoneer.custhelp.com");
  // And the request cannot be sent from it, even with an amount typed: the refusal is not
  // something the seller discovers at submit.
  fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "100" } });
  const button = screen.getByRole("button", { name: /Request withdrawal/ }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
});

it("says no saved destination can be paid when none of them can", async () => {
  serve([payoneerRow]);

  renderPage();

  await waitFor(() =>
    expect(screen.getByText(/None of your saved destinations can be paid yet/)).toBeTruthy(),
  );
  expect(screen.queryByText(/Choose a destination that can be paid today/)).toBeNull();
});

it("leaves the request open when a destination that can be paid is chosen", async () => {
  serve([payoneerRow, vodafoneRow]);

  renderPage();

  await waitFor(() => expect(optionText()).toContain(destinationNameOf(vodafoneRow.type)));
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "dest-vodafone" } });
  await waitFor(() => expect(screen.getByText("Arrives immediately")).toBeTruthy());
  // The needs-account reason is gone with the selection, and the request is only held by the
  // amount now, which is the form's own business.
  expect(screen.queryByText(/We do not have a Payoneer payout programme/)).toBeNull();
  fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "100" } });
  const button = screen.getByRole("button", { name: /Request withdrawal/ }) as HTMLButtonElement;
  expect(button.disabled).toBe(false);
});

it("offers nothing to choose when every saved destination is retired", async () => {
  serve([stripeRow]);

  renderPage();

  await waitFor(() => expect(screen.getByText(/A payout destination you saved is retired/)).toBeTruthy());
  // "Add a payout destination first" would be false: there is one, and the reason is above.
  expect(optionText()).toContain("No destination can receive money");
  expect(optionText()).not.toContain("Add a payout destination first");
  // And no account is described, because none is chosen: the unchecked-account sentence used to
  // print over an empty select, asserting an account the seller does not have.
  expect(screen.queryByText(/has not been checked yet/)).toBeNull();
});

// The sentence the last-destination confirmation carries is about what is left after the write, so
// it belongs to the list the server sent, not to anything this page counts. Two live rows in the
// payload: archiving the selected one leaves the other, and the sentence would be false. One live
// row: it is the last, and the seller reads it before the click.
it("says the seller is down to their last destination only when the server's list has one left", async () => {
  const vodafoneName = `${destinationNameOf(vodafoneRow.type)} · ${vodafoneRow.masked}`;
  const handName = `${destinationNameOf(handTransferRow.type)} · ${handTransferRow.masked}`;

  serve([vodafoneRow, handTransferRow]);
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: `Archive ${vodafoneName}` }));
  expect(screen.queryByText(/no other payout destination/)).toBeNull();
  // The confirmation is open, so the absence is about the sentence and not about the panel.
  expect(screen.getByText(new RegExp(`Archive ${escapeRegExp(vodafoneName)}\\?`))).toBeTruthy();

  cleanup();
  serve([vodafoneRow]);
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: `Archive ${vodafoneName}` }));
  expect(
    screen.getByText(
      "You have no other payout destination, so after this none can receive your money until you add one.",
    ),
  ).toBeTruthy();
  expect(screen.queryByText(`Archive ${handName}`)).toBeNull();
});

// The shape the reviewer drove on #2085: one payable rail and one that is saved but cannot receive
// money yet. The picker in front of the seller lists two destinations, so the sentence that says
// they have no other one is false about their own account - and it points them at adding a third
// instead of finishing the one they have.
it("points at the destination they already have when the other one cannot be paid yet", async () => {
  const vodafoneName = `${destinationNameOf(vodafoneRow.type)} · ${vodafoneRow.masked}`;
  const payoneerName = `${destinationNameOf(payoneerRow.type)} · ${payoneerRow.masked}`;

  serve([vodafoneRow, payoneerRow]);
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: `Archive ${vodafoneName}` }));

  expect(
    screen.getByText(
      "You have no other payout destination that can receive money yet, so after this none can until that one is ready to use.",
    ),
  ).toBeTruthy();
  // The other form is the one that would be false here, and it is not on screen.
  expect(
    screen.queryByText(
      "You have no other payout destination, so after this none can receive your money until you add one.",
    ),
  ).toBeNull();
  // The destination it points at is on the page, which is what makes the sentence true.
  expect(optionText()).toContain(payoneerName.split(" · ")[0]);
});

// The cooling shape takes the same sentence. A seller with one working rail and one inside its
// cooling window, archiving the working one, used to hear nothing at all and then find at
// withdrawal time that the only rail left could not pay them yet - which is the absence-reads-as-
// fine defect in the one place a seller cannot undo.
it("takes the same form for a destination that is cooling, not just one waiting on its account", async () => {
  const vodafoneName = `${destinationNameOf(vodafoneRow.type)} · ${vodafoneRow.masked}`;
  const coolingRow = {
    ...handTransferRow,
    id: "dest-cooling",
    masked: "•••• 7777",
    capability: { state: "live", payable: true, reason: null },
    payableAfter: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
  };

  serve([vodafoneRow, coolingRow]);
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: `Archive ${vodafoneName}` }));

  expect(
    screen.getByText(
      "You have no other payout destination that can receive money yet, so after this none can until that one is ready to use.",
    ),
  ).toBeTruthy();
  expect(
    screen.queryByText(
      "You have no other payout destination, so after this none can receive your money until you add one.",
    ),
  ).toBeNull();
});

// A retired row leaves the seller's view once it is archived.
//
// The retired block shows a rail the seller can never be paid on again, and the archive control on
// that row is the only thing that takes it out of their sight. Nothing proved the row actually
// went: the control's own spec stops at the DELETE, and the panel's spec stops at the callback. If
// the re-read did not drop the row - or the block read a list the archive does not touch - the
// seller would archive a dead rail and keep looking at it, with the control gone or offering the
// same act again.
it("takes the archived retired row out of the seller's view", async () => {
  let served = [stripeRow, vodafoneRow];
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          wallet: { currency: "EGP", withdrawalsOpen: true, availableMinor: 45000, owedMinor: 0, pendingRequestMinor: 0 },
        },
      });
    }
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({ data: { success: true, destinations: served, rails: [], coolingMinutes: 1440 } });
    }
    return Promise.resolve({ data: { success: true, withdrawals: [] } });
  });
  http.delete.mockImplementation(() => {
    // The route archives rather than deletes, and the list filters archived rows out - so what the
    // seller's next read returns is the list without this row.
    served = served.filter((row) => row.id !== stripeRow.id);
    return Promise.resolve({ data: { success: true } });
  });

  renderPage();
  await waitFor(() => expect(screen.getByText(/A payout destination you saved is retired/)).toBeTruthy());
  fireEvent.click(screen.getByRole("button", { name: `Archive ${stripeName}` }));
  fireEvent.click(screen.getByRole("button", { name: `Archive ${destinationNameOf(stripeRow.type)}` }));

  await waitFor(() => expect(screen.queryByText(/A payout destination you saved is retired/)).toBeNull());
  expect(screen.queryByText(stripeRowLabel)).toBeNull();
  // The live row is untouched, which is the control: the block went because the row went, not
  // because the page dropped every destination.
  expect(optionText()).toContain(destinationNameOf(vodafoneRow.type));
});
