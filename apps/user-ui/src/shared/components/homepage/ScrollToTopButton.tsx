"use client";
import React, { useEffect, useState } from "react";
import { ChevronUp } from "lucide-react";
import { usePathname } from "next/navigation";
import { LAYER } from "@packages/utils/layers";

// The inbox card is fixed-height and fills the page; scrolling the page moves the whole
// conversation, so there is nothing above it worth returning to. The circle also covers the
// composer's send control at widths through 1280. On this route it has nothing to return to
// and would obstruct the control that must stay visible. The seller inbox is a separate app
// and does not mount this component. Match the inbox path and slash-delimited descendants,
// not lookalikes such as /inboxes or /inbox-old.
export const SCROLL_TO_TOP_HIDDEN_ROUTES = ["/inbox"];

// The corner this control occupies, as numbers and not only as classes - and in the unit its classes
// are written in. It is fixed at `bottom-24 right-6` and measures `w-12 h-12`: six rem from the
// viewport's bottom edge, three rem tall, so it covers the band from 6rem to 9rem above that edge,
// three rem wide. A page whose content can come to rest in that band has to reserve it: on a 390
// phone the last row of the buyer's order-items card put its price at x238-x353, y687-y743 while this
// control sat at x318-x366, y700-y748, 35px across and 43px down, over the EGP at the end of the
// figure - measured at the 16px root a browser gives by default.
//
// Rem and not px, because the classes are rem: `bottom-24` is 6rem and `w-12`/`h-12` are 3rem at
// whatever root the reader has, and nothing in this app sets one on `html`, so the root is the
// reader's own. A px pair would be right at 16 and wrong at every other size in one direction - at
// 20px the control would sit 180px up and 60px tall while a page reserving its old 160px still
// reserved 160, which is the overlap this band exists to prevent.
//
// The numbers are declared here so a page can reserve the band without repeating them, and the
// class-name assertions in tests/unit/scroll-to-top-routes.spec.tsx keep the two in step.
export const SCROLL_TO_TOP_SIZE_REM = 3;
export const SCROLL_TO_TOP_BOTTOM_REM = 6;
export const SCROLL_TO_TOP_BAND_REM = SCROLL_TO_TOP_SIZE_REM + SCROLL_TO_TOP_BOTTOM_REM;
// What a page adds on top of the band, so its last row is not merely touching the control. It is a
// clearance rather than part of the band, and it is rem for the same reason the band is: the gap has
// to grow with the control it is a gap from.
export const SCROLL_TO_TOP_CLEARANCE_REM = 1;

export const hidesScrollToTop = (pathname: string | null | undefined): boolean =>
  !!pathname &&
  SCROLL_TO_TOP_HIDDEN_ROUTES.some((route) => pathname === route || pathname.startsWith(`${route}/`));

const ScrollToTopButton = () => {
  const pathname = usePathname();

  const [isVisible, setIsVisible] = useState(false);
 
  const [isClient, setIsClient] = useState(false);

  useEffect(() => {

    setIsClient(true);
    
   
    if (typeof window === 'undefined') return;
    
    const toggleVisibility = () => {
      setIsVisible(window.scrollY > 100);
    };


    toggleVisibility();
    
    window.addEventListener("scroll", toggleVisibility);
    return () => window.removeEventListener("scroll", toggleVisibility);
  }, []);

  const scrollToTop = () => {

    if (typeof window === 'undefined') return;
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

 
  if (!isClient || hidesScrollToTop(pathname)) return null;

  return (
<button
  onClick={scrollToTop}
  style={{ zIndex: LAYER.popover }}
  className={`fixed bottom-24 right-6 w-12 h-12 flex items-center justify-center rounded-full bg-white shadow-md transition-opacity duration-300 hover:bg-gray-50 ${
    isVisible ? "opacity-100" : "opacity-0 pointer-events-none"
  }`}
  aria-label="Scroll to top"
>
  <ChevronUp className="w-5 h-5 text-black" />
</button>

  );
};

export default ScrollToTopButton;
