/**
 * @jest-environment jsdom
 */
// The panel tells a seller to retry. For one refusal that is a false promise: a balance whose
// figures could not be read fails the same way until the rows are repaired, so "Try again in a
// moment" asks for the one action that cannot work. The panel is shared with genuinely transient
// failures, so the branch is per code rather than per screen - and these cases pin both sides of
// it, because a fix that removes the retry for everything would be the same mistake pointing the
// other way.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/withdrawals",
}));
jest.mock("react-hot-toast", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import React from "react";
import { render, waitFor, cleanup, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";
import { RECORD_UNREADABLE_MESSAGE } from "@packages/error-handler/unreadable-record";

const http = axiosInstance as any;

const refuse = (status: number, body: Record<string, unknown>) => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.reject({ response: { status, data: body, headers: {} } });
    }
    return Promise.resolve({ data: { destinations: [], withdrawals: [] } });
  });
};

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)),
  );
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

// The ledger's own sentence, copied from `WalletFiguresUnreadable` in
// packages/utils/seller-ledger.ts rather than composed here. This is the arm the panel got wrong: a
// stub that stops after "could not be read, so we cannot price a withdrawal" is a sentence the panel
// is never sent, and the real one carries the dead end and the way out in the same breath.
const BALANCE_UNREADABLE_SENTENCE =
  "Part of your balance could not be read, so we cannot price a withdrawal. Trying again will not " +
  "clear it: a record behind this balance has to be repaired, so please contact support.";

it("offers support rather than a retry when the balance could not be priced", async () => {
  refuse(409, {
    status: "error",
    message: BALANCE_UNREADABLE_SENTENCE,
    code: "WALLET_FIGURES_UNREADABLE",
  });

  const { container } = renderPage();

  await waitFor(() =>
    expect(screen.getByText(/Part of your balance could not be read/)).toBeTruthy(),
  );
  // The promise the cut exists to remove: retrying cannot clear this.
  expect(screen.queryByText(/Try again in a moment\./)).toBeNull();
  expect(screen.queryByText(/^Try again$/)).toBeNull();
  // The words say what to do. There is no control, because seller-ui has no support route:
  // `/contact` is user-ui's, so a link here would be a 404 dressed as a way out. The assertion is
  // that no anchor is rendered at all, rather than that some href string matches - a href check
  // passes just as well when the destination does not exist, which is the mistake this case made
  // in its first form.
  //
  // Each fact once, which is what this arm is about: the ledger's sentence already names what could
  // not be read, the dead end and support, so the line under it - which said the last two again in
  // different words - is gone. Counted rather than matched, because the defect was a count.
  const words = document.body.textContent ?? "";
  expect((words.match(/contact support/gi) ?? []).length).toBe(1);
  expect((words.match(/will not clear/gi) ?? []).length).toBe(1);
  expect(screen.queryByText(/^Waiting will not clear this\./)).toBeNull();
  // The whole render, not a subtree: the early return draws only this panel, so any anchor here
  // is one the panel put on the screen.
  expect(container.querySelectorAll("a[href]").length).toBe(0);
});

it("keeps the instruction when a dead end's own sentence carries only what could not be read", async () => {
  // The other side of the gate, and the reason it is the facts rather than the constant: a refusal
  // that names its fault and stops there still has to be told what to do about it. This is the
  // balance's code with a sentence that says none of the rest.
  refuse(409, {
    status: "error",
    message: "Part of your balance could not be read, so we cannot price a withdrawal.",
    code: "WALLET_FIGURES_UNREADABLE",
  });

  renderPage();

  await waitFor(() =>
    expect(screen.getByText(/Part of your balance could not be read/)).toBeTruthy(),
  );
  // Pinned whole rather than by its opening words. This case exists to keep the sentence that says
  // support is the way out, and a match on its opening stays green when " You can also try again
  // later." is appended after "priced." - the advice the panel exists to remove.
  expect(
    screen.getByText(
      /^Waiting will not clear this\. Contact support and tell them your balance could not be priced\.$/,
    ),
  ).toBeTruthy();
  // Said once, not twice: the body above it carries neither fact.
  const words = document.body.textContent ?? "";
  expect((words.match(/contact support/gi) ?? []).length).toBe(1);
  expect((words.match(/will not clear/gi) ?? []).length).toBe(1);
});

