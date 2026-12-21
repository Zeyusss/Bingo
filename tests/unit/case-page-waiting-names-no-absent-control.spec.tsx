/**
 * @jest-environment jsdom
 */
// The case page where the buyer cannot open a case: it says what the state is, and it has no control
// that sends a message to the seller.
//
// This is the premise the refusal sentences rest on. The page's own affordances in these states are
// the link back to the order and the contact page in the app shell; the message form lives on the
// order page and renders only while `canMessageSeller` holds there. So a sentence here that says
// "Message the seller" points at a control this screen does not have - row 3019's shape, where the
// copy and the control disagree about what the buyer can do and the state that produces the sentence
// is the state that removes the remedy.
//
// The cases are written this way on purpose: they assert what the page renders, not what the
// sentence says. If a message control ever lands on this page, these red and the copy can be
// reconsidered with the control in front of it.
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import { toast } from "react-hot-toast";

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

const getMock = jest.fn();
const postMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: (...args: any[]) => postMock(...args) },
}));

import CasePage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/case/page";
import { BUYER_REASON_SENTENCES } from "../../apps/order-service/src/utils/case-rules";
import { CASE_OPEN_REFUSALS } from "../../apps/order-service/src/utils/case-open-refusals";

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

// The state the server can actually answer: `caseEligibility` answers `no_help_request` only when
// the order carries no help request at all (`case-rules.ts:66`), so the fixture has none. Pairing an
// existing request with this reason would describe a row the API never produces.
const NOTHING_ASKED = {
  helpRequest: null,
  openCase: null,
  canOpenCase: false,
  reason: "no_help_request",
  unlockAt: null,
  reasonSentence: BUYER_REASON_SENTENCES.no_help_request,
};

const serve = (payload: any) => {
  getMock.mockImplementation((url: string) => {
    if (String(url).includes("/get-order-details/")) return Promise.resolve({ data: { order: null } });
    if (String(url).includes("/help-request/")) return Promise.resolve({ data: payload });
    if (String(url).includes("/cases/")) return Promise.reject(new Error("no case"));
    return Promise.reject(new Error(`unexpected read ${url}`));
  });
};

beforeEach(() => jest.clearAllMocks());
afterEach(cleanup);

describe("the case page before anything has been asked", () => {
  it("says the order page is where the message starts, with a link to it, and offers no message control", async () => {
    serve(NOTHING_ASKED);

    const { container } = render(<CasePage />);

    await waitFor(() => expect(screen.getByText("You have not asked the seller about this order.")).toBeTruthy());

    // The move is named, in words that carry their own meaning, and it is a navigation rather than
    // a control that sends anything from here: the link goes to the order page, which is where the
    // message form is.
    const toTheOrder = screen.getByRole("link", { name: /message the seller from your order page/i });
    expect(toTheOrder.getAttribute("href")).toBe(`/order/${ORDER_ID}`);

    // And there is no control on this screen that sends a message: no button, no field. The
    // sentence the route answers with used to name one; the page's only affordance for it is the
    // link out.
    expect(screen.queryByRole("button", { name: /message the seller/i })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByText(/^Message the seller$/i)).toBeNull();
    // And the third form: a link by that exact name. The panel's own link is longer ("Message the
    // seller from your order page"), so an exact match is null while it is present and reds the
    // moment someone adds a control carrying the bare label - which is the form a substring match
    // would have matched against the link itself and could not have guarded.
    // Anchored, not a substring: the panel's link is longer, so this matches the bare label and
    // nothing else. `exact: true` would say the same thing and is not part of the role query's type.
    // Two limits are worth knowing about the name queries above and beside: this one is
    // case-sensitive while the text query above is not, so a label split across child elements -
    // where a text matcher reads no direct text node - leaves only this one able to catch it; and
    // every name-based negative is blind to a control whose name merely contains the label. That is
    // why the closed set below is the assertion that carries the premise.
    expect(screen.queryByRole("link", { name: /^Message the seller$/ })).toBeNull();

    // The premise, in one assertion that does not care what a new control is called: this screen
    // offers the way back and the link out, and nothing else. A link named "Message the seller
    // about this order" passes every name query above and fails this one.
    // The premise, swept rather than listed: every element the DOM marks as something a person can
    // operate. A list of roles is a guess about which roles exist - the first version named two, the
    // second named eleven, and a `div[role="menuitem"]` carrying "Message the seller about this
    // order" walked past both.
    //
    // The terms do different work and the selector needs all of them: `a` takes every anchor whether
    // it carries an href or not, the native control names take every button, field, select and
    // textarea, and `[role]` takes anything else that declares one. An anchor with no href is in this
    // sweep because of the `a` and not because of a role it does not have - the first version read
    // `a[href]` and its comment said `[role]` covered that case, and an anchor with neither walked
    // past it. The failure names the element rather than a name it happened to match.
    //
    // One limit of the instrument: it compares text content, so a control whose visible label is an
    // icon with an `aria-label` carries no text and reads as an empty entry (`a:` with nothing after
    // it) rather than as the control it is.
    const interactive = Array.from(
      container.querySelectorAll('a, button, input, select, textarea, [role]'),
    )
      .map(
        (one) =>
          // The marker carries the role, not the href: a link reads `a:` and a role-bearing element
          // reads `div[role=menuitem]:`, which is the shape that names what arrived.
          `${one.tagName.toLowerCase()}${one.getAttribute("role") ? `[role=${one.getAttribute("role")}]` : ""}:${(one.textContent ?? "")
            .replace(/\s+/g, " ")
            .trim()}`,
      )
      .sort();
    // Sorted on both sides: the two links have a natural order on this page, but the page does not
    // promise it, and an assertion that depends on it would be a flake with a good excuse.
    expect(interactive).toEqual(["a:Back to the order", "a:Message the seller from your order page"]);
  });

  it("keeps the open-case control off the screen, so nothing offers a second ask", async () => {
    serve(NOTHING_ASKED);

    render(<CasePage />);

    await waitFor(() => expect(screen.getByText("You have not asked the seller about this order.")).toBeTruthy());
    expect(screen.queryByRole("button", { name: /open a case/i })).toBeNull();
  });
});

describe("the case page when the route refuses the open", () => {
  it("shows the server's sentence as a toast, and has no control for the sentence to name", async () => {
    // A race, and the one this page can actually lose: the page read says a case can open, and by
    // the time the post lands another write has opened one. `case_already_open` is what that
    // produces; the read that offered the button and the route that refused both call
    // `caseEligibility`, so nothing but a change between the two reads can separate them.
    serve({
      helpRequest: { id: "h1", createdAt: "2026-12-01T10:00:00Z", caseOpenedAt: null, type: "not_received" },
      openCase: null,
      canOpenCase: true,
      reason: null,
      unlockAt: null,
      reasonSentence: null,
    });
    postMock.mockRejectedValue({ response: { data: { message: CASE_OPEN_REFUSALS.case_already_open } } });

    render(<CasePage />);

    const open = await screen.findByRole("button", { name: /open a case/i });
    fireEvent.click(open);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(CASE_OPEN_REFUSALS.case_already_open));
    expect(screen.queryByRole("button", { name: /message the seller/i })).toBeNull();
  });
});
