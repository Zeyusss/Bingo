"use client";
// The seller navigation, as a drawer on a phone.
//
// Every one of the fifteen pages the sidebar links to was opened at 390 and none of them held:
// the aside was 280px of a 390px viewport and the content column was about 110, so the inbox
// wrapped its heading one word per line and create-product showed "Create Produc..." with its
// labels stacked a word at a time. None of those pages needed the sidebar to be readable - they
// are desktop compositions with 280px taken out - so a drawer is the whole fix rather than the
// start of a page-by-page pass.
//
// What this owns is only the drawer: the toggle, the backdrop, the slide, the focus trap and
// the focus it gives back. The navigation itself stays where it was, so nothing about the menu
// moved to make the phone work.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";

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

export type SellerNavDrawerProps = {
  children: React.ReactNode;
  /** Read by a screen reader when the drawer opens. */
  label?: string;
};

export const SellerNavDrawer = ({ children, label = "Seller navigation" }: SellerNavDrawerProps) => {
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
    const body = document.body;
    const before = body.style.overflow;
    body.style.overflow = "hidden";
    return () => {
      body.style.overflow = before;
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
      if (event.shiftKey && document.activeElement === firstItem) {
        event.preventDefault();
        lastItem.focus();
      } else if (!event.shiftKey && document.activeElement === lastItem) {
        event.preventDefault();
        firstItem.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, close]);

  return (
    <>
      <button
        ref={toggleRef}
        type="button"
        aria-label={open ? "Close navigation" : "Open navigation"}
        aria-expanded={open}
        aria-controls="seller-nav"
        onClick={() => (open ? close() : setOpen(true))}
        className="md:hidden fixed left-3 top-3 z-[60] rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm font-medium text-gray-800 shadow"
      >
        {open ? "Close" : "Menu"}
      </button>

      {open ? (
        <div
          aria-hidden="true"
          onClick={close}
          className="md:hidden fixed inset-0 z-40 bg-black/40"
        />
      ) : null}

      <aside
        id="seller-nav"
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

export default SellerNavDrawer;
