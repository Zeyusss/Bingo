import Link from 'next/link';
import React from 'react'

interface Props{
    title: string;
    icon: React.ReactNode;
    isActive?: boolean;
    href?: string;
    onClick?: () => void;
}

const SidebarItem = ({ icon, title, isActive, href, onClick }: Props) => {
  // A span rather than a div, because this row is also rendered inside a button below and a button
  // may only contain phrasing content. The classes are the same either way, so the row looks the
  // same in both places.
  //
  // The active row's marker is a 3px bar drawn by `after:` at the pill's own right edge, not a
  // `border-r-2`: this row is a rounded-lg pill, so a right border is drawn along the corner arc
  // and reads as a detached sliver a few pixels inside the rail rather than as the row's edge.
  // Measured on the rendered frame at 1440: the pill's right edge sits at 236 CSS px, the border
  // wrapped 233-239, and the sidebar column ends at 256 - so the marker appeared where the radius
  // put it, 20px short of the edge it was meant to mark. A bar inset at the pill's own edge is
  // straight at every height, and rounded so it reads as a rule rather than a smudge.
  //
  // A pseudo-element rather than a child span because the row's `space-x-3` gives every child but
  // the first a left margin: a marker element inserted before the icon would push the icon and the
  // label 12px to the right on the active row only, and inserted after the label it would be a
  // decorative node in the reading order for no gain. This paints the same bar and adds no node.
  //
  // The two inbox pages carry `border-r-2` too and are deliberately left alone: their rows are not
  // rounded, so there the border is a clean full-height edge and there is nothing to fix. The
  // distinction is the radius, not the border.
  const itemContent = (
    <span
      className={`relative flex items-center space-x-3 w-full px-3 py-2.5 rounded-lg cursor-pointer transition-all duration-200 group
        group-focus-visible:ring-2 group-focus-visible:ring-blue-500 group-focus-visible:ring-inset
        ${isActive
          ? "bg-blue-50 text-blue-700 after:absolute after:right-0 after:top-1/2 after:h-5 after:w-[3px] after:-translate-y-1/2 after:rounded-full after:bg-blue-600 after:content-['']"
          : "text-gray-700 hover:bg-gray-50 hover:text-gray-900"}
      `}
    >
      <span className={`flex items-center justify-center w-5 h-5 transition-colors duration-200
        ${isActive ? "text-blue-600" : "text-gray-500 group-hover:text-gray-700"}
      `}>
        {icon}
      </span>
      <span className={`text-sm font-medium transition-colors duration-200
        ${isActive ? "text-blue-700" : "text-gray-700 group-hover:text-gray-900"}
      `}>
        {title}
      </span>
    </span>
  );

  if (onClick) {
    // A native button, because this is the seller's Logout: as a div with an onClick it was in no
    // tab order and had no role, so it could be reached by mouse only and a screen reader was not
    // told it was a control at all. `type="button"` keeps it from submitting anything if it is ever
    // rendered inside a form.
    //
    // The focus ring is on the row inside, not on this button, and that is a paint-order decision
    // rather than a styling one: an inset ring on the button is drawn under the row, and the row's
    // opaque hover fill then covers it - so a keyboard user whose pointer rested on the row lost
    // the indicator exactly when the two inputs met. A box-shadow paints above its own element's
    // background, so the ring belongs on the element that paints the fill, where nothing can be
    // drawn over it. `group` here is what lets the row answer this button's focus state.
    return (
      <button
        type="button"
        className="group mb-1 block w-full rounded-lg text-left focus-visible:outline-none"
        onClick={onClick}
      >
        {itemContent}
      </button>
    );
  }

  return (
    // `group` and `focus-visible:outline-none` are what make this row's focus look the same as the
    // Logout button's above. The ring is on the row inside (see the paint-order note there), and it
    // answers `group-focus-visible:` on an ancestor that carries `group` - the button had it, this
    // link did not, so the rail showed two focus looks: a blue inset ring on Logout and the
    // browser's own heavy outline on every destination beside it.
    <Link href={href || '#'} className="group mb-1 block focus-visible:outline-none">
      {itemContent}
    </Link>
  );
}

export default SidebarItem
