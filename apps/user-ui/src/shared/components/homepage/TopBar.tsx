"use client";
import Image from "next/image";
import Link from "next/link";
import { CURRENCY } from "@packages/utils/currency";

import EgpIcon from "../../../assets/images/flags/eg.svg";
import ExpertsImage from "../../../assets/images/experts/contact-expert.png";

const TopBar = () => {

  return (
    <div className="hidden lg:flex w-full bg-gray-100 border-b text-sm font-Poppins text-gray-800 z-[20] relative">
      <div className="w-[95%] m-auto flex justify-between items-center py-2">
        <div className="flex items-center gap-4 relative">
          {/* One currency: the one the prices are in.
              This was a selector that opened in EUR and wrote the choice to
              React state. Nothing persisted it, nothing sent it to the server,
              and no price read it - every total goes through formatEgp. A
              buyer who believed the header read "1,234.00" as euros. Real
              conversion is a pricing decision, not a fix, so the header names
              the shop's currency instead of offering a choice that changes
              nothing. */}
          <div className="flex items-center gap-2">
            {/* A square box for a square canvas. The asset's viewBox is 36x36 with the flag drawn
                36x26 inside it, so `width={20} height={20}` draws the flag at 20x14.4 - the size
                the `width={20} height={14}` this replaces was reaching for - while a 20x14 box made
                the SVG fit uniformly to 14x14 (`preserveAspectRatio="xMidYMid meet"`) and drew
                the flag at 14x10, 6px narrower than the width it asked for. Next warned on the
                mismatch between the 20:14 box and the 1:1 intrinsic size. */}
            <Image src={EgpIcon} alt={CURRENCY} width={20} height={20} />
            <span className="font-medium">{CURRENCY}</span>
          </div>

          <span className="text-gray-300">|</span>
          <Link href="/policies" className="hover:text-orange-500 transition-colors font-medium">
          Policies
          </Link>
          {/* The pages stopped talking about a team; the nav did not. There is one person behind
              this marketplace, so the second entry names him and the first names the product, which
              is what the two pages are now called. */}
          <Link href="/about-us" className="hover:text-orange-500 transition-colors font-medium">
          About
          </Link>
          <Link href="/our-team" className="hover:text-orange-500 transition-colors font-medium">
          Founder
          </Link>
        </div>


        <div className="flex items-center gap-4">
          <Link
            href="/contact"
            className="flex items-center gap-2 hover:text-orange-500 transition-colors font-medium"
          >
            {/* No `quality` prop, and the absence is the fix: next.config declares no
                `images.qualities`, so Next 16's default list of [75] is the only value the
                optimizer will serve without a build warning, and this header asked for 100. It is
                a 65x22 badge rendered through `object-contain`, where 100 is indistinguishable
                from 75 and costs bytes; the prop was asking for a quality the app never
                configured. If this art is ever rendered large enough for 100 to matter, the value
                goes into `images.qualities` in the same cut rather than into this component alone. */}
            <Image
              src={ExpertsImage}
              alt="Experts"
              width={65}
              height={22}
              preload
              className="object-contain"
            />
            <span className="text-sm">Contact with an expert</span>
          </Link>
        </div>
      </div>
    </div>
  );
};

export default TopBar;
