/**
 * @jest-environment jsdom
 */
// The users list answered a failed read with a page-level card - "Error loading users / Please try
// refreshing the page" - that returned above the table, so the table's own failed arm could never
// render. That arm is the one #2366 added: it says the list was not read rather than that it is
// empty, and it offers a "Try again" that refetches. The banner said neither, and told the person to
// refresh the page themselves.
//
// This renders the real page with the query in its failed state and asks for the sentence and the
// control. Before the fix the banner answers and neither is on the screen.
import { render, screen, cleanup, fireEvent } from "@testing-library/react";

jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true },
);

jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
}));

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

const refetch = jest.fn();

jest.mock("@tanstack/react-query", () => ({
  keepPreviousData: (previous: any) => previous,
  // The failed read: nothing answered, nothing in flight, an error. `readStateOf` calls this
  // "failed", and it is the state the banner used to swallow.
  useQuery: () => ({
    data: undefined,
    isPending: false,
    isLoading: false,
    isError: true,
    fetchStatus: "idle",
    error: new Error("request aborted"),
    refetch,
  }),
  useMutation: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));

import UsersPage from "../../apps/admin-ui/src/app/dashboard/users/page";

beforeEach(() => refetch.mockReset());
afterEach(cleanup);

it("says the list was not read, rather than telling the person to refresh the page", () => {
  render(<UsersPage />);

  expect(screen.getByText(/This is not an empty list: the request did not answer/)).toBeTruthy();
  // The banner's own words are gone, and with them the instruction that stood in for a control.
  expect(screen.queryByText(/Error loading users/)).toBeNull();
  expect(screen.queryByText(/Please try refreshing the page/)).toBeNull();
  // And it is not the empty arm either: a failed read must never read as "No users found".
  expect(screen.queryByText(/No users found/)).toBeNull();
});

it("offers the retry the banner never had", () => {
  render(<UsersPage />);

  fireEvent.click(screen.getByRole("button", { name: /Try again/i }));

  expect(refetch).toHaveBeenCalled();
});
