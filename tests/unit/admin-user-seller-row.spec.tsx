/**
 * @jest-environment jsdom
 */
// Which list a users-page row belongs to.
//
// The page decides between the sellers endpoints and the users endpoints from
// the row itself. A seller row from get-all-sellers carries no `role` field, and
// the edit path also accepted `entity.phone_number` as proof of a seller - a
// field that neither get-all-users nor get-all-sellers selects, so that arm
// could never fire and a buyer with a phone number would have been treated as a
// seller if the field ever did arrive. One exported rule now answers it.
import React from "react";
import fs from "fs";
import { render, screen, fireEvent, cleanup, within } from "@testing-library/react";
import path from "path";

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

import UsersPage, {
  isSellerRow,
} from "../../apps/admin-ui/src/app/dashboard/users/page";

const buyer = { id: "u1", name: "Amina", email: "a@example.com", role: "user" };
const admin = { id: "u2", name: "Zeyad", email: "z@example.com", role: "admin" };
// What get-all-sellers actually sends: no role, and no phone_number either.
const seller = { id: "s1", name: "Nile Crafts", email: "s@example.com" };

it("reads a row with no role as a seller, whether or not it carries a phone", () => {
  expect(isSellerRow(seller)).toBe(true);
  expect(isSellerRow({ ...seller, phone_number: "+201000000000" })).toBe(true);
  expect(isSellerRow({ ...seller, role: "seller" })).toBe(true);
});

it("does not read a buyer or an admin as a seller just because it has a phone", () => {
  expect(isSellerRow(buyer)).toBe(false);
  expect(isSellerRow({ ...buyer, phone_number: "+201000000000" })).toBe(false);
  expect(isSellerRow(admin)).toBe(false);
  expect(isSellerRow(undefined)).toBe(false);
});

it("leaves no second copy of the rule in the page", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "../../apps/admin-ui/src/app/dashboard/users/page.tsx"),
    "utf8"
  );
  // The phone number is not a signal: neither list selects it.
  expect(source).not.toMatch(/entity\.phone_number/);
  // Nor is the form holding fields the modal no longer renders.
  expect(source).not.toMatch(/editFormData\.phone_number/);
  expect(source).not.toMatch(/editFormData\.country/);
  // One copy of the rule, in the helper. Comments are dropped first so a
  // comment cannot make the count look right.
  const code = source
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  expect(code.match(/role === "seller"/g) || []).toHaveLength(1);
  // The three decision sites that used to spell it out again.
  expect(source).toMatch(/isSellerRow\(selectedEntity\)/);
  expect(source).toMatch(/isSellerRow\(confirmAction\?\.entity\)/);
  // The demote guard is the one place that decides the prompt, and it asks the
  // same rule plus the admin row, because a demotion to user is irreversible
  // from either side.
  expect(source).toMatch(/const demotingToUser =/);
  expect(source).toMatch(
    /isSellerRow\(selectedEntity\) \|\| selectedEntity\.role === "admin"/
  );
});

describe("the demote prompt", () => {
  const confirmSpy = jest.fn((_message?: string) => false);
  const sellerRow = { id: "s1", name: "Nile Crafts", email: "s@example.com", isDeleted: false };
  const userRow = { id: "u1", name: "Amina", email: "a@example.com", role: "user", isDeleted: false };

  const withRows = (users: any[], sellers: any[]) => {
    useQueryMock.mockImplementation((options: any) => {
      if (options.queryKey?.[0] === "view-details") {
        return { data: null, isLoading: false, error: null };
      }
      return {
        data: { users, sellers, meta: { totalUsers: users.length, totalSellers: sellers.length } },
        isLoading: false,
        error: null,
      };
    });
  };

  // The control had no name at all: it was an icon and a handler, so the spec had to recognise the
  // glyph by the icon library's own class. It is labelled now, and the case finds it the way a
  // reader does.
  const openEdit = () => {
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  };

  const chooseRole = (role: string) => {
    fireEvent.change(screen.getByDisplayValue("Select the role"), {
      target: { value: role },
    });
    fireEvent.click(screen.getByText("Save Changes"));
  };

  beforeEach(() => {
    (window as any).confirm = confirmSpy;
    confirmSpy.mockClear();
  });

  afterEach(() => cleanup());

  it("gives the row a header, so a control in it has a subject", () => {
    // Tabbing to Edit, View details or Delete used to announce the button with no row attached: the
    // name cell was a plain td. It is the row's header now, and the controls sit inside that row.
    withRows([], [sellerRow]);
    render(React.createElement(UsersPage));

    const header = screen.getByRole("rowheader");
    expect(header.textContent).toContain(sellerRow.name);
    const row = header.closest("tr");
    expect(row).not.toBeNull();
    expect(within(row as HTMLElement).getByRole("button", { name: "Edit" })).toBeTruthy();
    expect(within(row as HTMLElement).getByRole("button", { name: "View details" })).toBeTruthy();
  });

  it("names every control in the row, so a reader can tell the three apart", () => {
    // The row is three icon buttons and a word. Two of them had no name at all: the spec used to
    // recognise the edit control by the icon library's class, and could not name the other two.
    // Each is asked for by the name it should have, so removing one reds here.
    withRows([], [sellerRow]);
    render(React.createElement(UsersPage));

    expect(screen.getByRole("button", { name: "Edit" })).toBeTruthy();
    const view = screen.getByRole("button", { name: "View details" });
    expect(view).toBeTruthy();
    fireEvent.click(view);

    // Delete opens the page's own confirm step rather than a browser confirm, so the click is
    // proven by the question appearing.
    const remove = screen.getByRole("button", { name: "Delete" });
    expect(remove).toBeTruthy();
    fireEvent.click(remove);
    expect(screen.getByText(/Are you sure you want to delete this/)).toBeTruthy();
  });

  it("warns before demoting a seller row, which carries no role field", () => {
    withRows([], [sellerRow]);
    render(React.createElement(UsersPage));

    openEdit();
    chooseRole("user");

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(String(confirmSpy.mock.calls[0][0])).toContain("demote this seller to user");
    // The seller prompt states the verified consequence and keeps the
    // irreversibility (row 344: retireSeller + isAuthenticated's isDeleted 401).
    expect(String(confirmSpy.mock.calls[0][0])).toBe(
      "Are you sure you want to demote this seller to user? The account loses its seller access. This action cannot be undone."
    );
  });

  it("warns before demoting an admin row to user", () => {
    const adminRow = { id: "a1", name: "Zeyad", email: "z@example.com", role: "admin", isDeleted: false };
    withRows([adminRow], []);
    render(React.createElement(UsersPage));

    openEdit();
    chooseRole("user");

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(String(confirmSpy.mock.calls[0][0])).toContain("demote this admin to user");
    // The prompt says what is lost, and keeps the irreversibility.
    expect(String(confirmSpy.mock.calls[0][0])).toContain(
      "loses access to the admin dashboard and every admin action"
    );
    expect(String(confirmSpy.mock.calls[0][0])).toContain("cannot be undone");
  });

  it("does not warn when a user row is promoted to admin", () => {
    withRows([userRow], []);
    render(React.createElement(UsersPage));

    openEdit();
    chooseRole("admin");

    expect(confirmSpy).not.toHaveBeenCalled();
  });
});
