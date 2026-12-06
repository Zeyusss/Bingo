/**
 * @jest-environment jsdom
 */
// The Users Management header count.
//
// It printed "{rows after search} of {meta.totalUsers} users". In "all" mode the
// list below it is users plus sellers, so the total was missing every seller;
// and when a total was absent it fell back to the number of rows on the page,
// which made a denominator out of ten rows. Both numbers now come from the same
// population, and a missing total prints no total at all.
import React from "react";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";

// admin-ui resolves "@/utils/..." through its Next tsconfig, which Jest does not
// read, so the helper is stubbed from the real file.
jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);

jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
}));

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

const useQueryMock = jest.fn();
jest.mock("@tanstack/react-query", () => ({
  useQuery: (options: any) => useQueryMock(options),
  useMutation: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));

import UsersPage from "../../apps/admin-ui/src/app/dashboard/users/page";

const user = (id: string, name: string) => ({
  id,
  name,
  email: `${id}@example.com`,
  role: "user",
  isDeleted: false,
});

const seller = (id: string, name: string) => ({
  id,
  name,
  email: `${id}@example.com`,
  isDeleted: false,
});

const withData = (data: any) => {
  useQueryMock.mockImplementation((options: any) => {
    if (options.queryKey?.[0] === "view-details") {
      return { data: null, isLoading: false, error: null };
    }
    return { data, isLoading: false, error: null };
  });
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("counts the sellers it lists in the total", () => {
  withData({
    users: [user("u1", "Amina"), user("u2", "Bilal")],
    sellers: [seller("s1", "Nile Crafts")],
    meta: { totalUsers: 40, totalSellers: 7 },
  });

  render(React.createElement(UsersPage));

  // Two users and one seller on the page, against 40 users and 7 sellers.
  expect(screen.getByText("3 of 47 users and sellers")).toBeTruthy();
  // The old line counted the sellers out of the users total.
  expect(screen.queryByText("3 of 40 users")).toBeNull();
});

it("says the number is this page when the role is filtered client-side", () => {
  withData({
    users: [user("u1", "Amina"), user("u2", "Bilal")],
    sellers: [],
    meta: { totalUsers: 40 },
  });

  render(React.createElement(UsersPage));

  // Nobody on this page is an admin. The count must say it is this page, not
  // that the platform has no admins.
  fireEvent.change(screen.getByDisplayValue("All Roles"), {
    target: { value: "admin" },
  });

  expect(screen.getByText("0 shown on this page")).toBeTruthy();
  expect(screen.queryByText(/0 of/)).toBeNull();
});

it("shows no count at all when the server sent no total", () => {
  withData({
    users: [user("u1", "Amina"), user("u2", "Bilal")],
    sellers: [seller("s1", "Nile Crafts")],
    meta: {},
  });

  render(React.createElement(UsersPage));

  // Three rows with nothing to qualify them is the same claim the row was about,
  // so the header shows no number at all.
  expect(screen.queryByText(/^\d+ shown/)).toBeNull();
  expect(screen.queryByText(/^\d+ of /)).toBeNull();
});
