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
import { render, cleanup, waitFor } from "@testing-library/react";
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

const badgeText = () => {
  const el = document.querySelector(".bg-red-500");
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
});

describe("the buyer's profile nav badge", () => {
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
