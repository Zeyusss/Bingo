/**
 * @jest-environment jsdom
 */
// Row 549: the role filter on the users list was a bare <select> with no label
// and no accessible name, so a screen reader announced a combobox and four
// options without saying what it filters. The search box next to it has a
// placeholder; this control had neither.
//
// This renders the real page and asks for the filter by its label. On the code
// before the fix nothing answers to it: the select has no label, no aria-label
// and no id, and the Filter icon beside it is decoration.
import React from "react";
import { render, screen, cleanup } from "@testing-library/react";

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

jest.mock("@tanstack/react-query", () => ({
  keepPreviousData: (previous: any) => previous,
  useQuery: () => ({
    data: {
      users: [
        {
          id: "u1",
          name: "Ada Lovelace",
          email: "ada@example.com",
          role: "user",
          isDeleted: false,
          isBlocked: false,
          createdAt: "2026-01-02T00:00:00.000Z",
        },
      ],
      sellers: [],
      meta: { totalUsers: 1, totalSellers: 0, totalPages: 1 },
    },
    isLoading: false,
    error: null,
  }),
  useMutation: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));

import UsersPage from "../../apps/admin-ui/src/app/dashboard/users/page";

afterEach(cleanup);

it("the role filter on the users list has a name a screen reader can read", () => {
  render(<UsersPage />);

  const filter = screen.getByLabelText(/role/i) as HTMLSelectElement;
  expect(filter.tagName).toBe("SELECT");
  // It is the list's filter, not the role control inside the Edit modal, which
  // only exists once a row's Edit is opened.
  expect(filter.value).toBe("all");
  expect(screen.queryByRole("dialog")).toBeNull();
});
