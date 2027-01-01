"use client";
import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { X, Search, ChevronRight } from "lucide-react";
import { CATEGORY_OPTIONS } from "@packages/libs/validation/categories";
import { useEscapeToClose } from "../../hooks/useEscapeToClose";
import { LAYER, setDrawerOpen } from "@packages/utils/layers";
import { lockBodyScroll } from "@packages/utils/body-scroll-lock";

// Named by canonical slug, never by a typed label. The label comes from the same list the seller
// form and the product filter use (packages/libs/validation/categories.ts), so it cannot drift
// from them, and the slug is what `/products?categories=` resolves. The list used to be eleven
// hand-typed labels, and two of them - "Accessories" and "Woodwork" - were neither a slug nor a
// canonical label: the resolver passes anything else through unchanged and the filter is an exact
// match, so those two taps returned an empty page. "Clothing" and "Clothing & Fashion" sat
// adjacent and were one destination under two names.
//
// The subset and its order are an editorial choice; the vocabulary is not. A slug that is not in
// CATEGORY_OPTIONS is caught by mobile-drawer-categories.spec.tsx rather than shipped.
//
// Editorial means chosen, not unexamined, so every canonical category is accounted for: it is in the
// drawer, or it is in PHONE_DRAWER_EXCLUSIONS with the reason it is out. A category that is in
// neither is a finding, and so is an exclusion for a category the vocabulary no longer has - so the
// next person to add one has to decide rather than inherit an omission nobody can see.
export const CATEGORY_SLUGS = [
  "jewelry",
  "clothing",
  "home_decor",
  "art",
  "toys",
  "bags",
  "ceramics",
  "furniture",
  "knitting",
  // Added when the exclusion list was written: each of these is a kind of goods the nine above
  // already carry a peer of, so leaving them out was an omission rather than a judgement.
  "craft_supplies",
  "beauty",
  "stationery",
  "vintage",
  "candles",
  "bath",
  "leather",
  "pet_supplies",
  "calligraphy",
  "metalwork",
  "glass",
  "food",
  "plants",
  "digital",
] as const;

/**
 * The canonical categories the phone drawer does not carry, each with why.
 *
 * The rule, so the next exclusion can be judged rather than argued: a category is out only when it
 * is not a kind of goods. How something ships is a fact about the product and belongs on the
 * product, never on the navigation - if Bingo lists Food, a buyer on a phone has to be able to reach
 * Food, and hiding the category would not make the food ship better.
 */
export const PHONE_DRAWER_EXCLUSIONS: Record<string, string> = {
  seasonal: "a shelf that rotates with the season, where the drawer is the list that does not",
  weddings: "an occasion a buyer shops for, where every other entry is a kind of goods",
};

const categories = CATEGORY_SLUGS.flatMap((slug) => {
  const option = CATEGORY_OPTIONS.find((entry) => entry.value === slug);
  return option ? [{ slug, label: option.label }] : [];
});

// Every entry here has to be a route that exists. The drawer used to carry the theme's menu -
// /demos, /showrooms and /gift-cards, none of which is a page, and /about, which is /about-us - so a
// phone could reach four 404s the desktop never linked to. What is left is the desktop chrome
// (Policies, About, Founder, Contact) plus the two ways into the catalogue.
const menuItems = [
  { label: "Home", path: "/" },
  { label: "Shop", path: "/products" },
  { label: "Offers", path: "/offers" },
  { label: "Policies", path: "/policies" },
  { label: "About", path: "/about-us" },
  { label: "Founder", path: "/our-team" },
  { label: "Contact", path: "/contact" },
];

