/**
 * @jest-environment jsdom
 */
// Row 303, the login half. Clearing the latches inside handleLogout only covers
// the case where nothing navigated; the other half is the path that starts a new
// session. This pins that a successful admin login clears both "a logout is in
// progress" flags - the interceptor's and the hook's - before the dashboard is
// reached, so a session that replaces a sign-out on "/" is a session that can
// still refresh.
import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const setLoggingOut = jest.fn();
jest.mock("../../apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
  setLoggingOut: (...args: any[]) => setLoggingOut(...args),
}));

const setAdminLoggingOut = jest.fn();
const refetch = jest.fn();
jest.mock("../../apps/admin-ui/src/hooks/useAdmin", () => ({
  __esModule: true,
  default: () => ({ admin: null, isLoading: false, refetch }),
  setAdminLoggingOut: (...args: any[]) => setAdminLoggingOut(...args),
}));

const replace = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ replace }) }));
jest.mock("packages/ui", () => ({ Modal: () => null }));
jest.mock("packages/ui/components/inputs", () => ({
  __esModule: true,
  default: (props: any) => <input {...props} />,
}));
jest.mock("axios", () => ({
  __esModule: true,
  default: { post: jest.fn(async () => ({ data: { user: { id: "admin-1" } } })) },
}));

import AdminLoginPage from "../../apps/admin-ui/src/app/page";

it("clears both logout latches when a login succeeds", async () => {
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <AdminLoginPage />
    </QueryClientProvider>,
  );

  fireEvent.change(screen.getByPlaceholderText("Support@bingo.com"), {
    target: { value: "admin@bingo.test" },
  });
  fireEvent.change(screen.getByPlaceholderText("***********"), {
    target: { value: "correct horse battery" },
  });
  fireEvent.submit(document.querySelector("form") as HTMLFormElement);

  await waitFor(() => expect(setLoggingOut).toHaveBeenCalledWith(false));
  expect(setAdminLoggingOut).toHaveBeenCalledWith(false);
  expect(refetch).toHaveBeenCalled();
  expect(replace).toHaveBeenCalledWith("/dashboard");
});
