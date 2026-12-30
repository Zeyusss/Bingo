/**
 * @jest-environment jsdom
 */
// The buyer's order page when reporting a problem (row 504, extended by row 831).
//
// The report entry point used to post the delivery stamp straight away and then
// leave the screen alone whatever came back, so a refusal looked like nothing
// had happened and invited another click. Row 831 folded the help request into
// the same entry point: the ask is written first, the stamp second, and the page
// has to stay honest about which of the two it knows landed.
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
const postMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: (...args: any[]) => postMock(...args) },
}));

import { toast } from "react-hot-toast";
import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

// Delivered, cash on delivery, no case open: the state that offers both buttons.
const deliveredCodOrder = () => ({
  id: ORDER_ID,
  status: "Pending",
  // The channel the writers store now: the page reads it through the shared test, so this is the
  // value a real cash order carries.
  paymentMethod: "cod",
  deliveryStatus: "Delivered",
  total: 80,
  orderSupport: { action: "report" },
  items: [],
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
});

const REPORT_BUTTON = /problem/i;
const HELP_PATH = "/help-request/";
// The cash order page also reads its case row, which is not an order read: counting
// it as one made a refetch assertion pass before the refetch happened.
const CASE_PATH = "/cases/";

// The page reads the ask on mount as well as the order, so the mock answers by
// path: counting every get as a refetch would count that legitimate read.
const orderReads: any[] = [];
const queueOrderReads = (...orders: any[]) => {
  orderReads.length = 0;
  orderReads.push(...orders);
};
const orderReadCount = () =>
  getMock.mock.calls.filter(([url]) => !String(url).includes(HELP_PATH) && !String(url).includes(CASE_PATH)).length;

const openThePanel = async (type = "damaged") => {
  fireEvent.click(await screen.findByRole("button", { name: REPORT_BUTTON }));
  // No type is chosen for the buyer: the page already says whether the order
  // arrived, so the panel opens on a placeholder and submit stays disabled.
  const select = await screen.findByLabelText(/What went wrong\?/);
  fireEvent.change(select, { target: { value: type } });
  const box = await screen.findByLabelText(/What happened\?/);
  fireEvent.change(box, { target: { value: "The parcel arrived damaged." } });
  fireEvent.click(screen.getByRole("button", { name: /send to the seller/i }));
};

beforeEach(() => {
  jest.clearAllMocks();
  orderReads.length = 0;
  getMock.mockImplementation((url: string) => {
    if (String(url).includes(CASE_PATH)) return Promise.resolve({ data: { case: null } });
    if (String(url).includes(HELP_PATH)) {
      return Promise.resolve({
        data: { helpRequest: null, openCase: null, canOpenCase: false, reason: null, unlockAt: null },
      });
    }
    return Promise.resolve(orderReads.shift() ?? { data: { order: deliveredCodOrder() } });
  });
});

afterEach(cleanup);

it("refetches the order when the ask itself is refused, and shows the server's sentence", async () => {
  // The first read is the page as the buyer found it; the second is the order
  // after the refusal, which is what the server has known all along.
  queueOrderReads(
    { data: { order: deliveredCodOrder() } },
    { data: { order: deliveredCodOrder() } }
  );
  postMock.mockImplementation((url: string) => {
    if (String(url).includes("/help-request")) {
      return Promise.reject({
        response: { status: 409, data: { message: "This order already has a case open." } },
      });
    }
    return Promise.resolve({ data: { success: true } });
  });

  render(<OrderPage />);
  await openThePanel();

  await waitFor(() => expect(orderReadCount()).toBe(2));
  expect(toast.error).toHaveBeenCalledWith("This order already has a case open.");
  // Nothing was written, so nothing claims it was.
  expect(toast.success).not.toHaveBeenCalled();
});

it("keeps the ask when only the stamp is refused, and says nothing about the refusal", async () => {
  // The ask is the buyer's record of asking and it landed; the stamp is a second
  // write. Reporting the stamp's failure would read as "your message did not go".
  queueOrderReads(
    { data: { order: deliveredCodOrder() } },
    { data: { order: { ...deliveredCodOrder(), deliveryDisputedAt: new Date().toISOString() } } }
  );
  postMock.mockImplementation((url: string) => {
    if (String(url).includes("/help-request")) {
      return Promise.resolve({ data: { helpRequest: { id: "h1", createdAt: new Date().toISOString() } } });
    }
    return Promise.reject({
      response: { status: 400, data: { message: "A dispute is already open for this order." } },
    });
  });

  render(<OrderPage />);
  await openThePanel();

  await waitFor(() => expect(orderReadCount()).toBe(2));
  expect(toast.error).not.toHaveBeenCalled();
  // No auto-receive sentence: the stamp that causes it did not land.
  expect(toast.success).toHaveBeenCalledWith("Your problem is recorded.");
  await waitFor(() => expect(screen.getByText(/You reported a problem with this delivery/)).toBeTruthy());
});

