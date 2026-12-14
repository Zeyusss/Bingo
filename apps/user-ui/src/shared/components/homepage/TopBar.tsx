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
            <Image src={EgpIcon} alt={CURRENCY} width={20} height={14} />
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
            <Image
              src={ExpertsImage}
              alt="Experts"
              width={65}
              height={22}
              quality={100}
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
