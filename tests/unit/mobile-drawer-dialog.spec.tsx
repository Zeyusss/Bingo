/**
 * @jest-environment jsdom
 */
// Row 4170: the mobile drawer is a dialog in its comment and not in the DOM.
//
// The panel carries `aria-hidden={!isOpen}` so a closed drawer is out of the tree, and that is the
// half that worked. Open, it was an ordinary `div`: no role, no `aria-modal`, so a screen reader
// reads the page behind it as though it were still the current surface - the reader can walk out of
// the drawer into the catalogue underneath without ever leaving it, which is the opposite of what a
// modal panel is for. The close control already says "Close menu" and the opener "Open menu", so the
// panel's own name is "Menu".
//
// The two states are asserted as a pair because either alone is wrong: a role that stays when the
// drawer closes describes a dialog that is not there, and `aria-modal` on a hidden element is the
// same claim about a surface nobody can see.
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(async () => ({ data: { categories: [] } })), post: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/products",
}));
jest.mock("apps/user-ui/src/hooks/useUser", () => ({ __esModule: true, default: () => ({ user: null }) }));
jest.mock("apps/user-ui/src/shared/components/homepage/TopBar", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/widgets/CategoryBar", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/widgets/MobileBottomNav", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/components/notifications/NotificationDropdown", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/components/profile/UserProfileDropdown", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/user-ui/src/styles/root.css", () => ({}));

import React from "react";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import Header from "../../apps/user-ui/src/shared/widgets/Header";

const drawer = (container: HTMLElement) =>
  container.querySelector('[data-layer="drawer"]') as HTMLElement | null;

afterEach(cleanup);

it("is not a dialog while it is closed, and is out of the tree", () => {
  const { container } = render(React.createElement(Header));
  const panel = drawer(container)!;
  expect(panel.getAttribute("aria-hidden")).toBe("true");
  expect(panel.getAttribute("role")).toBeNull();
  expect(panel.getAttribute("aria-modal")).toBeNull();
});

it("is a named modal dialog while it is open", () => {
  const { container } = render(React.createElement(Header));
  fireEvent.click(screen.getByLabelText("Open menu"));

  const panel = drawer(container)!;
  expect(panel.getAttribute("aria-hidden")).toBe("false");
  expect(panel.getAttribute("role")).toBe("dialog");
  expect(panel.getAttribute("aria-modal")).toBe("true");
  // A dialog without a name is announced as an unnamed group, which is the state this row is about
  // one step earlier: the panel has to say what it is.
  expect(panel.getAttribute("aria-label")).toBe("Menu");
  expect(screen.getByRole("dialog", { name: "Menu" })).toBe(panel);
});

it("stops being a dialog when it closes again", () => {
  const { container } = render(React.createElement(Header));
  fireEvent.click(screen.getByLabelText("Open menu"));
  fireEvent.click(screen.getByLabelText("Close menu"));

  const panel = drawer(container)!;
  expect(panel.getAttribute("aria-hidden")).toBe("true");
  expect(panel.getAttribute("role")).toBeNull();
  expect(panel.getAttribute("aria-modal")).toBeNull();
});
