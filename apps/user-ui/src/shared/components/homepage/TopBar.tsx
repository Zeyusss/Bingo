"use client";
import { Phone } from "lucide-react";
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
          <Link href="/about-us" className="hover:text-orange-500 transition-colors font-medium">
          About Us
          </Link>
          <Link href="/our-team" className="hover:text-orange-500 transition-colors font-medium">
          Our Team
          </Link>
        </div>


        <div className="flex items-center gap-4">
          <div className="flex items-center gap-2 font-medium">
            <Phone size={16} />
            <span>(686) 492-1044</span>
          </div>
          <span className="text-gray-300">|</span>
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
              priority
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