const CARD_SENTENCE = "If our team decides in your favour, the order is cancelled and your payment goes back to your card.";
const CASH_SENTENCE = "The order will not be marked as received automatically until our team resolves it.";
const MANUAL_SENTENCE =
  "If our team decides in your favour, the order is cancelled and the refund is recorded for our team to send.";

it("posts the stamp for a card order, draws the banner and says what a decision does", async () => {
  // The case the page could not reach: a card order completes into `Paid`, and the page's own copy of
  // the route's condition asked for `Pending`, so it refused the stamp before the request left the
  // browser. Every case in this spec used a cash order at `Pending`, so neither the copy nor its
  // removal was visible here - the ask landed, the seller was told, and the dispute the resolution
  // needs was never opened.
  //
  // The sentence follows the resolution rather than a status word: a card order has no automatic
  // receipt to hold back, so it must not print the cash promise, and the page must say what the
  // decision does instead.
  const cardOrder = { ...deliveredCodOrder(), status: "Paid", paymentMethod: "card" };
  queueOrderReads({ data: { order: cardOrder } });
  postMock.mockImplementation((url: string) =>
    String(url).includes("/help-request")
      ? Promise.resolve({ data: { helpRequest: { id: "h1", createdAt: new Date().toISOString() } } })
      : Promise.resolve({ data: { success: true } })
  );

  render(<OrderPage />);
  await openThePanel();

  await waitFor(() =>
    expect(postMock.mock.calls.some(([url]) => String(url).includes("/dispute-delivery/"))).toBe(true)
  );
  await waitFor(() =>
    expect(toast.success).toHaveBeenCalledWith(`Your problem is recorded. ${CARD_SENTENCE}`)
  );
  // The banner: the buyer's only statement that anyone is deciding, and it was absent on every card
  // order because its gate carried `isPendingCod`.
  await waitFor(() =>
    expect(screen.getByText(`You reported a problem with this delivery. ${CARD_SENTENCE}`)).toBeTruthy()
  );
  expect(screen.queryByText(new RegExp(CASH_SENTENCE))).toBeNull();
  expect(orderReadCount()).toBe(1);
});

it("keeps the cash sentence and the cash banner", async () => {
  // The direction the other half must not lose: a cash order really is protected from an automatic
  // receipt, and the sentence that says so is the one the seller's language already carries.
  queueOrderReads({ data: { order: deliveredCodOrder() } });
  postMock.mockImplementation((url: string) =>
    String(url).includes("/help-request")
      ? Promise.resolve({ data: { helpRequest: { id: "h1", createdAt: new Date().toISOString() } } })
      : Promise.resolve({ data: { success: true } })
  );

  render(<OrderPage />);
  await openThePanel();

  await waitFor(() =>
    expect(toast.success).toHaveBeenCalledWith(
      "Your problem is recorded, and the order will not be marked as received automatically."
    )
  );
  await waitFor(() =>
    expect(screen.getByText(`You reported a problem with this delivery. ${CASH_SENTENCE}`)).toBeTruthy()
  );
  expect(screen.queryByText(new RegExp(CARD_SENTENCE))).toBeNull();
});

it("promises the manual refund to a row whose method names no channel", async () => {
  // A row whose label `channelOf` does not know is accepted by the route and records its refund as
  // `manual`. The card sentence would name a card that was never charged and the cash sentence would
  // promise a receipt the row never had, so the third sentence is the only one of the three that is
  // true for it - and nothing else in this spec renders such a row.
  const noChannel = { ...deliveredCodOrder(), status: "Paid", paymentMethod: "paid at the door" };
  queueOrderReads({ data: { order: noChannel } });
  postMock.mockImplementation((url: string) =>
    String(url).includes("/help-request")
      ? Promise.resolve({ data: { helpRequest: { id: "h1", createdAt: new Date().toISOString() } } })
      : Promise.resolve({ data: { success: true } })
  );

  render(<OrderPage />);
  await openThePanel();

  await waitFor(() =>
    expect(postMock.mock.calls.some(([url]) => String(url).includes("/dispute-delivery/"))).toBe(true)
  );
  await waitFor(() =>
    expect(toast.success).toHaveBeenCalledWith(`Your problem is recorded. ${MANUAL_SENTENCE}`)
  );
  await waitFor(() =>
    expect(screen.getByText(`You reported a problem with this delivery. ${MANUAL_SENTENCE}`)).toBeTruthy()
  );
  expect(screen.queryByText(new RegExp(CARD_SENTENCE))).toBeNull();
  expect(screen.queryByText(new RegExp(CASH_SENTENCE))).toBeNull();
});

