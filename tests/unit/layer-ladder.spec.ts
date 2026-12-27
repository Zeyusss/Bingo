/**
 * @jest-environment jsdom
 */
// The layer ladder, and the one piece of geometry it exists for.
//
// The tree had six `z-[9999]` sites and fifty-odd `z-50` ones, so two surfaces that had to be above
// one another were ordered by whichever number somebody typed. At 390 with the drawer open and a
// failure toast on screen, the toast lost to the drawer's tab strip at the same 9999 - it covered
// 23 of the strip's 38 pixels and won only by render order.
//
// These cases pin three things: the ladder is a ladder rather than nine numbers that happen to
// differ; surfaces that need the same layer get it from the same name; and the toast's top edge
// clears the strip while the drawer is open.
import React from "react";
import { render, act, cleanup } from "@testing-library/react";

let toasterProps: any = null;
jest.mock("react-hot-toast", () => ({
  Toaster: (props: any) => {
    toasterProps = props;
    return null;
  },
}));

import {
  LAYER,
  LAYER_ORDER,
  DRAWER_TAB_STRIP,
  LAYER_GAP,
  TOAST_TOP_BASE,
  isDrawerOpen,
  setDrawerOpen,
  subscribeDrawerOpen,
  toastTopInset,
} from "../../packages/utils/layers";
import ToastProvider from "../../apps/user-ui/src/shared/providers/ToastProvider";

afterEach(() => {
  cleanup();
  setDrawerOpen(false);
});

it("is a ladder: every named layer is above the one before it", () => {
  // The order is the module's own list, so a name added at the wrong rung fails here rather than in
  // whichever screen happens to open above another.
  expect([...LAYER_ORDER].sort((a, b) => LAYER[a] - LAYER[b])).toEqual([...LAYER_ORDER]);
  for (let i = 1; i < LAYER_ORDER.length; i++) {
    expect(LAYER[LAYER_ORDER[i]]).toBeGreaterThan(LAYER[LAYER_ORDER[i - 1]]);
  }
  // And the rungs that carry a rule rather than only an order.
  expect(LAYER.backdrop).toBeLessThan(LAYER.drawer);
  expect(LAYER.drawer).toBeLessThan(LAYER.modal);
  // The re-authentication prompt answers a refusal on a money route, and it is opened from the axios
  // interceptor, so it can appear over the modal that triggered it: it has to clear `modal` and stay
  // under `toast`, which is the layer a failure message arrives on.
  expect(LAYER.modal).toBeLessThan(LAYER.prompt);
  expect(LAYER.prompt).toBeLessThan(LAYER.toast);
  expect(LAYER.modal).toBeLessThan(LAYER.toast);
  expect(LAYER.toast).toBeLessThan(LAYER.tooltip);
});