const SidebarMobile = ({
  isOpen,
  onClose,
}: {
  isOpen: boolean;
  onClose: () => void;
}) => {
  const [activeTab, setActiveTab] = useState<"categories" | "menu">("categories");
  const router = useRouter();

  const handleCategoryClick = (categorySlug: string) => {
    router.push(`/products?categories=${encodeURIComponent(categorySlug)}`);
    onClose();
  };

  // Escape closes the drawer, from the one hook the two filter panels also use. A panel that can
  // only be dismissed by hitting a target the width of a thumb is a panel a keyboard user cannot
  // leave.
  useEscapeToClose(isOpen, onClose);

  // The toaster sits above this drawer and has to clear its tab strip while the drawer is open, so
  // the drawer tells the store rather than the provider reaching into it.
  useEffect(() => {
    setDrawerOpen(isOpen);
    return () => setDrawerOpen(false);
  }, [isOpen]);

  // The page behind the drawer does not scroll while the drawer is open.
  //
  // It did: at 390x844 a 600px wheel over the panel took window.scrollY from 0 to 600 and left every
  // category row exactly where it was, because the panel itself was not a scroller - its computed
  // overflow was `visible` and its content ran 983px down a 844px panel. So the one gesture a person
  // uses to reach the end of a list moved the catalogue behind it instead, and the last categories
  // were reachable by nothing. The lock and the scroll container are one fix: a panel that scrolls
  // over a page that also scrolls is two scrollers, which is the state this replaces.
  //
  // The drawer is a dialog for a keyboard as well as a panel for a thumb: focus goes in when it
  // opens, Tab cycles inside it, and it goes back to whatever opened it when it closes. Without
  // this the panel is `invisible` to a pointer but its rows are still in the tab order behind a
  // backdrop, so Tab walked out to the page the drawer was covering.
  //
  // The rows below are buttons rather than `li` with an onClick, and the two halves are one change:
  // a trap over rows a keyboard cannot reach would hold focus on the scroll band and nothing else.
  const panelRef = useRef<HTMLDivElement | null>(null);
  const returnFocusTo = useRef<HTMLElement | null>(null);
  const focusableInPanel = () => {
    const panel = panelRef.current;
    if (!panel) return [];
    // No visibility filter: the effect only runs while the drawer is open, and the selectors above
    // already exclude a disabled control. `offsetParent` would have been the obvious filter and is
    // always null under jsdom, which is where the case that pins this runs.
    return Array.from(
      panel.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    );
  };
  useEffect(() => {
    if (!isOpen) return;
    if (typeof document === "undefined") return;
    if (!panelRef.current) return;
    returnFocusTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // One frame later, not in the same commit. The panel becomes visible with the class change, and
    // a browser asked to focus an element that was hidden a moment ago refuses it - which is what
    // the keyboard walk found: focus stayed on the opener, so the first Tab landed on the page
    // behind the drawer and the trap only engaged after a reader had already left it. The panel
    // itself is the fallback and carries tabIndex -1 so it can hold focus when no control is there.
    // `requestAnimationFrame` where it exists and a timeout where it does not, so the deferral is the
    // same one frame and an environment without it still focuses rather than throwing.
    //
    // Each one is called here, not carried and called later: `window.requestAnimationFrame` and
    // `window.setTimeout` are WebIDL operations that check what they were called on, and a reference
    // stored in an object and invoked as `schedule.run(...)` arrives with the object as its receiver.
    // Chrome refuses that with `Illegal invocation` - thrown inside an effect, which takes the tree
    // down rather than leaving focus where it was. The wrappers keep the call on the global.
    const runFrame =
      typeof requestAnimationFrame === "function"
        ? (fn: FrameRequestCallback) => requestAnimationFrame(fn)
        : (fn: FrameRequestCallback) => setTimeout(fn, 0) as unknown as number;
    const cancelFrame =
      typeof cancelAnimationFrame === "function" ? (id: number) => cancelAnimationFrame(id) : (id: number) => clearTimeout(id);
    // Focus is retried rather than attempted once. `focus()` on an element that is not yet rendered
    // is refused silently - it does not throw, it simply focuses nothing - and the panel's
    // `visibility` is exactly what is changing while this runs. A single attempt at one frame is a
    // guess about when the style has landed: at the first frame of a transition the progress is 0,
    // so a `visibility` that is transitioning still computes `hidden`, and the call does nothing.
    // The loop stops the moment focus is inside the panel and gives up after twenty frames (about a
    // third of a second) instead of leaving a callback running for the life of the drawer.
    let attempts = 0;
    let frame = 0;
    const tryFocus = () => {
      const panel = panelRef.current;
      if (!panel || attempts >= 20) return;
      attempts += 1;
      (focusableInPanel()[0] ?? panel).focus();
      if (panel.contains(document.activeElement)) return;
      frame = runFrame(tryFocus);
    };
    frame = runFrame(tryFocus);
    return () => {
      cancelFrame(frame);
      // Back to the control that opened it, so the next Tab continues where the reader was rather
      // than from the top of the page.
      returnFocusTo.current?.focus();
    };
  }, [isOpen]);
  // Tab cycles inside the panel. A handler on the panel rather than a listener on the document:
  // every key the trap cares about is pressed while focus is inside it, and a document listener
  // would be a second global keydown for the drawer to install and clean up.
  const onPanelKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab") return;
    const panel = panelRef.current;
    if (!panel) return;
    const items = focusableInPanel();
    // A panel with nothing focusable in it is still a trap, and the panel itself is the only stop.
    // This used to return here, which left that state with no trap at all - and it is the state the
    // panel's own fallback puts a reader in, because `panel.focus()` is what the open effect does
    // when there is no control to land on.
    if (items.length === 0) {
      event.preventDefault();
      panel.focus();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    // The panel counts as a stop of its own at the front of the ring: it carries `tabIndex={-1}`, it
    // is where the open effect puts focus when there is no control to land on, and a click on it
    // focuses it. With the panel active, `active === first` was false, so Shift+Tab matched neither
    // branch, nothing was prevented, and the browser walked backwards out of the open drawer to
    // whatever preceded it.
    if (event.shiftKey && (active === first || active === panel)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  // The same counted lock the filter panels and the cart use, so an overlay opening over this one
  // cannot unlock the page when it closes first.
  useEffect(() => {
    if (!isOpen) return;
    if (typeof document === "undefined") return;
    const release = lockBodyScroll(document.body);
    return () => release();
  }, [isOpen]);

  return (
    <>
      {/* Off-canvas is not the same as out of the page: a drawer parked at -280px still takes focus
          and is still read out, so it carries `invisible` and aria-hidden while it is closed. The
          backdrop is what a reader taps to put it back. */}
      {isOpen ? (
        <div
          data-layer="drawer-backdrop"
          className="fixed inset-0 bg-black/40 lg:hidden"
          style={{ zIndex: LAYER.backdrop }}
          onClick={onClose}
          aria-hidden="true"
        />
      ) : null}
      <div
        ref={panelRef}
        tabIndex={-1}
        onKeyDown={onPanelKeyDown}
        aria-hidden={!isOpen}
        // A drawer that is a dialog only in its comment is not one in the DOM (row 4170). Without a
        // role and `aria-modal` a screen reader reads the panel as an ordinary div and walks straight
        // past it into the page underneath - the content the drawer was opened to cover. Both are
        // stated only while it is open: a closed drawer is `aria-hidden` and is not a dialog, and an
        // `aria-modal` on a hidden element is a claim about a surface that is not there. The name is
        // the panel's own, so the announcement is "Menu, dialog" rather than an unnamed group.
        role={isOpen ? "dialog" : undefined}
        aria-modal={isOpen ? true : undefined}
        aria-label="Menu"
        data-testid="mobile-drawer-panel"
        data-layer="drawer"
        style={{
          zIndex: LAYER.drawer,
          // The same pair the shop filter panel carries, for the same reason: the drawer slides on
          // the transform, and visibility has to flip after the slide rather than with it, or the
          // 300ms runs on an element nobody can see. Delayed on close, immediate on open.
          // Visibility is transitioned only on the way out. On the way in it is not transitioned at
          // all, so it flips to `visible` in the same style recalculation as the class change rather
          // than at the end of a 300ms transition that has only just started - a transition of
          // `visibility` computes `hidden` at its first frame, which is one of the moments focus can
          // be refused.
          transitionProperty: isOpen ? "transform" : "transform, visibility",
          transitionDuration: "300ms",
          transitionTimingFunction: "ease-in-out",
          transitionDelay: isOpen ? "0s, 0s" : "0s, 300ms",
        }}
        // A column of three bands with a fixed height, so the list is the only thing that can
        // grow past the panel and the header and the tabs stay where a thumb expects them.
        // `overflow-hidden` on the panel is what makes it the outer bound: without it the list's
        // overflow escapes the panel and the page behind is what scrolls.
        className={`fixed top-0 left-0 flex h-full w-[280px] flex-col overflow-hidden bg-white shadow ${
          isOpen ? "translate-x-0 visible" : "-translate-x-full invisible"
        }`}
      >
      {/* Three children, one of which is allowed to be flexible. The input's basis was `w-full`,
          which over-subscribes the row, and every child here is shrinkable by default - so the
          overflow was shared between all three: at 390 the search icon rendered 13.88 from 18 and
          the close control 30.84 from the 40 it was stated at, which made its round hover disc a
          tall oval. The icons are `shrink-0` so their boxes are theirs, the input takes the shrink
          with `min-w-0 flex-1`, and the close control keeps a square box nothing can take width
          from. */}
      <div className="flex shrink-0 items-center p-4 border-b">
        <Search size={18} aria-hidden="true" data-icon="search" className="shrink-0 text-gray-400 mr-2" />
        <input
          type="text"
          placeholder="Search for products"
          className="min-w-0 flex-1 outline-none text-sm"
        />
        <button
          type="button"
          onClick={onClose}
          aria-label="Close menu"
          // The way out of the drawer, at the size a thumb can hit. It was p-2 around an 18px icon,
          // so it measured 34x34; stating the box took it to 40x40, which was still under the 44
          // that a touch target is meant to be - and 40 was the hamburger's own size, so the fix
          // had only caught up with the target it was meant to beat. `h-11 w-11` is 44, stated and
          // square rather than inherited from the padding, and `shrink-0` is what makes the stated
          // box the rendered one. The icon stays 18 inside it and the box stays a circle.
          //
          // The box grows by 4 and the header grows with it: `-my-2` takes 8 off each side, so the
          // row sees 28 where it saw 24, and the header measures 60 rather than 56. That is left
          // as it lands rather than absorbed with a larger negative margin - the row below moving
          // 4px is the honest cost of the target, and a bigger negative margin would put the disc
          // back over the row above it.
          className="ml-2 -my-2 -mr-1 flex h-11 w-11 shrink-0 items-center justify-center hover:bg-gray-100 rounded-full"
        >
          <X size={18} />
        </button>
      </div>

      {/* Two buttons that swap one list for another. `aria-pressed` rather than the tab pattern:
          role="tab" would claim arrow-key navigation and a tabpanel this widget does not have, and
          the panel here is one list replaced by another rather than two panels. What a reader needs
          to hear is which of the two is showing, which is what pressed says. The group says "one of
          these two": without it the auto-unpress of the other button is never announced. */}
      <div role="group" aria-label="Drawer sections" className="flex shrink-0 border-b text-sm font-semibold">
        <button
          type="button"
          aria-pressed={activeTab === "categories"}
          onClick={() => setActiveTab("categories")}
          className={`flex-1 py-2 ${
            activeTab === "categories"
              ? "border-b-2 border-orange-500 text-orange-500"
              : "text-gray-500"
          }`}
        >
          Categories
        </button>
        <button
          type="button"
          aria-pressed={activeTab === "menu"}
          onClick={() => setActiveTab("menu")}
          className={`flex-1 py-2 ${
            activeTab === "menu"
              ? "border-b-2 border-orange-500 text-orange-500"
              : "text-gray-500"
          }`}
        >
          Menu
        </button>
      </div>

      {/* The one scroller: it takes what the header and the tabs leave, and `min-h-0` is what lets a
          flex child shrink below its content so this can overflow at all - without it the child
          keeps its content height and the panel is the thing that overflows. `overscroll-contain`
          keeps a flick at either end from chaining to the page, which the lock already holds but a
          touch device can still hand to the document. */}
      <div data-testid="mobile-drawer-scroll" className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 text-sm">
        {activeTab === "categories" && (
          <ul aria-label="Categories">
            {categories.map((item) => (
              <li key={item.slug} className="border-b">
                {/* A button, not a row with an onClick: `li` carries no role, no tab stop and no key
                    handler, so the twelve-stop keyboard walk that found this row could not reach a
                    single category. The label and the chevron keep the row's shape. */}
                <button
                  type="button"
                  onClick={() => handleCategoryClick(item.slug)}
                  className="w-full py-2 flex justify-between items-center text-left cursor-pointer hover:text-orange-500"
                >
                  {item.label} <ChevronRight size={16} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        )}
        {activeTab === "menu" && (
          <ul aria-label="Menu">
            {menuItems.map((item) => (
              <li
                key={item.label}
                className="py-2 border-b hover:text-orange-500 cursor-pointer"
              >
                <Link href={item.path} onClick={onClose}>
                  {item.label}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
      </div>
    </>
  );
};

export default SidebarMobile;
