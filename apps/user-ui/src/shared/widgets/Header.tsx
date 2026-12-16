"use client";
import Link from "next/link";
import React, { useState } from "react";
import { ShoppingCart, Menu } from "lucide-react";
import ProfileIcon from "../../assets/svgs/profile-icon";
import HeartIcon from "../../assets/svgs/heart-icon";
import CompareIcon from "../../assets/svgs/compare-icon";
import useUser from "../../hooks/useUser";
import "../../styles/root.css";
import { useStore } from "../../store";
import TopBar from "../components/homepage/TopBar";
import CategoryBar from "./CategoryBar";
import SidebarMobile from "./SidebarMobile";
import MobileBottomNav from "./MobileBottomNav";
import AdvancedSearchBar from "../components/search/AdvancedSearchBar";
import NotificationDropdown from "../components/notifications/NotificationDropdown";
import UserProfileDropdown from "../components/profile/UserProfileDropdown";
import { useRouter } from "next/navigation";
import { appendSearchFilters } from "../../utils/search-params";
import { LAYER } from "@packages/utils/layers";

const Header = () => {
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const { user } = useUser();
  const wishlist = useStore((state: any) => state.wishlist);
  const cart = useStore((state: any) => state.cart);
  const compare = useStore((state: any) => state.compare);
  const totalCartItems = cart.reduce(
    (sum: number, item: any) => sum + (item.quantity ?? 1),
    0
  );

  const router = useRouter();



  // The mobile bar used to slide away on any downward scroll and come back only when the reader
  // scrolled up. It is the only way into the drawer - the bottom bar carries Home, Shop, Wishlist,
  // Compare, Cart and Account, and no menu - so on a phone that left the drawer reachable only from
  // the top of the page. The panel below still opens and closes on its own state; this stops the
  // button it opens from being off-screen when a reader has scrolled a listing.

  const handleSearch = (query: string, filters?: any) => {
    const params = new URLSearchParams();
    if (query) params.set('q', query);
    // One URL builder for every door into /search. This handler used to carry its own loop, and the
    // loop tested truthiness: `inStock: false` was skipped as if nothing had been chosen, and an empty
    // `tags` array was written as `tags=` - so the header's Apply produced a URL claiming a category
    // the grid never applied, which is the defect `appendSearchFilters` was written to fix, still
    // sitting in the one caller that built its own URL.
    appendSearchFilters(params, filters ?? {});
    router.push(`/search?${params.toString()}`);
  };

  return (
    <div className="w-full">
      <TopBar />

      <div
        data-testid="mobile-bar"
        className="fixed top-0 left-0 right-0 flex items-center justify-between px-4 py-3 lg:hidden border-b bg-white"
        // Sticky application chrome, so the drawer's scrim covers it: at a literal 50 it sat above the
        // scrim at the backdrop rung, and the cart and account controls stayed lit and tappable through
        // the drawer that was open over them. The drawer's panel ties at the same rung and only wins by
        // document order, which is not an ordering.
        style={{ zIndex: LAYER.chrome }}
      >
        {/* The way into the drawer, named and focusable like the way out of it. A bare icon with an
            onClick is pointer-only: no tab stop, nothing for a screen reader to announce. */}
        <button
          type="button"
          onClick={() => setIsSidebarOpen(true)}
          aria-label="Open menu"
          className="p-2 -my-2 rounded-full hover:bg-gray-100"
        >
          <Menu />
        </button>
        <Link href="/" className="text-xl font-bold text-orange-500 flex items-center gap-1">
          <span>Bingo</span>
          <span className="text-sm text-gray-600">Handmade</span>
        </Link>
        {user?.id && (
          <div className="flex items-center gap-3">
            <NotificationDropdown />
            <Link href="/cart" className="relative">
              <ShoppingCart className="w-5 h-5 text-black" />
              {totalCartItems > 0 && (
                <div className="absolute -top-1 -right-1 w-4 h-4 bg-orange-500 text-white text-[10px] rounded-full flex items-center justify-center">
                  {totalCartItems}
                </div>
              )}
            </Link>
          </div>
        )}
      </div>


      <div className="h-[60px] lg:hidden" />


      <div className="w-[88%] m-auto items-center justify-between py-4 hidden lg:flex">
        <Link href={"/"} className="flex items-center gap-2">
          <div className="flex items-center gap-1">
            <div className="flex flex-col">
              <span className="text-2xl font-bold text-orange-500">Bingo</span>
              <span className="text-xs text-gray-500 -mt-1">Handmade Marketplace</span>
            </div>
          </div>
        </Link>

        <div className="w-[50%] relative">
          <AdvancedSearchBar
            placeholder="Search for products..."
            onSearch={handleSearch}
            className="w-full"
          />
        </div>

        <div className="flex items-center gap-4">
          <Link
            href="/compare"
            className="relative w-10 h-10 bg-gray-100 rounded-full flex items-center justify-center hover:bg-gray-200"
          >
            <CompareIcon />
            {compare.length > 0 && (
              <div className="absolute -top-1 -right-1 bg-black text-white text-[10px] w-4 h-4 rounded-full flex items-center justify-center border border-white">
                {compare.length}
              </div>
            )}
          </Link>

          {user?.id && (
            <Link
              href="/wishlist"
              className="relative w-10 h-10 bg-gray-100 rounded-full flex items-center justify-center hover:bg-gray-200"
            >
              <HeartIcon />
              {wishlist.length > 0 && (
                <div className="absolute -top-1 -right-1 bg-orange-500 text-white text-[10px] w-4 h-4 rounded-full flex items-center justify-center border border-white">
                  {wishlist.length}
                </div>
              )}
            </Link>
          )}

          {user?.id && <NotificationDropdown />}

          {user ? (
            <UserProfileDropdown />
          ) : (
            <Link
              href="/login"
              className="px-4 py-2 rounded-full bg-gray-100 flex items-center gap-2 border border-gray-200 hover:bg-gray-200"
            >
              <ProfileIcon />
              <span className="text-sm font-medium">Login / Register</span>
            </Link>
          )}

          {user?.id && (
            <Link
              href="/cart"
              className="relative w-10 h-10 rounded-full bg-gray-100 flex items-center justify-center hover:bg-gray-200"
            >
              <ShoppingCart className="text-black w-5 h-5" />
              {totalCartItems > 0 && (
                <div className="absolute -top-1 -right-1 w-5 h-5 bg-orange-500 text-white text-[10px] font-semibold rounded-full flex items-center justify-center border border-white">
                  {totalCartItems}
                </div>
              )}
            </Link>
          )}
        </div>
      </div>

      <div className="border-b border-gray-300" />
      <CategoryBar />
      <SidebarMobile isOpen={isSidebarOpen} onClose={() => setIsSidebarOpen(false)} />
      <MobileBottomNav />
    </div>
  );
};

export default Header;
