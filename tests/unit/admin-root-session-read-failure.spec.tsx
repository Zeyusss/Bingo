/**
 * @jest-environment jsdom
 */
// Row 3856: the admin root page rendered nothing for a failed session read.
//
// The page reads the session through `useAdmin` and shows the login form whenever there is no
// admin. A 500 on that read is not "nobody is signed in" - the question was never answered - but
// the page could not tell the two apart, so an admin who was still signed in was asked for their
// password again with nothing saying why. #2668 then quieted the session read, which took away the
// toast that had been the only notice.
//
// The page now reads `isError` and asks `isAdminAuthFailure` what kind of failure it was: a 400,
// 401 or 403 is the server saying there is no session, and anything else is a read that failed.
// Only the second gets a sentence, and the sentence offers the one control the page has - the
// same read, asked again.
import { render, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn(), refresh: jest.fn() }),
  usePathname: () => "/",
}));

const mockRefetch = jest.fn();
const mockAdminState: { value: any } = { value: null };
jest.mock("apps/admin-ui/src/hooks/useAdmin", () => {
  const actual = jest.requireActual("apps/admin-ui/src/hooks/useAdmin");
  return {
    __esModule: true,
    // The real predicate, so the spec holds the boundary rather than a copy of it.
    isAdminAuthFailure: actual.isAdminAuthFailure,
    setAdminLoggingOut: jest.fn(),
    default: () => mockAdminState.value,
  };
});

import Page from "../../apps/admin-ui/src/app/page";

const NOTICE = /could not check whether you are already signed in/i;

const mount = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <Page />
    </QueryClientProvider>,
  );
  return client;
};

const setAdmin = (state: Record<string, unknown>) => {
  mockAdminState.value = { admin: null, isLoading: false, isError: false, error: null, refetch: mockRefetch, ...state };
};

const notice = () => document.querySelector('[role="status"]');

afterEach(() => {
  cleanup();
  mockRefetch.mockReset();
  mockAdminState.value = null;
});

it("says so when the session read failed, instead of looking signed out", async () => {
  setAdmin({ isError: true, error: { response: { status: 500 } } });
  mount();
  await waitFor(() => expect(notice()).toBeTruthy());
  expect(notice()?.textContent ?? "").toMatch(NOTICE);
});

it("offers the same read again, and calls it", async () => {
  setAdmin({ isError: true, error: { response: { status: 500 } } });
  mount();
  await waitFor(() => expect(notice()).toBeTruthy());
  const retry = Array.from(notice()!.querySelectorAll("button")).find((b) => /try again/i.test(b.textContent ?? ""));
  expect(retry).toBeTruthy();
  retry!.click();
  await waitFor(() => expect(mockRefetch).toHaveBeenCalled());
});

it("stays quiet when the server said there is no session", async () => {
  // 400, 401 and 403 are the server answering the question. Rendering a failure notice over a
  // signed-out admin would be the same defect in the other direction.
  for (const status of [400, 401, 403]) {
    setAdmin({ isError: true, error: { response: { status } } });
    mount();
    await waitFor(() => expect(notice()).toBeFalsy());
    cleanup();
  }
});

it("stays quiet on a session that answered, and on a read still in flight", async () => {
  setAdmin({});
  mount();
  await waitFor(() => expect(notice()).toBeFalsy());
  cleanup();

  setAdmin({ isLoading: true });
  mount();
  await waitFor(() => expect(notice()).toBeFalsy());
});
