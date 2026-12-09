/**
 * @jest-environment jsdom
 */
// Row 342: the role dropdown in the users Edit modal carried no label, so the
// only clue to what it sets was the option text - on the one control in the
// modal that changes what an account can do.
//
// This renders the real page, opens the modal on a row, and asks for the
// control by its label. It fails on the code before the fix, because the
// select had no label and no id, so nothing associated it with any text.
// A source scan would not catch the half that matters here: the label has to be
// associated, not merely present somewhere above the control.
import React from "react";
import { render, screen, within, fireEvent, cleanup } from "@testing-library/react";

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

// The page reads its list through useQuery. The fixture is inline because a
// jest.mock factory is hoisted above any const it would otherwise close over.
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

const openEditModal = () => {
  const row = screen
    .getAllByRole("row")
    .find((candidate) => within(candidate).queryByText("ada@example.com"));
  if (!row) throw new Error("the user row did not render");
  // The actions cell holds Edit, View and Block, each an icon-only button.
  fireEvent.click(within(row).getAllByRole("button")[0]);
};

it("the role dropdown in the Edit modal has a label that names it", () => {
  render(<UsersPage />);
  openEditModal();

  // Exact text: the page's role filter now answers to "Filter by role" too, and
  // a loose /role/i would find both once the modal is open.
  const select = screen.getByLabelText("Role");
  expect(select.tagName).toBe("SELECT");
  // It is the modal's role control, not the page's role filter.
  expect(within(select as HTMLElement).getByText("Select the role")).toBeTruthy();
});
