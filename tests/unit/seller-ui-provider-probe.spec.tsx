/**
 * @jest-environment jsdom
 */
// The seller app's root provider asks "who is the seller" on every page. On the
// sign-in routes there is nothing to ask about - AuthGuard skips the probe there
// and renders the page - so the root one was the only request, and it went out
// with whatever session another app had left in the shared cookie jar. That is
// the request the UI run saw answered 403 on the login screen once a role denial
// became a 403 instead of a 401.
//
// This pins both halves of the fix: no probe on a sign-in route, and the probe
// still fires as soon as the app is on a page that needs it.

const mockPathname: { current: string } = { current: "/login" };

jest.mock("next/navigation", () => ({
  usePathname: () => mockPathname.current,
  useRouter: () => ({
    push: jest.fn(),
    replace: jest.fn(),
    prefetch: jest.fn(),
    back: jest.fn(),
  }),
}));

jest.mock("../../apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  setToastFunction: jest.fn(),
  default: {
    get: jest.fn(async () => ({ data: { seller: null } })),
    post: jest.fn(),
    direct: { get: jest.fn() },
  },
}));

jest.mock("../../apps/seller-ui/src/context/web-socket-context", () => ({
  __esModule: true,
  WebSocketProvider: ({ children }: any) => children,
}));

import React from "react";
import { render, waitFor, cleanup } from "@testing-library/react";
import Providers from "../../apps/seller-ui/src/app/provider";

const sellerClient = require("../../apps/seller-ui/src/utils/axiosInstance").default;
const probe = () => sellerClient.get as jest.Mock;
const probed = () =>
  probe().mock.calls.some((call) => String(call[0]).includes("/api/logged-in-seller"));

afterEach(() => {
  cleanup();
  probe().mockClear();
  mockPathname.current = "/login";
});

// jsdom has no matchMedia; the toast provider asks it whether the screen is narrow.
beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
});

it("does not ask who the seller is while the app is on /login", async () => {
  mockPathname.current = "/login";
  const { container } = render(
    <Providers>
      <div>sign in</div>
    </Providers>,
  );

  // Long enough for a query that was going to fire to have fired.
  await new Promise((resolve) => setTimeout(resolve, 100));

  expect(probed()).toBe(false);
  // The page still renders: the probe is skipped, the app is not.
  expect(container.textContent).toContain("sign in");
});

it("still asks on /dashboard", async () => {
  mockPathname.current = "/dashboard";
  render(
    <Providers>
      <div>dashboard</div>
    </Providers>,
  );

  await waitFor(() => expect(probed()).toBe(true));
  expect(probe().mock.calls[0][0]).toBe("/api/logged-in-seller");
});

it.each(["/signup", "/forgot-password"])(
  "does not ask on %s either",
  async (route) => {
    mockPathname.current = route;
    render(
      <Providers>
        <div>public page</div>
      </Providers>,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(probed()).toBe(false);
  },
);

it("treats a trailing slash as the same page", async () => {
  mockPathname.current = "/login/";
  render(
    <Providers>
      <div>sign in</div>
    </Providers>,
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(probed()).toBe(false);
});