it("draws no banner once a decision has cleared the stamp", async () => {
  // The absence case, because a sentence-only assertion lets the gate drift back to a status word and
  // stay green. The stamp is the server's fact - `resolveDeliveryDispute` writes it null on both arms
  // - and the page sets it optimistically after a report, so this one reads the order back from the
  // server before it asserts the banner is gone rather than trusting its own copy.
  const openDispute = { ...deliveredCodOrder(), status: "Paid", paymentMethod: "card", deliveryDisputedAt: new Date().toISOString() };
  const decided = { ...deliveredCodOrder(), status: "Cancelled", paymentMethod: "card", deliveryDisputedAt: null };
  queueOrderReads({ data: { order: openDispute } }, { data: { order: decided } });
  postMock.mockImplementation((url: string) => {
    if (String(url).includes("/help-request")) {
      return Promise.reject({ response: { status: 409, data: { message: "This order already has a case open." } } });
    }
    return Promise.resolve({ data: { success: true } });
  });

  render(<OrderPage />);
  // While the dispute is open the banner is drawn, whatever the status column says.
  await waitFor(() =>
    expect(screen.getByText(`You reported a problem with this delivery. ${CARD_SENTENCE}`)).toBeTruthy()
  );

  await openThePanel();
  await waitFor(() => expect(orderReadCount()).toBe(2));
  await waitFor(() => expect(screen.queryByText(/You reported a problem with this delivery/)).toBeNull());
  expect(screen.queryByText(new RegExp(CARD_SENTENCE))).toBeNull();
});

it("does not refetch when both writes land, and shows the notice from the answer", async () => {
  queueOrderReads({ data: { order: deliveredCodOrder() } });
  postMock.mockImplementation((url: string) =>
    String(url).includes("/help-request")
      ? Promise.resolve({ data: { helpRequest: { id: "h1", createdAt: new Date().toISOString() } } })
      : Promise.resolve({ data: { success: true } })
  );

  render(<OrderPage />);
  await openThePanel();

  await waitFor(() =>
    expect(toast.success).toHaveBeenCalledWith(
      "Your problem is recorded, and the order will not be marked as received automatically."
    )
  );
  await waitFor(() => expect(screen.getByText(/You reported a problem with this delivery/)).toBeTruthy());
  expect(orderReadCount()).toBe(1);
});

it("opens with no type chosen, and will not submit one the buyer did not pick", async () => {
  queueOrderReads({ data: { order: deliveredCodOrder() } });

  render(<OrderPage />);
  fireEvent.click(await screen.findByRole("button", { name: REPORT_BUTTON }));
  const select = (await screen.findByLabelText(/What went wrong\?/)) as HTMLSelectElement;

  expect(select.value).toBe("");
  const submit = screen.getByRole("button", { name: /send to the seller/i }) as HTMLButtonElement;
  expect(submit.disabled).toBe(true);
  expect(postMock).not.toHaveBeenCalled();
});

it("tells the buyer the seller was told, and when a case can open", async () => {
  // The unlock has to be ahead of the clock, and the day it names has to be read from it: a
  // literal date here is a timer that reds the whole unit suite the moment the clock passes it.
  serveHelp(helpPayload({ helpRequest: {
    sellerNotifiedAt: "2026-12-01T10:00:05Z", caseUnlockedAt: straddlingUnlock,
  } }));

  render(<OrderPage />);

  await waitFor(() =>
    expect(screen.getByText(new RegExp(`The seller has been told\\. A case can open on ${buyerDay(straddlingUnlock)}\\.`))).toBeTruthy()
  );
});

it("names the same day when the unlock does not straddle midnight", async () => {
  // The case above would still pass if the sentence only ever appeared for a straddling
  // instant, so this one takes a plain hour in the buyer's own day.
  const sameDayUnlock = new Date(Date.now() + 3 * DAY_MS).toISOString().replace(/T.*/, "T10:00:00.000Z");
  serveHelp(helpPayload({ helpRequest: {
    sellerNotifiedAt: "2026-12-01T10:00:05Z", caseUnlockedAt: sameDayUnlock,
  } }));

  render(<OrderPage />);

  await waitFor(() =>
    expect(screen.getByText(new RegExp(`The seller has been told\\. A case can open on ${buyerDay(sameDayUnlock)}\\.`))).toBeTruthy()
  );
});

const DAY_MS = 24 * 60 * 60 * 1000;
// A day in the buyer's zone, the way the page prints one.
const buyerDay = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", {
    timeZone: "Africa/Cairo",
    day: "numeric",
    month: "short",
    year: "numeric",
  });
// An instant that is one day in UTC and the next in Cairo: 22:30Z is 00:30 in Cairo, and it
// has to be in the future because the page only promises an unlock that is still ahead.
const straddlingUnlock = (() => {
  const d = new Date(Date.now() + 3 * DAY_MS);
  return d.toISOString().replace(/T.*/, "T22:30:00.000Z");
})();

