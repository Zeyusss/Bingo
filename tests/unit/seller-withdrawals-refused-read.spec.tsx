/**
 * @jest-environment jsdom
 */
// A refused read was rendered as a fact about the seller's money.
//
// Measured on the live stack with the gateway refusing all three reads this page makes
// (RATE_LIMIT_API_MAX=4, real 429s with Retry-After): the page printed "Available balance
// 0.00 EGP", "Nothing of yours is waiting on us.", "Nothing has moved yet...", and a picker
// saying "Add a payout destination first". The server's own sentence appeared nowhere. So a
// seller whose reads were refused was told their wallet is empty - the same lie the em dash
// told more quietly before #1733.
//
// This case pins the two halves of the answer: the page says it could not read, and it prints
// no figure and no empty-state sentence while that is true.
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

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import { UPSTREAM_UNREACHABLE_CODE } from "@packages/utils/http/retry-policy";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

const refused = () =>
  Object.assign(new Error("Request failed with status code 429"), {
    response: {
      status: 429,
      data: { status: "error", message: "API rate limit exceeded. Try again shortly.", code: "rate_limited" },
      headers: { "retry-after": "42" },
    },
  });

const serve = () => {
  http.get.mockImplementation(() => Promise.reject(refused()));
};

const renderPageWithClient = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WithdrawalsPage />
    </QueryClientProvider>,
  );
  return { client };
};

const renderPage = () => {
  renderPageWithClient();
};

afterEach(() => {
  cleanup();
  http.get.mockReset();
});

it("says the figures could not be loaded, in the server's words, and prints no balance", async () => {
  serve();
  renderPage();

  // The state exists and names what happened, with the server's own sentence and its wait.
  await waitFor(() => expect(screen.getByText(/Your withdrawals could not be loaded/)).toBeTruthy());
  expect(screen.getByText(/API rate limit exceeded/)).toBeTruthy();
  expect(screen.getByText(/Try again in 42 seconds/)).toBeTruthy();

  // And nothing on the screen states the seller's money as fact: no zero balance, no empty
  // state, no picker telling them to add a destination they may well have.
  expect(screen.queryByText(/Available balance/)).toBeNull();
  expect(screen.queryByText(/0\.00/)).toBeNull();
  expect(screen.queryByText(/Nothing of yours is waiting on us/)).toBeNull();
  expect(screen.queryByText(/Add a payout destination first/)).toBeNull();
});

it("does not print a zero even when the failure carries no message of its own", async () => {
  http.get.mockImplementation(() => Promise.reject(Object.assign(new Error("Network Error"), { response: undefined })));
  renderPage();

  await waitFor(() => expect(screen.getByText(/Your withdrawals could not be loaded/)).toBeTruthy());
  // No fourth sentence: the headline says the read failed, the paragraph below names the figures the
  // server could not send, and a sentence between them restated one of the two. The clauses here used
  // to name two strings the card cannot print - "Nothing was loaded, so no figure is shown here." was
  // only ever the value of a constant the card renders nowhere, and "We could not load your
  // withdrawals just now." existed only inside a comment - so both passed without being able to fail.
  // These two can: the retry advice is printed once and only once (it was printed twice when #2047
  // shipped), and the waiting arm must not appear on a read that has failed.
  expect(screen.getAllByText(/Try again in a moment\./)).toHaveLength(1);
  expect(screen.queryByText(/Reading your balance/)).toBeNull();
  expect(screen.getByText(/These are the figures the server could not send/)).toBeTruthy();
  expect(screen.queryByText(/Available balance/)).toBeNull();
});

// The wait is a deadline, not a snapshot. Measured on the head before this fix: with
// Retry-After: 2 the page still printed "Try again in 2 seconds" three and a half seconds
// later, naming a wait that had passed, beside a Try again button that was live the whole
// time and refetched all three reads into the same limiter.
const refusalWithHeader = (headers: Record<string, string> | undefined) =>
  Object.assign(new Error("Request failed with status code 429"), {
    response: {
      status: 429,
      data: { status: "error", message: "API rate limit exceeded. Try again shortly.", code: "rate_limited" },
      headers,
    },
  });

it("counts the wait down instead of printing the number it read once", async () => {
  http.get.mockImplementation(() => Promise.reject(refusalWithHeader({ "retry-after": "2" })));
  renderPage();

  await waitFor(() => expect(screen.getByText(/Try again in 2 seconds/)).toBeTruthy());
  // The button cannot extend the window the sentence is asking the seller to wait out.
  expect((screen.getByText("Try again") as HTMLButtonElement).disabled).toBe(true);

  // A second of real time later the sentence has moved, because it is derived from the
  // deadline rather than stored.
  await waitFor(() => expect(screen.getByText(/Try again in 1 second\./)).toBeTruthy(), { timeout: 2500 });
});

