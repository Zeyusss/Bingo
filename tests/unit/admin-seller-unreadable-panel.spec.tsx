/**
 * @jest-environment jsdom
 */
// The seller detail panel when the row's verificationStatus cannot be read.
//
// The controller spec proves the response shape; this one proves the screen does something with it.
// The panel used to 500 on such a row, so the state did not exist to render: an admin who was told
// "contact support" had no screen that would open the seller at all. What matters visually is that
// the stored value is named before a replacement is chosen - an admin picking blind between Pending
// and Approved is one wrong guess away from a second lockout.
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";

jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
  toast: { success: jest.fn(), error: jest.fn() },
}));
const post = jest.fn(async () => ({ data: { success: true } }));
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: (...args: any[]) => post(...(args as [])), patch: jest.fn(), delete: jest.fn() },
}));
const useQueryMock = jest.fn();
// Shared rather than a fresh double per call: the error branch's re-read is the thing one case
// below asserts, and a new jest.fn() each call records nothing anyone can look at.
const invalidateQueries = jest.fn();
jest.mock("@tanstack/react-query", () => ({
  useQuery: (options: any) => useQueryMock(options),
  // The real hook is what runs the mutation function on mutate, so the click below reaches the
  // axios double rather than a stub that records nothing.
  useMutation: (options: any) => {
    // The real hook runs the callbacks the component passed, and every case about the refusal branch
    // depends on it: without onError the branch is never entered, and a case would pass against any
    // behaviour at all. Both entry points run them - `mutateAsync` used to call the mutation function
    // and nothing else, so a case written against it would have been vacuous in exactly the way this
    // double was fixed for.
    const run = (vars: any) => {
      const pending = Promise.resolve().then(() => options.mutationFn(vars));
      return pending
        .then(
          (data: any) => {
            options.onSuccess?.(data, vars);
            return data;
          },
          (error: any) => {
            options.onError?.(error, vars);
            throw error;
          },
        )
        .finally(() => options.onSettled?.(undefined, undefined, vars));
    };
    return {
      mutate: (vars: any) => {
        run(vars).catch(() => undefined);
      },
      mutateAsync: (vars: any) => run(vars),
      isPending: false,
    };
  },
  useQueryClient: () => ({ invalidateQueries }),
}));

import UsersPage from "../../apps/admin-ui/src/app/dashboard/users/page";

const sellerRow = { id: "s1", name: "Nile Crafts", email: "s@example.com", isDeleted: false };

const unreadable = {
  storedValue: "Verified",
  absent: false,
};

beforeEach(() => {
  cleanup();
  post.mockClear();
  invalidateQueries.mockClear();
  useQueryMock.mockImplementation((options: any) => {
    if (options.queryKey?.[0] === "view-details") {
      return {
        data: {
          type: "seller",
          data: { ...sellerRow, phone_number: "+201000000000", country: "EG", isBlocked: false, isDeleted: false },
          verificationStatusUnreadable: unreadable,
          totalShopSales: 0,
          uniqueBuyersCount: 0,
          totalProductValue: 0,
          totalPurchasesAnalytics: 0,
        },
        isLoading: false,
        error: null,
      };
    }
    return {
      data: { users: [], sellers: [sellerRow], meta: { totalUsers: 0, totalSellers: 1, totalPages: 1 } },
      isLoading: false,
      error: null,
    };
  });
});

it("names the stored value and offers the repair, instead of a status it cannot render", async () => {
  render(<UsersPage />);

  fireEvent.click(screen.getByRole("button", { name: "View details" }));

  await waitFor(() => expect(screen.getByText(/Verification record cannot be read/)).toBeTruthy());
  // The value that is actually stored, on screen, before anything is chosen.
  expect(screen.getByText("Verified")).toBeTruthy();
  // The repair offers only the values this build knows.
  const select = screen.getByRole("combobox", { name: "" }) as HTMLSelectElement;
  const offered = Array.from(select.querySelectorAll("option")).map((o) => o.value);
  expect(offered).toEqual(["None", "Pending", "Approved", "Rejected", "RequiresResubmission"]);

  fireEvent.change(select, { target: { value: "RequiresResubmission" } });
  fireEvent.click(screen.getByRole("button", { name: "Repair" }));

  await waitFor(() =>
    expect(post).toHaveBeenCalledWith(
      "/admin/api/sellers/s1/verification-status",
      { verificationStatus: "RequiresResubmission" },
      { withCredentials: true }
    )
  );
});

it("re-reads the seller when the repair is refused, so the panel is not left on the row the refusal is about", async () => {
  // The refusal says the stored value could not be read. Leaving the panel on the row it read
  // before is the same defect as a refused cancel leaving a live Cancel button: the screen knows
  // the write failed, and the row under the message is the thing the message is about.
  post.mockRejectedValueOnce({
    response: { data: { message: "The stored verification status could not be read, so nothing was written." } },
  });

  render(<UsersPage />);
  fireEvent.click(screen.getByRole("button", { name: "View details" }));
  await waitFor(() => expect(screen.getByText(/Verification record cannot be read/)).toBeTruthy());

  fireEvent.click(screen.getByRole("button", { name: "Repair" }));

  await waitFor(() =>
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["view-details", "seller", "s1"],
    })
  );
});
