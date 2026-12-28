"use client";
// The navigation, as a drawer on a phone. One implementation, two dashboards.
//
// Measured on the seller's fifteen pages at 390: the aside was 280px of the viewport and the
// content column about 110, so a heading wrapped one word per line and a form showed
// "Create Produc...". The admin dashboard had the same aside and the same result - the refunds
// queue, the page an operator opens under time pressure, had its heading cut mid-word and its
// rows below the fold of a column nobody could scroll to. None of those pages needed the sidebar
// in the flow at that width; they are desktop compositions with 280px taken out, so a drawer is
// the fix rather than a page-by-page pass.
//
// What this owns is only the drawer: the toggle, the backdrop, the slide, the focus trap and the
// focus it gives back. The navigation itself is passed in, so no menu moved to make the phone
// work.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { lockBodyScroll } from "@packages/utils/body-scroll-lock";
import { LAYER } from "@packages/utils/layers";

// The width the drawer stops being a drawer at, and it is 768 rather than the 560 the first cut
// used. Measured at the old boundary: at 559 the drawer was in charge and the content column was
// the whole viewport; at 560 the desktop layout started and the column was 280 - the sidebar's own
// width - so the destination picker truncated to "Vodafone Cash · 56". The desktop layout was
// starting where the cards could not fit, which made 560 a worse page than 559. At 768 a 280px
// sidebar leaves 488 for the content, which holds the cards.
//
// One constant, because the class that hides the toggle, the class that puts the panel back in the
// flow and the query this component listens to have to agree: when they disagree the panel can be
// a modal at desktop width with its only visible control gone.
const COMPACT_QUERY = "(min-width: 768px)";

const useIsWide = (): boolean => {
  const [wide, setWide] = useState<boolean>(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(COMPACT_QUERY).matches
      : true,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(COMPACT_QUERY);
    const onChange = (event: MediaQueryListEvent) => setWide(event.matches);
    if (typeof query.addEventListener === "function") {
      query.addEventListener("change", onChange);
      return () => query.removeEventListener("change", onChange);
    }
    query.addListener(onChange);
    return () => query.removeListener(onChange);
  }, []);
  return wide;
};

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export type NavDrawerProps = {
  children: React.ReactNode;
  /**
   * The panel's id, which the toggle's aria-controls points at. Two dashboards can be on one
   * page in a mock, and a duplicate id would make the toggle point at the wrong panel.
   */
  id: string;
  /** Read by a screen reader when the drawer opens. */
  label?: string;
};