it("reads an HTTP-date Retry-After as a deadline rather than losing the wait line", async () => {
  // A proxy is as likely to send a date as a count, and Number() of that date is NaN - which
  // used to make the whole wait line disappear.
  http.get.mockImplementation(() =>
    Promise.reject(refusalWithHeader({ "retry-after": new Date(Date.now() + 9000).toUTCString() })),
  );
  renderPage();

  await waitFor(() => expect(screen.getByText(/Your withdrawals could not be loaded/)).toBeTruthy());
  const line = screen.getByText(/Try again in \d+ seconds?\./).textContent ?? "";
  const named = Number(/\d+/.exec(line)?.[0]);
  expect(named).toBeGreaterThan(0);
  expect(named).toBeLessThanOrEqual(9);
  expect((screen.getByText("Try again") as HTMLButtonElement).disabled).toBe(true);
});

it("prints no number and leaves the control live when the header is missing", async () => {
  http.get.mockImplementation(() => Promise.reject(refusalWithHeader(undefined)));
  renderPage();

  await waitFor(() => expect(screen.getByText(/Try again in a moment\./)).toBeTruthy());
  expect(screen.queryByText(/Try again in \d+ second/)).toBeNull();
  expect((screen.getByText("Try again") as HTMLButtonElement).disabled).toBe(false);
});

it("prints no number when the header cannot be read as a wait at all", async () => {
  http.get.mockImplementation(() => Promise.reject(refusalWithHeader({ "retry-after": "soon-ish" })));
  renderPage();

  await waitFor(() => expect(screen.getByText(/Try again in a moment\./)).toBeTruthy());
  expect((screen.getByText("Try again") as HTMLButtonElement).disabled).toBe(false);
});

// The deadline is a property of the failure, not of the render or of the mount.
// Measured at da7e3de7: "Try again in 30 seconds" became "27 seconds" three seconds later, and
// after an unmount and remount with the same cached error it read "30 seconds" again, because the
// deadline was re-derived from the clock inside the memo.
const renderWith = (client: QueryClient) =>
  render(
    <QueryClientProvider client={client}>
      <WithdrawalsPage />
    </QueryClientProvider>,
  );

it("continues the wait across a remount with the same cached error instead of restarting it", async () => {
  http.get.mockImplementation(() => Promise.reject(refusalWithHeader({ "retry-after": "30" })));
  // One client for both mounts, and a cached error the remount reuses rather than refetching: a
  // refetch would be a new failure with a new wait, which is not what this case is about.
  // retryOnMount false is what keeps the cached error instead of asking again: without it a
  // remount retries a query that is holding an error, which is a new failure with a new wait.
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false, staleTime: Infinity, refetchOnMount: false },
    },
  });

  const first = renderWith(client);
  await waitFor(() => expect(screen.getByText(/Try again in 30 seconds\./)).toBeTruthy());
  first.unmount();

  // A second and a half of real time later, the same failure is on screen with less of its wait
  // left. Without the anchor this prints 30 again.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  renderWith(client);
  await waitFor(() => expect(screen.getByText(/Try again in \d+ seconds?\./)).toBeTruthy());
  const shown = Number(/\d+/.exec(screen.getByText(/Try again in \d+ seconds?\./).textContent ?? "")?.[0]);
  expect(shown).toBeLessThanOrEqual(29);
  expect(shown).toBeGreaterThan(0);
});

it("says \"in a moment\" when the deadline has already passed, rather than rendering nothing", async () => {
  // Date.parse accepts far more than an HTTP-date, and several of the shapes it accepts land in
  // the past. The arm used to render null for those, which is the vanished line again.
  http.get.mockImplementation(() =>
    Promise.reject(refusalWithHeader({ "retry-after": new Date(Date.now() - 60_000).toUTCString() })),
  );
  renderPage();

  await waitFor(() => expect(screen.getByText(/Try again in a moment\./)).toBeTruthy());
  expect(screen.queryByText(/Try again in -?\d+/)).toBeNull();
  expect((screen.getByText("Try again") as HTMLButtonElement).disabled).toBe(false);
});

