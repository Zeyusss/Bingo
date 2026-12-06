"use client";
import React from "react";
import { navItems } from "../../configs/constants";
import Link from "next/link";

const CategoryBar = () => {
  return (
    <div className="w-full py-2 border-b border-gray-200 hidden lg:block">
      <div className="flex flex-wrap items-center justify-between px-[3%] overflow-x-hidden">
        <div className="flex items-center">
          {navItems.map((item: NavItemsTypes, index: number) => (
            <Link
              className="px-5 font-medium text-lg text-black hover:text-orange-500 transition"
              href={item.href}
              key={index}
            >
              {item.title}
            </Link>
          ))}
        </div>


      </div>
    </div>
  );
};

export default CategoryBar;
