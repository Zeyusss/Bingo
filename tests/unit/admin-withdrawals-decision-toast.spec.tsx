/**
 * @jest-environment jsdom
 */
// Site 3 of the failed-write cut: the withdrawals decision reports a failure as a toast as well as
// a panel line. The toast is the surface an operator actually reads when the panel is behind a
// closed modal, and it is the one they cannot scroll back to - so a stale sentence there is
// invisible a moment later.
//
// A shared constant proves the sentence is shared. It does not prove this site's onError reaches
// it, which is why the case drives the mutation's own handler rather than reading the import.
const toastError = jest.fn();
jest.mock("react-hot-toast", () => ({
  toast: { success: jest.fn(), error: (...args: any[]) => toastError(...args) },
}));

const mutations: any[] = [];
jest.mock("@tanstack/react-query", () => ({
  useQuery: () => ({
    data: { rows: [], asOf: null, hasMore: false, retiredRailCount: 0, withdrawalsOpen: true },
    isLoading: false,
    isPending: false,
    isError: false,
    fetchStatus: "idle",
    refetch: jest.fn(),
  }),
  useMutation: (options: any) => {
    mutations.push(options);
    return { mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false };
  },
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/withdrawals",
}));

import React from "react";
import { render, cleanup } from "@testing-library/react";
import WithdrawalsPage from "../../apps/admin-ui/src/app/dashboard/withdrawals/page";

afterEach(() => {
  cleanup();
  toastError.mockClear();
  mutations.length = 0;
});

it("toasts the unconfirmed sentence, not the old claim, when the decision's reply never came back", () => {
  render(React.createElement(WithdrawalsPage));

  const decide = mutations.find((options) => typeof options?.onError === "function" && options?.mutationFn);
  expect(decide).toBeTruthy();
  // No response at all: every API response carries a message, so this is the only shape that
  // reaches the fallback - a 500 with a body would pass for the wrong reason.
  decide.onError(Object.assign(new Error("Network Error"), { response: undefined }));

  expect(toastError).toHaveBeenCalledWith(
    "We could not confirm this was recorded. Reload and check before trying again.",
  );
  expect(toastError).not.toHaveBeenCalledWith("Nothing was changed.");
});
