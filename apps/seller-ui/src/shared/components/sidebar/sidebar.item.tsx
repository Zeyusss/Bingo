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
  const itemContent = (
    <span
      className={`flex items-center space-x-3 w-full px-3 py-2.5 rounded-lg cursor-pointer transition-all duration-200 group
        group-focus-visible:ring-2 group-focus-visible:ring-blue-500 group-focus-visible:ring-inset
        ${isActive
          ? "bg-blue-50 text-blue-700 border-r-2 border-blue-600"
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