const helpPayload = (overrides: Record<string, unknown> = {}) => ({
  helpRequest: {
    id: "h1",
    createdAt: "2026-12-01T22:30:00Z",
    sellerNotifiedAt: "2026-12-01T22:30:05Z",
    caseUnlockedAt: straddlingUnlock,
  },
  openCase: null,
  canOpenCase: false,
  reason: "locked",
  unlockAt: straddlingUnlock,
  reasonSentence: null,
  ...overrides,
});

const serveHelp = (payload: { helpRequest?: { caseOpenedAt?: string; sellerNotifiedAt?: string; caseUnlockedAt?: string }; closesAt?: string }) =>
  getMock.mockImplementation(async (url: string) => {
    if (url.includes(CASE_PATH)) return { data: { case: null } };
    if (url.includes(HELP_PATH)) throw Object.assign(new Error("Case bucket limited"), { response: { status: 429 } });
    return { data: { order: { ...deliveredCodOrder(), orderSupport: {
      action: payload.helpRequest?.caseOpenedAt ? "view_case" : "view_request",
      closesAt: payload.helpRequest?.caseOpenedAt ? null : payload.closesAt ?? null,
      sellerNotifiedAt: payload.helpRequest?.caseOpenedAt ? null : payload.helpRequest?.sellerNotifiedAt,
      caseUnlockedAt: payload.helpRequest?.caseOpenedAt ? null : payload.helpRequest?.caseUnlockedAt,
    } } } };
  });

it("names the buyer's day, not the UTC day, when the unlock straddles midnight", async () => {
  // caseUnlockedAt is the ask's own hour plus the seller's 48, so it is not day-normalized:
  // 22:30Z is 00:30 the next day in Cairo. Read in UTC this line named a day the buyer could
  // not act on, and it named a different day from the case page for the same instant.
  serveHelp(helpPayload());

  render(<OrderPage />);

  await waitFor(() =>
    expect(screen.getByText(new RegExp(`A case can open on ${buyerDay(straddlingUnlock)}\\.`))).toBeTruthy()
  );
  // The UTC day of that instant is one earlier, and it must not be what the buyer reads.
  expect(
    screen.queryByText(
      new RegExp(
        `A case can open on ${new Date(straddlingUnlock).toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" })}\\.`
      )
    )
  ).toBeNull();
});

it("states the last day the case window is open, beside the day it unlocks", async () => {
  // The half of the window this page never carried. Same words as the case page, from the
  // same closesAt, so a buyer cannot read two different deadlines on two screens.
  const closesAt = new Date(Date.now() + 30 * DAY_MS).toISOString();
  serveHelp(helpPayload({ closesAt }));

  render(<OrderPage />);

  await waitFor(() =>
    expect(screen.getByText(`The last day to open one is ${buyerDay(closesAt)}.`)).toBeTruthy()
  );
});

it("says the window closed, in a sentence, once it has passed", async () => {
  const closesAt = new Date(Date.now() - 5 * DAY_MS).toISOString();
  serveHelp(helpPayload({ closesAt }));

  render(<OrderPage />);

  await waitFor(() =>
    expect(screen.getByText(`The last day to open one was ${buyerDay(closesAt)}.`)).toBeTruthy()
  );
});

it("prints no deadline on an order whose case is already decided", async () => {
  // The state that got through the first cut: a decided case is not in the route's openCase
  // (that read only matches open and awaiting_seller), so the page still had a closesAt in
  // the future and invited the buyer to open a case the route refuses. The request row's
  // caseOpenedAt is what says the window has been used.
  const closesAt = new Date(Date.now() + 30 * DAY_MS).toISOString();
  serveHelp(
    helpPayload({
      helpRequest: {
        id: "h1",
        createdAt: "2026-12-01T22:30:00Z",
        sellerNotifiedAt: "2026-12-01T22:30:05Z",
        caseUnlockedAt: straddlingUnlock,
        caseOpenedAt: "2026-12-05T10:00:00Z",
      },
      closesAt,
    })
  );

  render(<OrderPage />);

  await screen.findByRole("link", { name: "See your case" });
  expect(screen.queryByText(/last day to open/i)).toBeNull();
});

it("prints no deadline when the rule has none to give", async () => {
  serveHelp(helpPayload());

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/The seller has been told\./)).toBeTruthy());
  expect(screen.queryByText(/last day to open/i)).toBeNull();
});

it("does not promise an unlock date that has already passed", async () => {
  serveHelp(helpPayload({ helpRequest: {
    sellerNotifiedAt: "2026-12-01T10:00:05Z", caseUnlockedAt: "2026-12-03T10:00:00Z",
  } }));

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/The seller has been told\./)).toBeTruthy());
  expect(screen.queryByText(/A case can open on/)).toBeNull();
});
