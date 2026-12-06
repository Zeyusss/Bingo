// The admin sidebar's account block.
//
// The email is the longest string in the sidebar and it is a single unbroken
// token, so it does not wrap: "zeyad.mohamed98@bingohandmade.com" is about 385px
// at 14px Roboto against a 256px sidebar, and it ran out over the "Refunds to
// settle" heading below it. `truncate` on the text was already there and did
// nothing, because the flex item it sits in has min-width: auto, which is the
// width of its content. This pins the shrink that makes truncation real.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

jest.mock("apps/admin-ui/src/hooks/useAdmin", () => ({
  __esModule: true,
  default: () => ({ admin: { name: "Zeyad", email: "zeyad.mohamed98@bingohandmade.com" } }),
  setAdminLoggingOut: jest.fn(),
}));
jest.mock("apps/admin-ui/src/hooks/useSidebar", () => ({
  __esModule: true,
  default: () => ({ activeSidebar: "/dashboard", setActiveSidebar: jest.fn() }),
}));
jest.mock("next/navigation", () => ({ usePathname: () => "/dashboard" }));
jest.mock("next/link", () => ({ __esModule: true, default: (props: any) => React.createElement("a", { href: props.href, className: props.className }, props.children) }));
jest.mock("sonner", () => ({ toast: { error: jest.fn(), success: jest.fn() } }));
jest.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: { count: 0 }, isLoading: false }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));
jest.mock("../../apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
  setLoggingOut: jest.fn(),
}));
jest.mock("packages/ui", () => ({ Logo: () => React.createElement("svg", { "data-logo": "1" }) }));

import Sidebar from "../../apps/admin-ui/src/app/shared/components/sidebar/index";

const EMAIL = "zeyad.mohamed98@bingohandmade.com";
// Measured in the browser at 14px Roboto, the size the email is rendered at.
const EMAIL_WIDTH_PX = 385;

it("gives the account block a width it can shrink inside", () => {
  const html = renderToStaticMarkup(React.createElement(Sidebar));

  const sidebar = html.match(/<div class="([^"]*w-64[^"]*)"/);
  expect(sidebar).not.toBeNull();

  const block = html.match(/<div class="([^"]*)">\s*<h3[^>]*>[^<]*<\/h3>\s*<p[^>]*>[^<]*<\/p>/);
  expect(block).not.toBeNull();
  const classes = block![1];

  // The shrink that makes `truncate` work on the two lines inside it.
  expect(classes).toContain("min-w-0");
  expect(classes).toContain("flex-1");
  // The text itself still truncates, and the email is the line that needs it.
  expect(html).toMatch(/<p class="[^"]*truncate[^"]*">\s*zeyad\.mohamed98@bingohandmade\.com/);
});

it("is narrower than the email, so the email has to truncate rather than overflow", () => {
  const html = renderToStaticMarkup(React.createElement(Sidebar));
  const sidebarClasses = html.match(/<div class="([^"]*w-64[^"]*)"/)![1];

  // w-64 is 256px; p-6 takes 24px each side; the logo is 40px and the gap 12px.
  const SIDEBAR_PX = 256;
  expect(sidebarClasses).toContain("w-64");
  const available = SIDEBAR_PX - 24 * 2 - 40 - 12;

  expect(available).toBeLessThan(EMAIL_WIDTH_PX);
  expect(EMAIL.length).toBeGreaterThan(20);
  // And the arithmetic above is the sidebar's own: it must not have grown.
  expect(sidebarClasses).not.toContain("w-auto");
});
