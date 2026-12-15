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