it("clamps a wait no person would sit through instead of disabling the control for years", async () => {
  // Measured: "Mon, 01 Jan 2035 00:00:00 GMT" rendered "Try again in 253987990 seconds" with the
  // button disabled until 2035.
  http.get.mockImplementation(() =>
    Promise.reject(refusalWithHeader({ "retry-after": "Mon, 01 Jan 2035 00:00:00 GMT" })),
  );
  renderPage();

  await waitFor(() => expect(screen.getByText(/Try again in \d+ seconds?\./)).toBeTruthy());
  const shown = Number(/\d+/.exec(screen.getByText(/Try again in \d+ seconds?\./).textContent ?? "")?.[0]);
  expect(shown).toBeGreaterThan(0);
  expect(shown).toBeLessThanOrEqual(600);
  expect((screen.getByText("Try again") as HTMLButtonElement).disabled).toBe(true);
});

// A read in flight is not an empty state.
//
// Measured at 390 against the built page with one read failing and retrying: for the whole
// retry window the picker's only option read "Add a payout destination first" and the movements
// block read "Nothing has moved yet". Both are claims about the seller's shop, made while the
// read that would settle them had not answered. The balance block above them had the right shape
// all along - a dash while its read is in flight - so these two cases assert the waiting arm and
// the absence of the statement, because the absence is the defect.
const walletAnswered = {
  wallet: { withdrawalsOpen: true, availableMinor: 1250000, currency: "EGP" },
  statement: [],
};

it("says it is reading the movements, and does not say nothing has moved, while the wallet read is in flight", async () => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/wallet")) return new Promise(() => {});
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({ data: { destinations: [], hasArchivedDestinations: false } });
    }
    return Promise.resolve({ data: { withdrawals: [] } });
  });
  renderPage();

  await waitFor(() => expect(screen.getByText(/Reading your money movements/)).toBeTruthy());
  expect(screen.queryByText(/Nothing has moved yet/)).toBeNull();
});

it("says it is checking the destinations, and does not tell the seller to add one, while that read is in flight", async () => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/wallet")) return Promise.resolve({ data: walletAnswered });
    if (url.includes("/payout-destinations")) return new Promise(() => {});
    return Promise.resolve({ data: { withdrawals: [] } });
  });
  renderPage();

  await waitFor(() => expect(screen.getByText(/Checking your payout destinations/)).toBeTruthy());
  expect(screen.queryByText(/Add a payout destination first/)).toBeNull();
});

// The amount line while the wallet read is in flight: it says what it is doing rather than naming a
// state the read has not settled. Measured at master with the wallet delayed, the line printed "You
// can enter an amount once withdrawals open." - a claim that the gate is closed while the read that
// would settle it had not answered - so that is the sentence the absence is about. An earlier
// version of this comment named the balance-unreadable sentence; that sentence only ever existed on
// the branch the arm was first written on, never on master, and a clause naming it could not fail.
it("says it is reading the balance, and does not name a failed read, while the wallet read is in flight", async () => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/wallet")) return new Promise(() => {});
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({ data: { destinations: [], hasArchivedDestinations: false } });
    }
    return Promise.resolve({ data: { withdrawals: [] } });
  });
  renderPage();

  await waitFor(() => expect(screen.getByText(/Reading your balance/)).toBeTruthy());
  expect(screen.queryByText(/You can enter an amount once withdrawals open/)).toBeNull();
});

// A paused query is pending without fetching, and that is the state `isLoading` cannot see:
// isLoading is true only while a fetch is in flight, so a paused query falls through every arm
// that asks it to the empty statement underneath. jsdom never pauses a fetch on its own, so the
// state is forced through react-query's own online manager rather than assumed.
it("says it is reading, and states nothing about the data, when the queries are paused", async () => {
  onlineManager.setOnline(false);
  try {
    http.get.mockImplementation(() => new Promise(() => {}));
    renderPage();

    await waitFor(() => expect(screen.getByText(/Reading your money movements/)).toBeTruthy());
    expect(screen.getByText(/Checking your payout destinations/)).toBeTruthy();
    expect(screen.queryByText(/Nothing has moved yet/)).toBeNull();
    expect(screen.queryByText(/Add a payout destination first/)).toBeNull();
    // The third arm, and the one the cut exists for: "Waiting on us" showed a dash only while
    // fetching, so a paused query fell through to this sentence. Asserting it absent is what makes
    // restoring isLoading on that arm alone red here - without it the pair above passes and the
    // third arm can be dropped by a later edit with nothing to notice.
    expect(screen.queryByText(/Nothing of yours is waiting on us/)).toBeNull();
    // The amount line's own node, which this case used to leave alone on the grounds that its arm
    // was another cut's. The card carries a second dash - the one "Waiting on us" prints - so an
    // assertion over the card's whole text passed on that dash while the amount line's guard was
    // blanked: the clause meant to pin the figure was pinning someone else's arm. It reads the
    // figure's own node now.
    expect(screen.getByTestId("available-balance-figure").textContent).toBe("\u2014");
    // The requests table, the fourth arm that asked isLoading: a paused read has no rows, so it
    // printed the empty-history sentence about a history nobody had read.
    expect(screen.queryByText(/Nothing yet. The first request you send shows up here./)).toBeNull();
    expect(screen.getByText(/Your requests have not been read yet/)).toBeTruthy();
  } finally {
    onlineManager.setOnline(true);
  }
});

