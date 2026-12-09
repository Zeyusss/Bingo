/**
 * @jest-environment jsdom
 */
// Row 548: the Name and Email fields in the users Edit modal had a label drawn
// above them but nothing tying the two together, so neither field had an
// accessible name - a screen reader read an unnamed text box on the screen that
// edits an account's identity. The two filter toggles on the same page already
// bound their labels; these two did not.
//
// This renders the real page, opens the modal on a row and asks for each field
// by its label. On the code before the fix neither query resolves, because no
// element has a label or an accessible name of that text.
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

it("the Name and Email fields in the Edit modal answer to their labels", () => {
  render(<UsersPage />);
  openEditModal();

  const name = screen.getByLabelText("Name") as HTMLInputElement;
  expect(name.tagName).toBe("INPUT");
  expect(name.value).toBe("Ada Lovelace");

  const email = screen.getByLabelText("Email") as HTMLInputElement;
  expect(email.tagName).toBe("INPUT");
  expect(email.value).toBe("ada@example.com");
});
