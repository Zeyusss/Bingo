"use client";
// The Contents rail the policy pages share.
//
// Nine policy pages carried a character-for-character copy of this: a nav fixed at 21% of the
// viewport, a body offset written three different ways (ml-[300px] in seven pages, ml-[22%] in
// prohibites, ml-[340px] in content-policy), and each page its own IntersectionObserver. None
// of the nine had a single breakpoint, so at 390 the rail kept half the screen, the body was
// pushed off the right edge, and prohibites' body started at 22% against a rail fixed at 21% -
// 86px wide, overlapping the rail, which is why its hero image cut the Contents labels in half.
//
// The offset is exported rather than repeated, because the disagreement between the nine was
// the second defect: the body now sits at exactly the rail's own width at every size where the
// rail is shown, and at zero where it is not. A tenth policy page cannot reintroduce either
// problem without leaving this file.
import { useEffect, useState } from "react";

export type PolicySection = { id: string; title: string };

/**
 * The body offset, and the only one. It is the rail's own width (21%), not a pixel guess, so
 * the two cannot disagree at any viewport. Below lg there is no rail and no offset.
 */
export const POLICY_BODY_OFFSET = "ml-0 lg:ml-[21%]";

const linkClass = (active: boolean) =>
  `block px-1 py-2 rounded-lg transition-all duration-300 ${
    active
      ? "bg-gray-200 text-orange-600 font-bold shadow-md"
      : "text-gray-700 hover:text-orange-600 hover:bg-gray-100"
  }`;

const ContentsList = ({
  sections,
  activeId,
  onNavigate,
}: {
  sections: PolicySection[];
  activeId: string;
  onNavigate?: () => void;
}) => (
  <ul className="space-y-2">
    {sections.map((item) => (
      <li key={item.id}>
        <a href={`#${item.id}`} onClick={onNavigate} className={linkClass(activeId === item.id)}>
          <div className="flex items-center gap-3">
            <div
              className={`w-2 h-2 rounded-full transition-all duration-300 ${
                activeId === item.id ? "bg-orange-600" : "bg-gray-400"
              }`}
            />
            <span className="text-sm">{item.title}</span>
          </div>
        </a>
      </li>
    ))}
  </ul>
);

export const PolicyContentsRail = ({ sections }: { sections: PolicySection[] }) => {
  const [activeId, setActiveId] = useState<string>("");
  const [open, setOpen] = useState(false);

  useEffect(() => {
    // A page rendered without an IntersectionObserver (a test environment, an older browser)
    // simply has no scroll-spy; the links still work, so nothing is hidden behind this.
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.find((entry) => entry.isIntersecting);
        if (visible) setActiveId(visible.target.id);
      },
      { rootMargin: "-50% 0px -50% 0px", threshold: 0 }
    );
    sections.forEach((item) => {
      const el = document.getElementById(item.id);
      if (el) observer.observe(el);
    });
    return () => observer.disconnect();
  }, [sections]);

  return (
    <>
      {/* Below lg: a disclosure, in the flow, because a fixed rail is what broke the page.
          It is a button rather than a hover menu so it works on a phone, and it names the
          same contents the rail does. */}
      <div className="lg:hidden mb-6">
        <button
          type="button"
          aria-expanded={open}
          aria-controls="policy-contents-inline"
          onClick={() => setOpen((value) => !value)}
          className="flex w-full items-center justify-between rounded-lg border border-gray-200 bg-white px-4 py-3 text-left font-bold text-gray-700"
        >
          <span>Contents</span>
          <span aria-hidden="true">{open ? "–" : "+"}</span>
        </button>
        <div id="policy-contents-inline" hidden={!open} className="mt-2 rounded-lg border border-gray-200 bg-white p-4">
          <ContentsList sections={sections} activeId={activeId} onNavigate={() => setOpen(false)} />
        </div>
      </div>

      {/* lg and up: the rail as it was, now the only copy of it. */}
      <nav
        aria-label="Contents"
        className="hidden lg:block fixed left-0 top-30 w-[21%] p-4 rounded-lg h-screen overflow-y-auto"
      >
        <p className="font-bold mb-3 text-2xl text-gray-700">Contents</p>
        <ContentsList sections={sections} activeId={activeId} />
      </nav>
    </>
  );
};

export default PolicyContentsRail;
