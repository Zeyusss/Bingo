/**
 * @jest-environment jsdom
 */
// The delivery screen had no entry in the admin sidebar, so /dashboard/shipping was reachable only by
// typing the URL. It surfaced when the operator asked where the shipping methods were - a screen that
// exists, works, and cannot be found is a screen that does not exist for the person who needs it.
import { render, screen, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

jest.mock("next/navigation", () => ({ usePathname: () => "/dashboard/shipping" }));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => (
    <a href={typeof href === "string" ? href : "#"} {...rest}>
      {children}
    </a>
  ),
}));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }));
jest.mock("apps/admin-ui/src/hooks/useAdmin", () => ({
  __esModule: true,
  default: () => ({ admin: { name: "An admin" }, isLoading: false }),
  setAdminLoggingOut: jest.fn(),
}));
jest.mock("apps/admin-ui/src/hooks/useSidebar", () => ({
  __esModule: true,
  default: () => ({ activeSidebar: "/dashboard/shipping", setActiveSidebar: jest.fn(), isCollapsed: false }),
}));
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(async () => ({ data: {} })), post: jest.fn() },
  setLoggingOut: jest.fn(),
}));
jest.mock("packages/ui", () => ({ Logo: () => <span>logo</span> }));
jest.mock("../../apps/admin-ui/src/app/assets/icons/home", () => ({
  __esModule: true,
  default: () => <span>home</span>,
}));
jest.mock("../../apps/admin-ui/src/app/assets/icons/payment", () => ({
  __esModule: true,
  default: () => <span>payment</span>,
}));

import Sidebar from "../../apps/admin-ui/src/app/shared/components/sidebar";

afterEach(cleanup);

describe("the admin sidebar", () => {
  it("has an entry for the delivery screen", () => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Sidebar />
      </QueryClientProvider>,
    );

    const link = screen.getByRole("link", { name: /delivery/i });
    expect(link.getAttribute("href")).toBe("/dashboard/shipping");
  });

  it("marks it active when the delivery screen is the one open", () => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Sidebar />
      </QueryClientProvider>,
    );

    // The token compared as a token, not as a substring: `bg-red-500` exists elsewhere in the tree and
    // contains `bg-red-50`, so a `toContain` on `className` passes on a class this case does not name.
    // A guard that names a class by prefix is the same defect one call site over.
    expect(screen.getByRole("link", { name: /delivery/i }).classList.contains("bg-red-50")).toBe(true);
    expect(screen.getByRole("link", { name: /delivery/i }).classList.contains("bg-red-500")).toBe(false);
  });
});
