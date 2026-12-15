/**
 * @jest-environment jsdom
 */
// The verification card's only control used to be a "Contact Support" anchor to `/support`, and
// seller-ui has no such route: its pages are the dashboard, orders, settings, the auth flows and
// setup. So the one thing the card offered a seller was a 404, on the screen that tells them their
// verification status is one this build does not recognise.
//
// The fix is #1799's shape rather than a new one: the sentence tells them to contact support, and
// there is no control. #1799's comment names this card as one of the screens that already did it
// that way, which is how the dead link survived - it was read as the example, not as the defect.
//
// The guard is the route list on disk, not the absence of one string. If someone adds a /support
// page later and re-enables the link, the first case still passes because the destination exists;
// only the second case, which asks whether the link points anywhere, changes its answer.
import React from "react";
import { readdirSync, statSync } from "fs";
import { join } from "path";
import { render, screen, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const getMock = jest.fn();
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args) },
}));

import VerificationStatusCard from "../../apps/seller-ui/src/shared/components/verification/VerificationStatusCard";

const APP = join(__dirname, "../../apps/seller-ui/src/app");

/** The first path segment of every page seller-ui serves, read from the tree. */
const routeSegments = (): Set<string> => {
  const segments = new Set<string>();
  const collect = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (!statSync(full).isDirectory()) continue;
      // A route group is not a segment: `(routes)/dashboard` is served at /dashboard.
      if (entry.startsWith("(") && entry.endsWith(")")) collect(full);
      else segments.add(entry);
    }
  };
  collect(APP);
  return segments;
};

const SEGMENTS = routeSegments();

/** Whether an internal href lands on a page this app serves. Dynamic children are the page's own. */
const isServed = (href: string): boolean => {
  const first = href.split("/").filter(Boolean)[0];
  return first === undefined || SEGMENTS.has(first);
};

const card = (verificationStatus: string) => {
  getMock.mockResolvedValue({
    data: {
      success: true,
      verification: { id: "v1", isVerified: false, verificationStatus },
    },
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(VerificationStatusCard)
    )
  );
};

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

// Every status the card branches on, plus one it has no branch for - which is the arm that carried
// the dead link. The title is the wait: the card renders nothing until the read answers.
const STATUSES: Array<[string, string]> = [
  ["None", "Verification Required"],
  ["Pending", "Under Review"],
  ["Approved", "Verified"],
  ["Rejected", "Verification Rejected"],
  ["RequiresResubmission", "Resubmission Required"],
  ["SomethingNew", "Unknown Status"],
];

it("points its controls only at pages seller-ui serves", async () => {
  const broken: Array<{ status: string; href: string }> = [];
  for (const [status, title] of STATUSES) {
    const { container } = card(status);
    await screen.findByText(title);
    for (const anchor of Array.from(container.querySelectorAll("a[href]"))) {
      const href = anchor.getAttribute("href") ?? "";
      if (href.startsWith("/") && !isServed(href)) broken.push({ status, href });
    }
    cleanup();
  }
  // A href check alone passes on a dead destination; this one asks the tree whether it exists.
  expect(broken).toEqual([]);
});

it("tells a seller with an unrecognised status to ask support, without a link to a page that is not there", async () => {
  const { container } = card("SomethingNew");

  expect(await screen.findByText("Unknown Status")).toBeTruthy();
  expect(screen.getByText(/contact support/i)).toBeTruthy();

  // Conditional on the tree rather than on the string: with no /support page, any anchor on this
  // card is a way out that ends at a 404. Once the route exists the first case above is the one
  // that judges a link, and this case has nothing to refuse.
  if (!SEGMENTS.has("support")) {
    expect(container.querySelectorAll("a[href]").length).toBe(0);
  }
});

it("keeps the one control that does point somewhere", async () => {
  // The rejected arm offers "View Details" to /verification, which is a real page - the guard must
  // not be passing because the card renders no controls at all.
  const { container } = card("Rejected");
  await screen.findByText("Verification Rejected");
  const links = Array.from(container.querySelectorAll("a[href]"));
  expect(links.map((a) => a.getAttribute("href"))).toEqual(["/verification"]);
  expect(screen.getByText("View Details")).toBeTruthy();
});
