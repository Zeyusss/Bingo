/**
 * @jest-environment jsdom
 */
// Row 2094. Three badge sites across two apps read `meta?.unreadCount || 0`, where `||`
// collapses two different things into one value: a read that answered "nothing is unread" and
// a read that did not answer at all. The badge then draws only above zero, so a poll that
// answered nothing and an empty inbox were the same picture - and a number that was true a
// moment ago disappeared rather than being held.
//
// A case that drives a rejected request proves nothing here: react-query keeps the last
// successful data on a failed refetch, so that case passes on master. The case that reds is a
// good load carrying a count, followed by a 200 whose body does not answer the question.
import { render, cleanup, waitFor, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  usePathname: () => "/dashboard",
  useSearchParams: () => new URLSearchParams(""),
  useParams: () => ({}),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => <a href="#" {...rest}>{children}</a>,
}));

// What the notifications route answers with. The seller's sidebar asks for a seller and for
// notifications on mount, so the mock answers by URL rather than by call order.
let notificationBody: any = { meta: { unreadCount: 3 }, data: [] };
const getMock = jest.fn();
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...a: any[]) => getMock(...a), post: jest.fn(), put: jest.fn() },
}));
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...a: any[]) => getMock(...a), post: jest.fn(), put: jest.fn() },
}));

// The profile page pulls a tab bar's worth of children; only the nav badge is this file's.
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

import SellerSidebar from "../../apps/seller-ui/src/shared/components/sidebar/sidebar";
import ProfilePage from "../../apps/user-ui/src/app/(routes)/profile/page";
import NotificationDropdown from "../../apps/user-ui/src/shared/components/notifications/NotificationDropdown";

const client = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });

// The bell's badge and the seller sidebar's badge are named by the components, so one helper reads
// either without knowing which surface rendered it.
const badgeText = () => {
  const el = document.querySelector(
    '[data-testid="unread-badge"], [data-testid="sidebar-unread-badge"], [data-testid="profile-nav-badge"]',
  );
  return el ? (el.textContent || "").trim() : null;
};

beforeEach(() => {
  notificationBody = { meta: { unreadCount: 3 }, data: [] };
  getMock.mockImplementation(async (url: string) =>
    String(url).includes("notifications") ? { data: notificationBody } : { data: {} },
  );
});

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

describe("the seller's sidebar badge", () => {
  it("keeps the count a read answered with when the next answer carries none", async () => {
    const qc = client();
    render(
      <QueryClientProvider client={qc}>
        <SellerSidebar />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(badgeText()).toBe("3"));

    // A 200 whose body carries no meta: the read succeeded and said nothing about a count.
    // That is not an answer, so it must not become a zero or an empty inbox.
    notificationBody = { data: [] };
    await qc.refetchQueries({ queryKey: ["unread-notifications-count"] });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(badgeText()).toBe("3");
    expect(badgeText()).not.toBe("0");
  });

  it("names the count for a reader, in words, and says one in the singular", async () => {
    // The badge is a picture; the name is the sentence. A test id query would pass whether or not
    // the label exists, so this asks for the role and the name - which is the thing that has to be
    // there for a screen reader.
    const qc = client();
    render(
      <QueryClientProvider client={qc}>
        <SellerSidebar />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByRole("status", { name: "3 unread notifications" })).toBeTruthy());

    // The singular branch no other case reaches: one unread item reads as one notification.
    notificationBody = { meta: { unreadCount: 1 }, data: [] };
    await qc.refetchQueries({ queryKey: ["unread-notifications-count"] });
    await waitFor(() => expect(screen.getByRole("status", { name: "1 unread notification" })).toBeTruthy());
  });

  it("clears the badge when a read answers with a real zero", async () => {
    const qc = client();
    render(
      <QueryClientProvider client={qc}>
        <SellerSidebar />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(badgeText()).toBe("3"));

    // Zero is a fact about the inbox, and it clears the badge rather than holding a stale one.
    notificationBody = { meta: { unreadCount: 0 }, data: [] };
    await qc.refetchQueries({ queryKey: ["unread-notifications-count"] });
    await waitFor(() => expect(badgeText()).toBeNull());
  });
});