export const NavDrawer = ({ children, id, label = "Navigation" }: NavDrawerProps) => {
  const [open, setOpen] = useState(false);
  // Which side of the breakpoint this render is on. The drawer is a phone affordance; above the
  // breakpoint the same aside is the visible sidebar, and the two states are not interchangeable.
  const wide = useIsWide();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const pathname = usePathname();

  // Rotating a phone, or dragging a window wider, leaves the panel a modal over a desktop
  // layout: the toggle that would close it is hidden from that width up, so a touch user has no
  // way out and the page behind stays inert. Crossing the breakpoint closes it instead.
  useEffect(() => {
    if (wide) setOpen(false);
  }, [wide]);

  // The page behind a fixed backdrop must not scroll. The backdrop says the intent was to block
  // it, and a scroll under a modal moves the thing the reader is not looking at.
  useEffect(() => {
    if (!open) return;
    // Two scrollers, because a dashboard's content is a scrollport of its own: locking the
    // body alone left the page behind the backdrop still scrolling once the layout started
    // scrolling itself.
    // querySelector, so this locks the first match only. That is the dashboard's scrollport
    // today and there is exactly one; a page that ever renders a second one would leave it
    // unlocked behind the backdrop. It is a note rather than a querySelectorAll because the
    // layout owns that element and a second one would be a second scrollport in the frame, which
    // is a layout decision rather than a drawer one.
    // Each scroller goes through the shared lock rather than a save of its own. A private save
    // restores the value this component found, which is wrong the moment another overlay holds the
    // page too: a filter sheet that took the lock first records the page's own value, and this
    // drawer closing underneath it would write that value back over the sheet's lock. The shared
    // lock counts per element, so whichever closes last gives the page back.
    const scrollers = [document.body, document.querySelector<HTMLElement>("[data-scroll-container]")].filter(
      (element): element is HTMLElement => Boolean(element)
    );
    const releases = scrollers.map((element) => lockBodyScroll(element));
    return () => {
      for (const release of releases) release();
    };
  }, [open]);

  // Following a link in the drawer closes it: the page changed, and a drawer left open over the
  // page it navigated to is the phone version of a stuck modal.
  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  const close = useCallback(() => {
    setOpen(false);
    // The focus goes back to the control that opened it, not to the top of the document.
    toggleRef.current?.focus();
  }, []);

  // While open: Escape closes, Tab stays inside, and the first control in the panel takes focus.
  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    const first = panel?.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? panel)?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
        return;
      }
      if (event.key !== "Tab" || !panel) return;
      // No visibility filter here: offsetParent is null for anything inside a fixed element, so
      // filtering on it drops the whole drawer. The panel is open when this runs, and its
      // controls are the only ones that matter.
      const items = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (items.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const firstItem = items[0];
      const lastItem = items[items.length - 1];
      const active = document.activeElement;
      const at = active ? items.indexOf(active as HTMLElement) : -1;
      if (at === -1) {
        // The panel itself carries `tabIndex={-1}`, it is the fallback above when the drawer has no
        // control to land on, and a click on it focuses it - so it is in no set. With it active,
        // `active === firstItem` was false, neither branch ran and the browser walked backwards out
        // of the open drawer. This is the shape `SearchFiltersModal` already uses for its sheet
        // (`at === -1` wrapping in both directions), so the app keeps one ring rather than gaining a
        // third: Tab goes to the first control and Shift+Tab to the last.
        //
        // Focus outside the panel entirely is left alone: this listener is on the document, so
        // `at === -1` also means "somewhere else on the page", and pulling a Tab back into a drawer
        // the reader has not reached is not this fix's job.
        if (active === panel) {
          event.preventDefault();
          (event.shiftKey ? lastItem : firstItem).focus();
        }
        return;
      }
      if (event.shiftKey && at === 0) {
        event.preventDefault();
        lastItem.focus();
      } else if (!event.shiftKey && at === items.length - 1) {
        event.preventDefault();
        firstItem.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, close]);

  return (
    <>
      {/* The toggle was a pill fixed over the page, and a pill cannot help covering what it
          sits on: at 390, once the page scrolled, the first characters of the line under it
          were gone - the balance caveat read "...se figures are what the platform has
          recorded", fine at scroll 0 and broken after any scroll. This is the same control
          inside an opaque strip the width of the screen, so text passes under a bar instead of
          under a button. The strip is the 48px the page and the panel already reserve for it
          (`h-12 md:hidden` in both), so nothing else moves. */}
      <div className="md:hidden fixed inset-x-0 top-0 z-[60] flex h-12 items-center border-b border-gray-200 bg-white px-3">
        <button
          ref={toggleRef}
          type="button"
          aria-label={open ? "Close navigation" : "Open navigation"}
          aria-expanded={open}
          aria-controls={id}
          onClick={() => (open ? close() : setOpen(true))}
          className="rounded-lg border border-gray-200 bg-white px-3 py-1.5 text-sm font-medium text-gray-800 shadow-sm"
        >
          {open ? "Close" : "Menu"}
        </button>
      </div>

      {open ? (
        <div
          aria-hidden="true"
          onClick={close}
          className="md:hidden fixed inset-0 bg-black/40"
          style={{ zIndex: LAYER.backdrop }}
        />
      ) : null}

      <aside
        id={id}
        ref={panelRef}
        // Closed below the breakpoint, the panel is off screen but still in the document: without
        // this, tabbing from the top of the page walks every nav link nobody can see, and a screen
        // reader reads the whole menu before the page. Above the breakpoint it is the visible
        // sidebar, so neither attribute is set there.
        inert={!wide && !open}
        aria-hidden={!wide && !open ? true : undefined}
        role={open ? "dialog" : undefined}
        aria-modal={open ? true : undefined}
        aria-label={open ? label : undefined}
        tabIndex={-1}
        className={`fixed inset-y-0 left-0 z-50 w-[280px] overflow-y-auto bg-white transition-transform duration-200 md:static md:z-auto md:translate-x-0 ${
          open ? "translate-x-0" : "-translate-x-full"
        }`}
        style={{
          borderRight: "1px solid var(--border)",
          padding: "var(--sidebar-padding)",
          boxShadow: "2px 0 8px 0 rgba(175,18,57,0.04)",
        }}
      >
        {/* The toggle is fixed at the top left and the panel is under it, so the panel reserves
            the button's height the same way the page does: without this the button lands on the
            drawer's own logo tile. Hidden from md up, where the panel is the static sidebar and
            there is no toggle over it. */}
        <div className="h-12 md:hidden" aria-hidden="true" />
        {children}
      </aside>
    </>
  );
};

export default NavDrawer;