it("gives two surfaces that need the same layer the same name", () => {
  // Read from the sources rather than retyped: the point is that both cards and both floating notices
  // ask for a layer by name, so the next surface of the same kind inherits the rung instead of
  // choosing a number. A literal anywhere in these files is the defect coming back.
  const fs = require("fs");
  const path = require("path");
  const root = path.resolve(__dirname, "../..");
  const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

  const cards = read("apps/user-ui/src/shared/components/cards/product-card.tsx");
  expect(cards.match(/LAYER\.tooltip/g) || []).toHaveLength(2);

  const notices = [
    "apps/user-ui/src/shared/components/comparison/AbandonmentRecoveryPrompt.tsx",
    "apps/user-ui/src/shared/components/comparison/ComparisonNotifications.tsx",
  ].map(read);
  for (const notice of notices) expect(notice).toContain("LAYER.toast");

  const drawer = read("apps/user-ui/src/shared/widgets/SidebarMobile.tsx");
  expect(drawer).toContain("LAYER.backdrop");
  expect(drawer).toContain("LAYER.drawer");

  const modal = read("apps/user-ui/src/shared/components/search/SearchFiltersModal.tsx");
  expect(modal).toContain("LAYER.modal");

  // The header is the one this cut moved a surface *down*: at a literal 50 it sat above the drawer's
  // scrim, so the cart and account controls stayed lit and tappable through the open drawer. It is
  // chrome, and chrome is below the backdrop.
  const header = read("apps/user-ui/src/shared/widgets/Header.tsx");
  expect(header).toContain("LAYER.chrome");
  expect(LAYER.chrome).toBeLessThan(LAYER.backdrop);
  expect(LAYER.chrome).toBeLessThan(LAYER.drawer);

  // The class the header was one of. Moving the scrim down from 9998 to the backdrop rung put every
  // surface that used to sit under it above it, so the ones that are on screen with the drawer are
  // read here rather than found one component at a time: the bottom bar is chrome like the header, and
  // the three floating controls are above the page and below the scrim.
  const bottomNav = read("apps/user-ui/src/shared/widgets/MobileBottomNav.tsx");
  expect(bottomNav).toContain("LAYER.chrome");
  // Page-level controls: the app's own bars belong over them, which is the point of moving them here.
  for (const floating of [
    "apps/user-ui/src/shared/components/homepage/ScrollToTopButton.tsx",
    "apps/user-ui/src/shared/components/cart/FloatingCartButton.tsx",
  ]) {
    expect(read(floating)).toContain("LAYER.popover");
  }
  // The cart is two rungs, because it answers two questions at once: its scrim leaves the app's bars
  // live (the menu button has to open the drawer over the cart) and its panel sits above them (the
  // header painted across the panel's title and its close control when it did not).
  const cart = read("apps/user-ui/src/shared/components/cart/SideCart.tsx");
  // Which element carries which rung, not only that both appear: the failure this pins is the scrim
  // moving up beside the panel, which kills the menu button while the cart is open and would pass a
  // case that only counted the names.
  const scrimAt = cart.indexOf("bg-black");
  const scrimTag = cart.slice(cart.lastIndexOf("<div", scrimAt), cart.indexOf("/>", scrimAt) + 2);
  expect(scrimTag).toContain("LAYER.scrim");
  expect(scrimTag).not.toContain("LAYER.sheet");
  const panelAt = cart.indexOf("max-w-md");
  const panelTag = cart.slice(cart.lastIndexOf("<div", panelAt), panelAt + 40);
  expect(panelTag).toContain("LAYER.sheet");
  expect(panelTag).not.toContain("LAYER.scrim");

  // And the property the two rungs depend on: no positioned ancestor between either element and the
  // body. `position: fixed` creates a stacking context even at `z-index: auto`, so a fixed wrapper
  // holding both children puts their rungs inside it and the panel never competes with the header -
  // measured on the stack, the panel at 35, 1000 and 9999 all left the header painting over it.
  expect(cart).not.toContain("inset-0 overflow-hidden");
  expect(scrimTag).toContain("fixed inset-0");
  expect(panelTag).toContain("fixed right-0 top-0");
  // At 390 the panel is w-full max-w-md, so it covers the header outright and no ordering makes the
  // menu button tappable through it; that is the frame's question at 768, where the panel is narrower
  // than the viewport. What the source can hold is the panel's width and the rung order.
  expect(cart).toContain("w-full max-w-md");

  // The whole chain, not two pairs: a rung is pinned by the name it sits between, so moving any one of
  // these to a neighbouring rung fails here rather than in whichever screen paints over which.
  expect(LAYER.popover).toBeLessThan(LAYER.scrim);
  expect(LAYER.scrim).toBeLessThan(LAYER.chrome);
  expect(LAYER.chrome).toBeLessThan(LAYER.sheet);
  expect(LAYER.sheet).toBeLessThan(LAYER.backdrop);
  expect(LAYER.backdrop).toBeLessThan(LAYER.drawer);
});

it("keeps the toast clear of the drawer's tab strip at 390", () => {
  // The measurement the cut was waiting on: header 76, tab strip 38 from y61, gap 8. Closed, the toast
  // starts at the header; open, below the strip - never inside it.
  expect(toastTopInset(false)).toBe(TOAST_TOP_BASE);
  expect(toastTopInset(true)).toBe(TOAST_TOP_BASE + DRAWER_TAB_STRIP + LAYER_GAP);
  expect(toastTopInset(true)).toBe(122);
  // Stated as the rule rather than only as the number: the toast's top edge is at or below the strip's
  // bottom edge plus the gap.
  expect(toastTopInset(true)).toBeGreaterThanOrEqual(TOAST_TOP_BASE + DRAWER_TAB_STRIP + LAYER_GAP);
});

it("moves the toaster when the drawer opens, through the store the drawer writes", () => {
  // jsdom has no layout: the phone breakpoint is what the provider reads, and it is stubbed so the
  // inset is the one under test.
  window.matchMedia = jest.fn().mockImplementation((query: string) => ({
    matches: true,
    media: query,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
  })) as any;

  render(React.createElement(ToastProvider, null, React.createElement("div", null, "page")));
  expect(toasterProps.containerStyle.top).toBe(TOAST_TOP_BASE);
  // The sixth site: the toaster is the one whose number the library writes, and its default is 9999 -
  // above the tooltips the ladder puts at the top rung. The layer has to come from LAYER.toast.
  expect(toasterProps.containerStyle.zIndex).toBe(LAYER.toast);
  expect(toasterProps.containerStyle.zIndex).not.toBe(9999);

  act(() => {
    setDrawerOpen(true);
  });
  expect(isDrawerOpen()).toBe(true);
  expect(toasterProps.containerStyle.top).toBe(122);
  // The layer does not move with the inset: it is the same rung in both states.
  expect(toasterProps.containerStyle.zIndex).toBe(LAYER.toast);

  act(() => {
    setDrawerOpen(false);
  });
  expect(toasterProps.containerStyle.top).toBe(TOAST_TOP_BASE);
});

it("tells every subscriber when the drawer changes, and only when it changes", () => {
  const seen: boolean[] = [];
  const unsubscribe = subscribeDrawerOpen(() => seen.push(isDrawerOpen()));
  setDrawerOpen(true);
  setDrawerOpen(true);
  setDrawerOpen(false);
  unsubscribe();
  setDrawerOpen(true);
  // Three writes, two changes: the store does not wake the toaster for a state it is already in, and
  // an unsubscribed listener hears nothing.
  expect(seen).toEqual([true, false]);
});
