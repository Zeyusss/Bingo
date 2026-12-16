"use client";

import { ShoppingBag } from "lucide-react";
import { useStore } from "../../../store";
import useUser from "../../../hooks/useUser";
import { LAYER } from "@packages/utils/layers";

interface FloatingCartButtonProps {
  onClick: () => void;
}

export default function FloatingCartButton({ onClick }: FloatingCartButtonProps) {
  const { getAuthenticatedCart, isLoadingCart } = useStore();
  const { user, isLoading } = useUser();
  

  const cart = getAuthenticatedCart(user);
  const totalItems = cart.reduce((sum, item) => sum + (item.quantity || 0), 0);


  // While the cart is loading, an empty count means "not known yet", not "empty":
  // hiding the button made a signed-in buyer think the cart was gone.
  if (!user || isLoading) return null;
  if (totalItems === 0 && !isLoadingCart) return null;

  return (
    <button
      onClick={onClick}
      style={{ zIndex: LAYER.popover }}
      className="fixed bottom-6 right-6 bg-gradient-to-r from-blue-600 to-blue-700 hover:from-blue-700 hover:to-blue-800 text-white rounded-full p-4 shadow-xl transition-all duration-300 hover:scale-110 hover:shadow-2xl focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 group"
      aria-label="Open shopping cart"
    >
      <div className="relative">
        <ShoppingBag size={24} className="transition-transform duration-300 group-hover:scale-110" />
        {totalItems > 0 && (
          <span className="absolute -top-2 -right-2 bg-red-500 text-white text-xs rounded-full h-6 min-w-6 px-0.5 flex items-center justify-center font-medium animate-pulse shadow-lg">
            {totalItems > 99 ? '99+' : totalItems}
          </span>
        )}
        {totalItems === 0 && isLoadingCart && (
          // Same badge as the count, so it reads as the cart's own state rather
          // than as a notification.
          <span
            className="absolute -top-2 -right-2 bg-red-500 text-white text-xs rounded-full h-6 w-6 flex items-center justify-center font-medium shadow-lg"
            aria-label="Loading your cart"
          >
            <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-white/40 border-t-white" />
          </span>
        )}
      </div>
    </button>
  );
}
