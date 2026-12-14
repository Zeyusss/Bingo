"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { X, Search, ChevronRight } from "lucide-react";

const categories = [
  "Jewelry",
  "Clothing",
  "Clothing & Fashion",
  "Home Decor",
  "Art",
  "Toys",
  "Accessories",
  "Bags",
  "Ceramics",
  "Woodwork",
  "Knitting",
];

// Every entry here has to be a route that exists. The drawer used to carry the theme's menu -
// /demos, /showrooms and /gift-cards, none of which is a page, and /about, which is /about-us - so a
// phone could reach four 404s the desktop never linked to. What is left is the desktop chrome
// (Policies, About, Founder, Contact) plus the two ways into the catalogue.
const menuItems = [
  { label: "Home", path: "/" },
  { label: "Shop", path: "/products" },
  { label: "Offers", path: "/offers" },
  { label: "Policies", path: "/policies" },
  { label: "About", path: "/about-us" },
  { label: "Founder", path: "/our-team" },
  { label: "Contact", path: "/contact" },
];

const SidebarMobile = ({
  isOpen,
  onClose,
}: {
  isOpen: boolean;
  onClose: () => void;
}) => {
  const [activeTab, setActiveTab] = useState<"categories" | "menu">("categories");
  const router = useRouter();

  const handleCategoryClick = (category: string) => {
    router.push(`/products?categories=${encodeURIComponent(category)}`);
    onClose();
  };

  // Escape closes the drawer, the same shape as FilterSidebar and ShopFilterSidebar - the two other
  // panels in this app. A panel that can only be dismissed by hitting a target the width of a thumb
  // is a panel a keyboard user cannot leave.
  useEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };

    if (isOpen) {
      document.addEventListener("keydown", handleEscape);
    }

    return () => {
      document.removeEventListener("keydown", handleEscape);
    };
  }, [isOpen, onClose]);

  return (
    <>
      {/* Off-canvas is not the same as out of the page: a drawer parked at -280px still takes focus
          and is still read out, so it carries `invisible` and aria-hidden while it is closed. The
          backdrop is what a reader taps to put it back. */}
      {isOpen ? (
        <div
          className="fixed inset-0 bg-black/40 z-[9998] lg:hidden"
          onClick={onClose}
          aria-hidden="true"
        />
      ) : null}
      <div
        aria-hidden={!isOpen}
        className={`fixed top-0 left-0 h-full w-[280px] bg-white z-[9999] shadow transition-transform duration-300 ${
          isOpen ? "translate-x-0 visible" : "-translate-x-full invisible"
        }`}
      >
      <div className="flex items-center p-4 border-b">
        <Search size={18} className="text-gray-400 mr-2" />
        <input
          type="text"
          placeholder="Search for products"
          className="w-full outline-none text-sm"
        />
        <X size={18} className="ml-2 cursor-pointer" onClick={onClose} />
      </div>

      <div className="flex border-b text-sm font-semibold">
        <button
          onClick={() => setActiveTab("categories")}
          className={`flex-1 py-2 ${
            activeTab === "categories"
              ? "border-b-2 border-orange-500 text-orange-500"
              : "text-gray-500"
          }`}
        >
          Categories
        </button>
        <button
          onClick={() => setActiveTab("menu")}
          className={`flex-1 py-2 ${
            activeTab === "menu"
              ? "border-b-2 border-orange-500 text-orange-500"
              : "text-gray-500"
          }`}
        >
          Menu
        </button>
      </div>

      <div className="p-4 text-sm">
        {activeTab === "categories" && (
          <ul>
            {categories.map((item) => (
              <li
                key={item}
                onClick={() => handleCategoryClick(item)}
                className="py-2 border-b flex justify-between items-center cursor-pointer hover:text-orange-500"
              >
                {item} <ChevronRight size={16} />
              </li>
            ))}
          </ul>
        )}
        {activeTab === "menu" && (
          <ul>
            {menuItems.map((item) => (
              <li
                key={item.label}
                className="py-2 border-b hover:text-orange-500 cursor-pointer"
              >
                <Link href={item.path} onClick={onClose}>
                  {item.label}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
      </div>
    </>
  );
};

export default SidebarMobile;
