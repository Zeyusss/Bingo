/**
 * @jest-environment jsdom
 */
// What a refusal leaves the buyer with, and the way out of it.
//
// These assert the rendered page rather than the source. An earlier version of this
// file grepped the case page for the three identifiers, which the import line alone
// satisfies: deleting the whole rendered offer left it green. What holds the offer on
// that page is the anchor a buyer can see, so that is what is asserted here.
import { render, screen, waitFor, cleanup } from "@testing-library/react";
import { hrefIsServed } from "@packages/utils/spec-tree";
import { join } from "path";

const USER_APP = join(__dirname, "../../apps/user-ui/src/app");

jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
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

import axiosInstance from "apps/user-ui/src/utils/axiosInstance";
import {
  NO_REFUND_REASONS,
  REFUSAL_FOLLOW_UP_HREF,
  REFUSAL_FOLLOW_UP_LEAD,
  REFUSAL_FOLLOW_UP_LINK,
  noRefundOrderLine,
} from "@packages/utils/refund-copy";
import CasePage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/case/page";

const http = axiosInstance as any;

// A decided case, read the way the page reads it: the ask first, and the case only
// because the ask says one exists.
const serveDecided = (reasonCode: string | null) => {
  http.get.mockImplementation((url: string) => {
    if (String(url).includes("/get-order-details/")) return Promise.resolve({ data: { order: null } });
    if (String(url).includes("/help-request/")) {
      return Promise.resolve({
        data: {
          helpRequest: { id: "h1", caseOpenedAt: "2026-12-04T09:00:00Z" },
          openCase: { id: "c1", status: "decided" },
          canOpenCase: false,
          reason: "case_already_open",
          unlockAt: null,
        },
      });
    }
    if (String(url).includes("/cases/")) {
      return Promise.resolve({
        data: {
          case: {
            id: "c1",
            status: "decided",
            decisionOutcome: "no_refund",
            decisionAmountMinor: null,
            reasonCode,
            decidedAt: "2026-12-07T12:00:00Z",
            openedAt: "2026-12-04T09:00:00Z",
          },
        },
      });
    }
    return Promise.reject(new Error(`unexpected read ${url}`));
  });
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

describe("a refused case on the case page", () => {
  it("offers the buyer the same way out the order page offers, in the same words", async () => {
    serveDecided("outside_policy");

    render(<CasePage />);

    const link = await screen.findByRole("link", { name: new RegExp(REFUSAL_FOLLOW_UP_LINK, "i") });
    expect(link.getAttribute("href")).toBe(REFUSAL_FOLLOW_UP_HREF);
    // The offer is the closing clause of the decision, not a separate line.
    const paragraph = link.closest("p") as HTMLElement;
    expect(paragraph.textContent).toContain(REFUSAL_FOLLOW_UP_LEAD);
    expect(paragraph.textContent).toContain(
      "Your case was reviewed and no refund is due on this order: this order is not covered by the return policy it was sold under."
    );
  });

  it("still offers it when the case was already put right, and drops the unchanged line there", async () => {
    serveDecided("already_made_whole");

    render(<CasePage />);

    const link = await screen.findByRole("link", { name: new RegExp(REFUSAL_FOLLOW_UP_LINK, "i") });
    expect(link.getAttribute("href")).toBe(REFUSAL_FOLLOW_UP_HREF);
    // "this order has already been put right" and "The order stands as it was" in two
    // consecutive lines is the buyer being told both that something was done and that
    // nothing changed.
    await waitFor(() => expect(screen.queryByText("The order stands as it was.")).toBeNull());
  });

  it("keeps the unchanged line where it is still true", async () => {
    serveDecided("claim_not_supported");

    render(<CasePage />);

    await waitFor(() => expect(screen.getByText("The order stands as it was.")).toBeTruthy());
  });
});

describe("the line under a refusal", () => {
  it("says the order is unchanged when nothing happened to it", () => {
    expect(noRefundOrderLine(null)).toBe("The order stands as it was.");
    expect(noRefundOrderLine(undefined)).toBe("The order stands as it was.");
    expect(noRefundOrderLine("")).toBe("The order stands as it was.");
    expect(noRefundOrderLine("outside_policy")).toBe("The order stands as it was.");
    expect(noRefundOrderLine("claim_not_supported")).toBe("The order stands as it was.");
  });

  it("says nothing when the reason says the order was already put right", () => {
    expect(noRefundOrderLine("already_made_whole")).toBeNull();
    // A reason written by a later build is not this one, so it keeps the line.
    expect(noRefundOrderLine("seller_answered")).toBe("The order stands as it was.");
  });

  it("names the route that exists", () => {
    expect(REFUSAL_FOLLOW_UP_HREF).toBe("/contact");
    expect(REFUSAL_FOLLOW_UP_LEAD).toBe("If you have another problem with this order,");
    expect(REFUSAL_FOLLOW_UP_LINK).toBe("contact us");
    // The route list rather than one page path: a page can move to another route group, and a
    // path that no longer exists says nothing about whether the href lands anywhere.
    expect(hrefIsServed(USER_APP, REFUSAL_FOLLOW_UP_HREF)).toBe(true);
  });

  it("keeps a line for every reason it does not suppress", () => {
    // A new reason added to the set must be a deliberate decision here, not a silent
    // inheritance of the unchanged line.
    const silent = NO_REFUND_REASONS.filter((reason) => noRefundOrderLine(reason) === null);
    expect(silent).toEqual(["already_made_whole"]);
  });
});