it("keeps the retry for a failure that a retry can clear", async () => {
  refuse(503, { status: "error", message: "We could not load your withdrawals just now." });

  renderPage();

  await waitFor(() => expect(screen.getByText(/^Try again$/)).toBeTruthy());
  expect(screen.getByText(/Try again in a moment\./)).toBeTruthy();
  expect(screen.queryByText(/Waiting will not clear this/)).toBeNull();
});

it("does not treat a code it has never seen as a dead end", async () => {
  // Per-code, not per-status and not "any error with a code": an unknown code is a transient
  // failure until someone says otherwise.
  refuse(409, {
    status: "error",
    message: "Something changed underneath this request.",
    code: "SOME_FUTURE_CODE",
  });

  renderPage();

  await waitFor(() => expect(screen.getByText(/^Try again$/)).toBeTruthy());
  expect(screen.queryByText(/Waiting will not clear this/)).toBeNull();
});

it("treats a corrupt row the same way, because retrying it cannot work either", async () => {
  // The shared middleware's Prisma P2023 branch: a stored value the client cannot convert. The same
  // reasoning as the balance guard - the data is broken, so the retry is the one action that cannot
  // succeed - and the sentence the seller reads is the middleware's, not this panel's.
  // The middleware answers this branch 500, because a corrupt row is our fault rather than the
  // caller's. The panel's decision is on the code, not the status, which is the point of the case.
  refuse(500, {
    status: "error",
    message:
      RECORD_UNREADABLE_MESSAGE,
    code: "RECORD_UNREADABLE",
  });

  renderPage();

  await waitFor(() =>
    expect(screen.getByText(/Something on our side could not be read/)).toBeTruthy(),
  );
  expect(screen.queryByText(/Try again in a moment\./)).toBeNull();
  expect(screen.queryByText(/^Try again$/)).toBeNull();
  // The reason must not name the balance here: a corrupt row can come from any of the three reads
  // on this page, and the balance may have been read perfectly well.
  expect(screen.queryByText(/your balance could not be priced/)).toBeNull();
  // Each fact once. The body is the middleware's own sentence, which already says the retry will
  // not clear it and that support is the way out, so the dead-end line that repeated both is gone.
  // Asserting the count rather than the words: the next rewording of either sentence should not
  // red this for the wrong reason.
  const words = document.body.textContent ?? "";
  expect((words.match(/contact support/gi) ?? []).length).toBe(1);
  expect((words.match(/will not clear/gi) ?? []).length).toBe(1);
});
it("prints the package's sentence when a dead end arrives with no sentence of its own", async () => {
  // The two dead-end codes both send a message today, so this is the arm that would go quiet if one
  // ever stopped: the panel substitutes a default for a missing message, and gating on that default
  // would print "We could not load your withdrawals just now." beside "Waiting will not clear this",
  // which tells the seller the failure was a load rather than a row we cannot read. The gate is the
  // server's silence, not an empty string.
  refuse(500, { status: "error", code: "RECORD_UNREADABLE" });

  renderPage();

  await waitFor(() =>
    expect(screen.getByText(/Something on our side could not be read/)).toBeTruthy(),
  );
  expect(screen.queryByText(/We could not load your withdrawals just now\./)).toBeNull();
  // And the substituted sentence is the whole instruction: no second line repeating it.
  const words = document.body.textContent ?? "";
  expect((words.match(/contact support/gi) ?? []).length).toBe(1);
  expect((words.match(/will not clear/gi) ?? []).length).toBe(1);
});