describe("the buyer's bell", () => {
  it("keeps the count when a 200 carries meta without a count on it", async () => {
    const qc = client();
    render(
      <QueryClientProvider client={qc}>
        <NotificationDropdown />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(badgeText()).toBe("3"));

    // `meta` is present but does not carry the number: an object is not an answer.
    notificationBody = { meta: { totalNotifications: 5 }, data: [] };
    await qc.refetchQueries({ queryKey: ["unread-notifications"] });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(badgeText()).toBe("3");
    expect(badgeText()).not.toBe("0");
  });

  it("carries the count as words on the button, which the badge itself is hidden from", async () => {
    // The badge is aria-hidden and the words live in the description the bell points at, so the
    // reader here is the described element rather than a name query: the button's own name is
    // "Notifications" and the count is what it describes.
    const qc = client();
    render(
      <QueryClientProvider client={qc}>
        <NotificationDropdown />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(badgeText()).toBe("3"));
    const bell = screen.getByRole("button", { name: "Notifications" });
    const describedBy = bell.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent?.trim()).toBe("3 unread notifications");

    notificationBody = { meta: { unreadCount: 1 }, data: [] };
    await qc.refetchQueries({ queryKey: ["unread-notifications"] });
    await waitFor(() =>
      expect(document.getElementById(bell.getAttribute("aria-describedby")!)?.textContent?.trim()).toBe(
        "1 unread notification",
      ),
    );
  });
});

describe("the buyer's profile nav badge", () => {
  it("names the count for a reader, in words, and says one in the singular", async () => {
    const qc = client();
    render(
      <QueryClientProvider client={qc}>
        <ProfilePage />
      </QueryClientProvider>,
    );
    // No status role on this one: the bell's announcer is mounted on every page by the root layout,
    // and a second live region carrying the same sentence would say it twice. The label is what
    // this surface keeps, so the label is what the reader asks for.
    await waitFor(() => expect(screen.getByLabelText("3 unread notifications")).toBeTruthy());
    // The absence is the decision: this surface deliberately carries no live role, because the bell
    // mounted by the root layout already announces the same count. Nothing else holds that, so it
    // is held here - and this mount has no bell in it, so the query is clean.
    expect(screen.queryByRole("status")).toBeNull();

    notificationBody = { meta: { unreadCount: 1 }, data: [] };
    await qc.refetchQueries({ queryKey: ["userNotifications"] });
    await waitFor(() => expect(screen.getByLabelText("1 unread notification")).toBeTruthy());
  });

  it("keeps the count a read answered with when the next answer carries none", async () => {
    const qc = client();
    render(
      <QueryClientProvider client={qc}>
        <ProfilePage />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(badgeText()).toBe("3"));

    // The same 200-with-no-meta shape as the other two sites. Without the hold the nav's badge
    // disappears, which is the empty-inbox picture over a read that never said so.
    notificationBody = { data: [] };
    await qc.refetchQueries({ queryKey: ["userNotifications"] });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(badgeText()).toBe("3");
    expect(badgeText()).not.toBe("0");
  });
});

describe("the unread badge's pill", () => {
  // Measured in Chrome against the compiled stylesheet, not against the source: at three digits
  // "99+" needs 25.3px inside a fixed 20x20 box, and the seller pills read scrollWidth 23 against
  // clientWidth 20 with the text spilling 3px out of the circle; the buyer bell's badge at 10px
  // read 19 against 16. jsdom does not lay out, so what is pinned here is the rule that
  // measurement turned into - a floor and horizontal padding instead of a fixed width, so the pill
  // grows for the string it holds. A single digit and two digits still come out at 20px, which is
  // the part a fix must not move: a badge that grows for "99+" and shifts for "7" is a worse bug.
  const pillTokens = (el: Element | null) => {
    expect(el).not.toBeNull();
    return (el as HTMLElement).className.split(/\s+/);
  };

  it("sizes to its content, with a floor instead of a fixed width", async () => {
    render(
      <QueryClientProvider client={client()}>
        <SellerSidebar />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(badgeText()).toBe("3"));
    // Both halves of this badge are asserted in one place, because a replay that keeps the sizing
    // and loses the name - or the reverse - would otherwise pass on the other case's say-so.
    expect(screen.getByRole("status", { name: "3 unread notifications" })).toBeTruthy();
    // The badge, by the handle it carries rather than by its colour: the class is the styling this
    // case is about, and a colour change is exactly what must not make the case stop finding it.
    const tokens = pillTokens(screen.getByTestId("sidebar-unread-badge"));
    expect(tokens).toContain("min-w-5");
    expect(tokens).toContain("px-0.5");
    expect(tokens).toContain("h-5");
    // The fixed width is what the three-digit string could not fit.
    expect(tokens).not.toContain("w-5");
    cleanup();
  });

  it("holds the same rule on the buyer's bell, which draws the badge at 10px", async () => {
    render(
      <QueryClientProvider client={client()}>
        <NotificationDropdown />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(badgeText()).toBe("3"));
    const tokens = pillTokens(screen.getByTestId("unread-badge"));
    expect(tokens).toContain("min-w-5");
    expect(tokens).toContain("px-0.5");
    expect(tokens).not.toContain("w-5");
    cleanup();
  });
});
