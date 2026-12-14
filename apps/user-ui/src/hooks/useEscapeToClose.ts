"use client";

import { useEffect, useRef } from "react";

/**
 * Escape closes an open panel.
 *
 * Three panels in this app are off-canvas and dismissable only by a target the width of a thumb -
 * the catalogue filter sidebar, the shop filter sidebar and the mobile drawer - and each of them
 * grew its own copy of this listener. Three copies of a listener are three chances for one of them
 * to lose its cleanup, its `isOpen` guard or its `key` test, and none of the three copies was
 * pinned: a panel that stops answering Escape still closes on the backdrop, so nothing looked
 * broken.
 *
 * What it does, and what the cases pin per panel: while the panel is open, a keydown whose `key` is
 * `Escape` calls `onClose` exactly once, whether the event is dispatched on the document or on a
 * focused element inside the panel; when the panel closes or unmounts the listener goes with it, so
 * a later Escape calls nothing.
 *
 * `onClose` is read through a ref rather than held in the effect's dependencies. The three copies
 * this replaces listed it, and every one of these panels is handed an inline arrow, so the effect
 * detached and re-attached its listener on every render of the panel. That is not a bug a user can
 * see, but it is work on every keystroke-driven render of a filter panel, and it made "the listener
 * is attached once while open" a fact nobody could state.
 */
export const useEscapeToClose = (isOpen: boolean, onClose: () => void) => {
  const closeRef = useRef(onClose);
  // Assigned during render on purpose, not in an effect: every `onClose` these panels are handed
  // is `() => set<Panel>Open(false)`, so a stale ref would call an equivalent function, and the
  // effect must not re-attach every time an inline arrow changes identity.
  closeRef.current = onClose;

  useEffect(() => {
    if (!isOpen) return;
    if (typeof document === "undefined") return;

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeRef.current();
    };

    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("keydown", handleEscape);
    };
  }, [isOpen]);
};