// The other half of the same card: a read that HAS answered, whose refetch is now paused. The
// figure is true as of a read that has not been refreshed, which is a different claim from a
// current one, and `walletState` alone cannot tell the two apart - data present wins, so both
// read `settled`. The card has to ask `readStateIsStale`, and this is the case that says so.
it("says a figure is as of the last read when the refetch behind it is paused", async () => {
  http.get.mockImplementation((url: string) =>
    Promise.resolve(
      url.includes("wallet")
        ? { data: { availableMinor: 250000, pendingReleaseMinor: 0 } }
        : { data: { withdrawals: [], destinations: [] } },
    ),
  );
  const { client } = renderPageWithClient();

  await waitFor(() =>
    expect(screen.getByTestId("available-balance-figure").textContent).toContain("2,500.00 EGP"),
  );
  expect(screen.getByTestId("available-balance-figure").textContent).not.toContain("as of");

  // The connection goes away, and the read that would refresh the figure pauses with the figure
  // still on screen.
  onlineManager.setOnline(false);
  try {
    await client.refetchQueries();
    await waitFor(() =>
      expect(screen.getByTestId("available-balance-figure").textContent).toContain("as of the last read"),
    );
  } finally {
    onlineManager.setOnline(true);
  }
});

// The balance card's clause explains the figure by naming the bucket it leaves out, and
// explainAvailable answers `pendingReleaseUnread` when the pending-release amount is absent - which
// it is while the read has not answered. So a paused read was reported as an unreadable one: the
// clause said the amount "could not be read just now" about a read that had not failed. The arm now
// asks the query's status, and the figure above it already carries the dash that says "waiting".
it("does not say the amount could not be read while the wallet read is paused", async () => {
  onlineManager.setOnline(false);
  try {
    http.get.mockImplementation(() => new Promise(() => {}));
    renderPage();

    await waitFor(() => expect(screen.getByTestId("balance-card")).toBeTruthy());
    expect(screen.queryByText(/could not be read just now/)).toBeNull();
    // The figure's own node, not the card's whole text. The card has a second dash - the "Waiting
    // on us" arm prints one while wallet.isPending, which is true for a paused read - so an
    // assertion over the card's textContent passed on a dash that belongs to a different arm.
    // Blanking the figure's own dash left this case green, which is the whole defect: the clause
    // meant to pin the figure could not fail. Pointed at the node, it can.
    expect(screen.getByTestId("available-balance-figure").textContent).toContain("—");
  } finally {
    onlineManager.setOnline(true);
  }
});

// A pin, not a drive, and the body of this cut says the same thing: this case is green the day it
// is written. It does not catch a defect that exists at this head, and nothing in it failed first.
//
// Its subject is the sentence a seller reads about their own money when order-service is gone. The
// gateway is what answers that in the outage the withdrawals row was measured on: a 502 carrying
// its own refusal body, from makeProxyErrorHandler (apps/api-gateway/src/proxy-errors.ts). This spec
// already drove a 429 with a body and a bare network error with no response, so a refusal in words
// and the absence of any answer were both pinned; the gateway's own 502 was not, and it is the one
// the real outage produces. A change that let this body fall through to the empty-state arms would
// print "Nothing has moved yet", "Add a payout destination first" and "You can enter an amount once
// withdrawals open" over a dead service, and this case is what would go red.
//
// What it is not: evidence that the page was ever broken in this shape. It never went red for it,
// so it proves the shape is pinned, not that it was repaired.
it("prints the gateway's own 502 refusal, not an empty state, when order-service cannot be reached", async () => {
  http.get.mockImplementation(() =>
    Promise.reject(
      Object.assign(new Error("Request failed with status code 502"), {
        response: {
          status: 502,
          data: {
            status: "error",
            code: UPSTREAM_UNREACHABLE_CODE,
            message:
              "The server could not be reached. Try again in a moment.",
          },
          headers: {},
        },
      }),
    ),
  );
  renderPage();

  await waitFor(() => expect(screen.getByText(/Your withdrawals could not be loaded/)).toBeTruthy());
  // The gateway's sentence, not one of this file's own: it is the only account of what happened.
  expect(
    screen.getByText(/The server could not be reached\. Try again in a moment\./),
  ).toBeTruthy();
  // And none of the three statements about the seller's account that a failed read cannot support.
  expect(screen.queryByText(/Nothing has moved yet/)).toBeNull();
  expect(screen.queryByText(/Add a payout destination first/)).toBeNull();
  expect(screen.queryByText(/You can enter an amount once withdrawals open/)).toBeNull();
  expect(screen.queryByText(/Available balance/)).toBeNull();
});