it("keeps a dead end's own sentence rather than replacing it with the package's", async () => {
  // The other arm: a code that does have something to say keeps saying it. A constant that printed
  // for every dead end would be the two-sentences mistake pointing the other way.
  refuse(409, {
    status: "error",
    message: "Part of your balance could not be read, so we cannot price a withdrawal.",
    code: "WALLET_FIGURES_UNREADABLE",
  });

  renderPage();

  await waitFor(() =>
    expect(screen.getByText(/Part of your balance could not be read/)).toBeTruthy(),
  );
  expect(screen.queryByText(/We cannot confirm what changed on your account/)).toBeNull();
  // A refusal that spoke is not also told what the panel could not send: the paragraph is for a
  // failure the server did not describe, and this one it did.
  expect(screen.queryByText(/These are the figures the server could not send/)).toBeNull();
});
it("prints the figures paragraph only for a refusal that carried no sentence of the server's own", async () => {
  // No code and no message: the server did not describe this failure, so the panel says what it can
  // and no more - the figures it could not send, which is not the same as there being nothing in
  // them. This is the arm the old `code === null` gate also reached, and the arm a gate on "no code"
  // would wrongly extend to a body that did answer in words.
  refuse(500, { status: "error" });

  renderPage();

  await waitFor(() =>
    expect(screen.getByText(/These are the figures the server could not send/)).toBeTruthy(),
  );
  // And no sentence of this file's own above it: the headline and the paragraph already say it.
  expect(screen.queryByText(/Nothing was loaded, so no figure is shown here\./)).toBeNull();
});
it("does not claim the figures were never sent when a server answered in words with no code", async () => {
  // The distinction the paragraph is gated on: this body carries a sentence and no code. A server
  // answered, so the paragraph - which says these are the figures the server could not send - would
  // be false. `code === null` let it through; the server's own silence does not. The sentence is
  // deliberately the same wording as this file's default, because the point is where it came from.
  refuse(500, { status: "error", message: "The withdrawals service is restarting." });

  renderPage();

  await waitFor(() =>
    expect(screen.getByText(/The withdrawals service is restarting\./)).toBeTruthy(),
  );
  expect(screen.queryByText(/These are the figures the server could not send/)).toBeNull();
});
it("prints the figures paragraph for a read that failed with no answer to read at all", async () => {
  // The third state, and the one the panel builds itself: a read is in error and nothing came back
  // from it, so `readRefusalOf` has no error to read and the page's own refusal object is used. That
  // object's `hasOwnMessage` is the question this case pins - it decides whether a read that never
  // reached a server prints "These are the figures the server could not send".
  //
  // False, deliberately. The field asks whether the server sent a sentence of its own, and in this
  // state nothing came back at all, so it did not: the sentence printed is this file's default. The
  // paragraph then prints, and it is true of this state for the same reason it is true of a body
  // with no words - no figures were sent, and a reader who sees none must not read that as there
  // being nothing in them. Setting it true would quiet the paragraph by claiming the server spoke.
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) return Promise.reject(undefined);
    return Promise.resolve({ data: { destinations: [], withdrawals: [] } });
  });

  renderPage();

  await waitFor(() =>
    expect(screen.getByText(/These are the figures the server could not send/)).toBeTruthy(),
  );
  expect(screen.queryByText(/Nothing was loaded, so no figure is shown here\./)).toBeNull();
  // Not a dead end: nothing here says the failure cannot be retried, because nothing was read that
  // would say so. The control stays live and the sentence beside it is the retry, not the dead end.
  expect(screen.queryByText(/Waiting will not clear this/)).toBeNull();
  expect(screen.getByText(/^Try again$/)).toBeTruthy();
  // And the package's sentence is not printed for it: that sentence is for a row we could not read,
  // and this state does not establish that anything was read at all.
  expect(screen.queryByText(/We cannot confirm what changed on your account/)).toBeNull();
});

it("shows a refusal the server already sent without waiting out the retries", async () => {
  // Every case above renders with `retry: false`, which is why the delay never showed up here: the
  // page's own queries carried no policy, so in the app react-query's three retries held the panel
  // back for the 16-20 seconds the live drive measured while the sentence sat in hand. This one
  // renders with the client's defaults, so a page that retries an answered refusal takes seconds
  // and reds the 1.5s budget below.
  refuse(409, {
    status: "error",
    code: "WALLET_FIGURES_UNREADABLE",
    message: "The figures behind this page could not be read, so nothing is shown.",
  });

  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <WithdrawalsPage />
    </QueryClientProvider>,
  );

  await waitFor(
    () => expect(screen.getByText(/The figures behind this page could not be read/)).toBeTruthy(),
    { timeout: 1500 },
  );
});
