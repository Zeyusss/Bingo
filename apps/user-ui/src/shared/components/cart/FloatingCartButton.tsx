"use client";

import { ShoppingBag } from "lucide-react";
import { useStore } from "../../../store";
import useUser from "../../../hooks/useUser";
import { LAYER } from "@packages/utils/layers";
import { cartOwnerLoadedInThisTab } from "../../../utils/cart-owner-this-tab";

interface FloatingCartButtonProps {
  onClick: () => void;
}

export default function FloatingCartButton({ onClick }: FloatingCartButtonProps) {
  const { getAuthenticatedCart, isLoadingCart, cartOwnerId } = useStore();
  const { user, isLoading, isError } = useUser();

  // A session read that failed is not a signed-out buyer: the button keeps its last known count and
  // stays the way back to what they picked, instead of disappearing mid-shop with no empty state and
  // no error. The count comes from `cartOwnerId`, and only when **this tab** loaded that owner's cart
  // - the id is persisted and outlives a session on a shared browser, so an ungated fallback could
  // print one buyer's count under another buyer's session. A signed-out buyer still gets nothing,
  // because a 401 is an answer and does not land here.
  const owner =
    user ??
    (isError && cartOwnerId && cartOwnerLoadedInThisTab() === cartOwnerId ? { id: cartOwnerId } : null);

  const cart = getAuthenticatedCart(owner);
  const totalItems = cart.reduce((sum, item) => sum + (item.quantity || 0), 0);


  // While the cart is loading, an empty count means "not known yet", not "empty":
  // hiding the button made a signed-in buyer think the cart was gone.
  if (!owner || isLoading) return null;
  if (totalItems === 0 && !isLoadingCart) return null;

  // The offset is two: this button floats over the bottom nav on a phone, and `bottom-6` put it
  // over that bar's last item - the Account icon - so a signed-in buyer's last nav control was
  // crowded by a control that is not part of the bar. `bottom-20` clears the bar's height; from
  // `lg` the bar is hidden (`lg:hidden` on MobileBottomNav), so the button drops back to `bottom-6`
  // and nothing moves on a desktop.
  //
  // The margin is the safe-area inset, and it is here rather than folded into a bigger constant on
  // purpose: the bar grows by that inset on a device that has one (its own padding-bottom does the
  // same), so a fixed `bottom-20` would clear a 60px bar and graze a 94px one. Both elements move
  // by the same inset, so the clearance between them stays what it is on a device with no inset -
  // and no browser frame reproduces a device's inset, which is why this is derived rather than
  // measured.
  return (
    <button
      onClick={onClick}
      style={{ zIndex: LAYER.popover }}
      className="fixed bottom-20 mb-[env(safe-area-inset-bottom)] right-6 lg:bottom-6 lg:mb-0 bg-gradient-to-r from-blue-600 to-blue-700 hover:from-blue-700 hover:to-blue-800 text-white rounded-full p-4 shadow-xl transition-all duration-300 hover:scale-110 hover:shadow-2xl focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 group"
      aria-label="Open shopping cart"
    >
      <div className="relative">
        <ShoppingBag size={24} className="transition-transform duration-300 group-hover:scale-110" />
        {totalItems > 0 && (
          <span
            data-testid="cart-count-badge"
            className="absolute -top-2 -right-2 bg-red-500 text-white text-xs rounded-full h-6 min-w-6 px-0.5 flex items-center justify-center font-medium animate-pulse shadow-lg"
          >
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