// The dash in the balance card stood for three different facts - a read in flight, a read paused
// with nothing behind it, and a read that answered and found nothing - and the card was the one
// block on the page that named none of them, leaving the reader to infer the state from the
// neighbours that do. The frame this row was filed from is the paused one: "Available balance" and
// a bare dash, with "Reading your money movements…" and "Checking your payout destinations…" in the
// blocks around it.
it("names the state under the dash when the wallet read is paused, rather than leaving it to the neighbours", async () => {
  onlineManager.setOnline(false);
  try {
    http.get.mockImplementation(() => new Promise(() => {}));
    renderPage();

    await waitFor(() => expect(screen.getByText(/Your balance has not been read yet/)).toBeTruthy());
    // The dash stays, because it says there is no number; the line under it says which kind of none.
    expect(screen.getByTestId("available-balance-figure").textContent).toBe("\u2014");
    // A paused read is not a settled absence, so the sentence for one must not print beside it.
    expect(screen.queryByText(/Nothing is available to withdraw/)).toBeNull();
  } finally {
    onlineManager.setOnline(true);
  }
});

// The other arm of the same line: a read that ANSWERED and carried no figure. The card used to
// print "Nothing is available to withdraw." here, on the reasoning that an answer with no figure is
// a settled absence. That reading is reversed, and the reason is in the field: `availableMinor`
// absent becomes `Number(undefined)`, which is NaN, so the sentence was drawn from a number nobody
// sent - a statement about the seller's money made from the absence of a field. The absence is a
// fact about the READ, and the card now says that. "Nothing is available to withdraw." belongs to a
// settled zero, which is a figure the card can print, and the zero control below keeps it out of
// this arm.
//
// The fixture hands the wallet endpoint a payload with no `availableMinor` at all - not a zero, and
// not a missing field replaced by one, because a zero passes under either guard and would prove
// nothing about this arm.
it("says the balance could not be read when the wallet answer carries no figure, and does not say nothing is available", async () => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/wallet")) return Promise.resolve({ data: {} });
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({ data: { destinations: [], hasArchivedDestinations: false } });
    }
    return Promise.resolve({ data: { withdrawals: [] } });
  });
  renderPage();

  await waitFor(() => expect(screen.getByText(/Your balance could not be read/)).toBeTruthy());
  // No figure, and no claim about the balance: this is the arm that used to make one.
  expect(screen.getByTestId("available-balance-figure").textContent).toBe("\u2014");
  expect(screen.queryByText(/Nothing is available to withdraw/)).toBeNull();
  // And not the words of either read-state arm, which are about a read that has not happened.
  expect(screen.queryByText(/Your balance has not been read yet/)).toBeNull();
  expect(screen.queryByText(/Your balance is still being read/)).toBeNull();
});

// The control: a wallet answer that DOES carry a zero is a settled absence, and the card prints the
// figure. This case exists so the arm above cannot be satisfied by moving every figureless answer
// into one bucket: a zero must still print, and must not borrow the could-not-read line.
it("still prints a settled zero as a figure, and does not say the balance could not be read", async () => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/wallet")) return Promise.resolve({ data: { availableMinor: 0 } });
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({ data: { destinations: [], hasArchivedDestinations: false } });
    }
    return Promise.resolve({ data: { withdrawals: [] } });
  });
  renderPage();

  await waitFor(() => expect(screen.getByTestId("available-balance-figure").textContent).toContain("0.00"));
  expect(screen.queryByText(/Your balance could not be read/)).toBeNull();
});
