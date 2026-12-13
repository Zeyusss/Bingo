"use client";
// The admin dashboard's frame: the navigation, and the column the page draws in.
//
// It was two elements in layout.tsx and the aside was always in the flow, 280px of it. At 390 that
// left the content column about 110, so the refunds queue - the page an operator opens under time
// pressure - cut its heading mid-word and its rows sat in a column off the right of the screen.
// The seller dashboard already answered this with a drawer, so the drawer is shared rather than
// rewritten: packages/ui/components/nav-drawer.tsx owns the toggle, the backdrop, the focus trap and the
// breakpoint, and this file owns what is inside it.
import React from "react";
import { NavDrawer } from "@packages/ui/components/nav-drawer";
import SidebarWrapper from "./sidebar";

const AdminShell = ({ children }: { children: React.ReactNode }) => {
  return (
    <div
      className="flex h-full min-h-screen"
      style={{ background: "var(--background)" }}
    >
      {/* Below 768 the panel is a drawer: the toggle is the strip above the page, and the panel
          is out of the flow until it opens. From 768 up it is the static sidebar it always was,
          because a 280px sidebar leaves 488 for the content, which holds the cards. */}
      <NavDrawer id="admin-nav" label="Admin navigation">
        <div className="sticky top-0">
          <SidebarWrapper />
        </div>
      </NavDrawer>
      {/* min-w-0: a flex child defaults to min-width: auto, so it grows to fit
          the widest table inside it and the whole document scrolls sideways.
          With this, a wide table scrolls inside its own card and the page
          stays the width of the viewport. */}
      <main className="flex-1 min-w-0">
        <div
          // Named, because the drawer locks the page behind it and the body is not the only
          // scroller here: without the attribute the backdrop blocked the window while this
          // column kept scrolling under it.
          data-scroll-container=""
          className="overflow-auto"
          style={{
            padding: "var(--content-padding)",
            background: "rgba(175,18,57,0.02)",
            minHeight: "100vh",
            borderRadius: "1.25rem 0 0 1.25rem",
          }}
        >
          {/* The drawer's toggle is a strip fixed to the top of the screen below md, so the page
              reserves its height: without this the strip sits on the first line of every heading,
              and at 390 it covered the "R" of "Refunds to settle". */}
          <div className="h-12 md:hidden" aria-hidden="true" />
          {children}
        </div>
      </main>
    </div>
  );
};

export default AdminShell;
