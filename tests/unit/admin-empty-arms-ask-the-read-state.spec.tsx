// Seven admin lists that stated a fact about their rows from a read that had not answered.
//
// Each arm was `isLoading ? spinner : <error> ? ... : list.length === 0 ? "No X found"`. In
// react-query v5 `isLoading` is `isPending && isFetching`, so a paused read - a first fetch waiting
// for a connection, or a paused retry - is neither loading nor errored, and it fell through to the
// empty sentence. An operator in an outage read "No products found" about a catalogue nobody had
// read, and the four pages with no error arm said it for a failed read as well.
//
// Both directions are pinned per page, because a conversion that only proves the paused read stays
// quiet can be satisfied by rendering nothing at all: the answered-empty read still has to print
// the sentence the page has always printed.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

jest.mock("@/utils/format-currency", () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"), { virtual: true });
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({ __esModule: true, default: {} }));
jest.mock("../../apps/admin-ui/src/utils/axiosInstance", () => ({ __esModule: true, default: {} }));
jest.mock("../../apps/admin-ui/src/app/shared/components/HelpModal", () => ({ __esModule: true, default: () => null, HelpSection: () => null }));
jest.mock("../../apps/admin-ui/src/app/shared/components/HelpButton", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/admin-ui/src/app/shared/components/modals/EditProductModal", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/admin-ui/src/app/shared/components/modals/ViewProductModal", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/admin-ui/src/app/shared/components/modals/delete.confirmation.modal", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/admin-ui/src/utils/adminStepUp", () => ({
  useAdminStepUp: () => ({ ask: jest.fn(), modal: null }),
  withStepUp: (_: any, run: any) => run,
}));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }), useSearchParams: () => new URLSearchParams() }));

const query = jest.fn();
jest.mock("@tanstack/react-query", () => ({
  useQuery: (...args: any[]) => query(...args),
  useMutation: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false, error: null }),
  useQueryClient: () => ({ invalidateQueries: jest.fn(), setQueryData: jest.fn() }),
}));

const paused = { isLoading: false, isPending: true, isError: false, fetchStatus: "paused", data: undefined };
const answeredEmpty = (payload: any) => ({ isLoading: false, isPending: false, isError: false, fetchStatus: "idle", data: payload });

const WITH_SENTENCE = [
  ["withdraw", () => require("../../apps/admin-ui/src/app/dashboard/withdraw/page").default, { sellers: [], totalSellers: 0 }, "No sellers found"],
  ["products", () => require("../../apps/admin-ui/src/app/dashboard/products/page").default, { data: [], currentPage: 1, totalPages: 1 }, "No products found"],
  ["events", () => require("../../apps/admin-ui/src/app/dashboard/events/page").default, { data: [], meta: { totalEvents: 0, currentPage: 1, totalPages: 1 } }, "No events found"],
  ["users", () => require("../../apps/admin-ui/src/app/dashboard/users/page").default, { users: [], sellers: [], meta: { totalPages: 1 } }, "No users found"],
  ["chats", () => require("../../apps/admin-ui/src/app/dashboard/chats/page").default, { chats: [], pagination: { totalPages: 1 } }, "No chats found"],
  ["verifications", () => require("../../apps/admin-ui/src/app/dashboard/verifications/page").default, { verifications: [], pagination: { totalPages: 1 } }, "No pending verifications found"],
  ["notifications", () => require("../../apps/admin-ui/src/app/dashboard/notifications/page").default, { data: [], meta: { totalNotifications: 0, currentPage: 1, totalPages: 0, unreadCount: 0, readCount: 0 } }, "No notifications on this page"],
] as const;

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "error").mockImplementation(() => {});
});

describe.each(WITH_SENTENCE)("%s", (_name, page, payload, sentence) => {
  it("does not print the empty sentence for a read that has not answered", () => {
    query.mockReturnValue(paused);
    const html = renderToStaticMarkup(React.createElement(page()));
    expect(html).not.toContain(sentence);
    expect(html).toContain("This list has not been read yet");
  });

  it("still prints the empty sentence for a read that answered with nothing", () => {
    query.mockReturnValue(answeredEmpty(payload));
    const html = renderToStaticMarkup(React.createElement(page()));
    expect(html).toContain(sentence);
    expect(html).not.toContain("This list has not been read yet");
  });
});
