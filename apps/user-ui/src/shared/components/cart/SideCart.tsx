"use client";

import { useStore } from "../../../store";
import useUser from "../../../hooks/useUser";
import useLocationTracking from "../../../hooks/useLocationTracking";
import useDeviceTracking from "../../../hooks/useDeviceTracking";
import { X, ShoppingBag, Plus, Minus, Trash2 } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { formatEgp } from "@packages/utils/currency";
import { lineKeyOf } from "../../../utils/variant-key";
import { cartSubtotal, cartUnitPrice } from "../../../utils/cart-price";
import { LAYER } from "@packages/utils/layers";
import { lockBodyScroll } from "@packages/utils/body-scroll-lock";

interface SideCartProps {
  isOpen: boolean;
  onClose: () => void;
}

export default function SideCart({ isOpen, onClose }: SideCartProps) {
  const { getAuthenticatedCart, updateCartItemQuantity, removeFromCart } = useStore();
  const { user } = useUser();
  

  const cart = getAuthenticatedCart(user);
  const location = useLocationTracking();
  const deviceInfo = useDeviceTracking();
  const [mounted, setMounted] = useState(false);
  const [isAnimating, setIsAnimating] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (isOpen) {
      setIsAnimating(true);
      // The lock restores whatever was there when it is released, rather than clearing the page to
      // a value nobody set. Two overlays can be open together, so it is counted.
      const release = lockBodyScroll(document.body);
      return () => release();
    }
    setTimeout(() => setIsAnimating(false), 300);
    return undefined;
  }, [isOpen]);

  if (!mounted) return null;

  const totalItems = cart?.reduce((sum: number, item: any) => sum + (item.quantity || 1), 0) || 0;
  // The same sum the cart page shows, from the same helper: the side cart used
  // to total `price` alone while the page summed `sale_price`.
  const totalPrice = cartSubtotal(cart);

  const handleQuantityChange = (itemId: string, variantKey: string, newQuantity: number) => {
    if (newQuantity <= 0) {
      removeFromCart(itemId, user, location, deviceInfo, variantKey);
    } else {
      updateCartItemQuantity(itemId, newQuantity, user, location, deviceInfo, variantKey);
    }
  };

  return (
    <>
      {(isOpen || isAnimating) && (
        // Two rungs, and no positioned ancestor between either of them and the body.
        //
        // The scrim has to leave the app's own bars live - the menu button must still open the drawer
        // while the cart is open - so it sits below chrome at LAYER.scrim. The panel has to be above
        // those bars, because the header painted across its title and its close control, so it sits
        // above chrome at LAYER.sheet and still below the drawer's scrim.
        //
        // The wrapper is gone on purpose. `position: fixed` creates a stacking context even at
        // `z-index: auto`, so a fixed wrapper holding both children put their rungs inside it and the
        // panel never competed with the header at all: measured on the stack, the panel at 35, then at
        // 1000, then at 9999 all left the header painting over it, and only a rung on the wrapper
        // itself moved it - which is the one number that would collapse the split again. As siblings
        // in the root both children resolve against the header, which is the comparison that matters.
        //
        // And `position: fixed` is not the only property that creates one, and a property being present
        // is not a context being made: each of these counts at a value other than its own default.
        // `transform`, `filter`, `perspective`, `clip-path`, `mask` at anything but `none`; `opacity`
        // below 1; `mix-blend-mode` other than `normal`; `backdrop-filter` other than `none`; and
        // `scale`, `rotate` and `translate` other than `none` - their default IS `none`, so `scale: 1`
        // and `translate: 0` are already contexts, where `opacity: 1` is not. Those three are the
        // individual transform properties, and this tree does not write them yet: its Tailwind v3 emits
        // `rotate-45`, `scale-105` and `-translate-y-1/2` as `transform`, which is the first item on the
        // list. A Tailwind v4 upgrade turns them into `rotate: 45deg` and the rest, which is why they
        // are named here - the upgrade changes which property is written, not which context is made.
        // `will-change` creates one only when it names a property that would.
        //
        // Unconditionally: `isolation: isolate`, `content-visibility: auto` - the one that arrives as a
        // harmless perf tweak - and `contain` at `layout`, `paint`, `strict` or `content`.
        //
        // Not a context: `contain: size` on its own. So a wrapper above these two children that carries
        // any of the first group at a value that counts, or any of the second, puts both rungs inside it
        // and collapses the split the same way the fixed wrapper did - and no case in the layer spec can
        // see it, because jsdom does not compute stacking.
        //
        // What the split costs: with the scrim at 25 and the header at 30 the whole header sits above
        // the cart's scrim, not only the menu button. On any width where the panel is narrower than
        // the viewport every header control therefore stays live while the cart is open. That is the
        // price of keeping the menu usable, and it is written down here rather than discovered.
        <>
          <div
            className={`fixed inset-0 bg-black transition-opacity duration-300 ${
              isOpen ? 'bg-opacity-50' : 'bg-opacity-0'
            }`}
            style={{ zIndex: LAYER.scrim }}
            onClick={onClose}
          />
            <div
              style={{ zIndex: LAYER.sheet }}
              className={`fixed right-0 top-0 h-full w-full max-w-md transform transition-transform duration-300 ease-in-out ${
              isOpen ? 'translate-x-0' : 'translate-x-full'
            }`}>
              <div className="flex h-full flex-col bg-white shadow-2xl">
                <div className="flex items-center justify-between px-6 py-4 border-b bg-gray-50">
                  <div>
                    <h2 className="text-lg font-semibold text-gray-900">
                      Shopping Cart
                    </h2>
                    <p className="text-sm text-gray-500">
                      {totalItems} {totalItems === 1 ? 'item' : 'items'}
                    </p>
                  </div>
                  <button
                    onClick={onClose}
                    className="p-2 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-full transition-all"
                  >
                    <X className="h-5 w-5" />
                  </button>
                </div>

                <div className="flex-1 overflow-y-auto">
                  {!user?.id ? (
                    <div className="flex flex-col items-center justify-center h-full text-center px-6">
                      <div className="w-20 h-20 bg-orange-100 rounded-full flex items-center justify-center mb-4">
                        <ShoppingBag className="h-10 w-10 text-orange-500" />
                      </div>
                      <h3 className="text-xl font-semibold text-gray-900 mb-2">
                        Sign in to shop
                      </h3>
                      <p className="text-gray-500 mb-6 max-w-sm">
                        Create an account or sign in to save items, track orders, and enjoy a personalized shopping experience.
                      </p>
                      <div className="space-y-3 w-full max-w-xs">
                        <Link
                          href="/login"
                          className="block w-full bg-orange-500 hover:bg-orange-600 text-white px-6 py-3 rounded-lg font-medium transition-colors text-center"
                          onClick={onClose}
                        >
                          Sign In
                        </Link>
                        <Link
                          href="/signup"
                          className="block w-full border border-orange-500 text-orange-500 hover:bg-orange-50 px-6 py-3 rounded-lg font-medium transition-colors text-center"
                          onClick={onClose}
                        >
                          Create Account
                        </Link>
                      </div>
                    </div>
                  ) : cart?.length === 0 ? (
                    <div className="flex flex-col items-center justify-center h-full text-center px-6">
                      <div className="w-20 h-20 bg-gray-100 rounded-full flex items-center justify-center mb-4">
                        <ShoppingBag className="h-10 w-10 text-gray-400" />
                      </div>
                      <h3 className="text-xl font-semibold text-gray-900 mb-2">
                        Your cart is empty
                      </h3>
                      <p className="text-gray-500 mb-6">
                        Discover amazing products and add them to your cart!
                      </p>
                      <Link
                        href="/"
                        className="bg-orange-500 hover:bg-orange-600 text-white px-6 py-3 rounded-lg font-medium transition-colors"
                        onClick={onClose}
                      >
                        Continue Shopping
                      </Link>
                    </div>
                  ) : (
                    <div className="px-4 py-2">
                      <div className="space-y-3">
                        {cart?.map((item: any) => {
                          const itemPrice = cartUnitPrice(item);
                          const itemQuantity = item.quantity || 1;
                          const itemTotal = itemPrice * itemQuantity;
                          
                          return (
                            <div key={`${item.id}|${lineKeyOf(item)}`} className="bg-white border border-gray-200 rounded-lg p-4 hover:shadow-sm transition-shadow">
                              <div className="flex items-start space-x-3">
                                <div className="flex-shrink-0">
                                  <img
                                    src={item.images?.[0]?.url || item.image || "/assets/categories/default.jpg"}
                                    alt={item.name}
                                    className="h-16 w-16 object-cover rounded-md border"
                                  />
                                </div>
                                <div className="flex-1 min-w-0">
                                  <h4 className="text-sm font-medium text-gray-900 line-clamp-2 mb-1">
                                    {item.title || item.name}
                                  </h4>
                                  {(item.selectedOptions?.color || item.selectedOptions?.size) && (
                                    <p className="text-xs text-gray-500 mb-1">
                                      {[item.selectedOptions?.color, item.selectedOptions?.size].filter(Boolean).join(' / ')}
                                    </p>
                                  )}
                                  <p className="text-sm text-gray-500 mb-2">
                                    {formatEgp(itemPrice.toFixed(2))} each
                                  </p>
                                  
                                  <div className="flex items-center justify-between">
                                    <div className="flex items-center space-x-2">
                                      <button
                                        onClick={() => handleQuantityChange(item.id, lineKeyOf(item), itemQuantity - 1)}
                                        className="p-1 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded transition-all"
                                        disabled={itemQuantity <= 1}
                                      >
                                        <Minus className="h-4 w-4" />
                                      </button>
                                      <span className="px-3 py-1 bg-gray-50 rounded text-sm font-medium min-w-[2.5rem] text-center">
                                        {itemQuantity}
                                      </span>
                                      <button
                                        onClick={() => handleQuantityChange(item.id, lineKeyOf(item), itemQuantity + 1)}
                                        className={`p-1 rounded transition-all ${
                                          itemQuantity >= (item.stock || 0)
                                            ? 'text-gray-300 cursor-not-allowed'
                                            : 'text-gray-400 hover:text-gray-600 hover:bg-gray-100'
                                        }`}
                                        disabled={itemQuantity >= (item.stock || 0)}
                                      >
                                        <Plus className="h-4 w-4" />
                                      </button>
                                    </div>
                                    
                                    <div className="flex items-center space-x-2">
                                      <span className="text-sm font-semibold text-gray-900">
                                        {formatEgp(itemTotal.toFixed(2))}
                                      </span>
                                      <button
                                        onClick={() => removeFromCart(item.id, user, location, deviceInfo, lineKeyOf(item))}
                                        className="p-1 text-gray-400 hover:text-red-500 hover:bg-red-50 rounded transition-all"
                                      >
                                        <Trash2 className="h-4 w-4" />
                                      </button>
                                    </div>
                                  </div>
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>

                {user?.id && cart?.length > 0 && (
                  <div className="border-t bg-gray-50 px-4 py-4">
                    <div className="space-y-4">
                      <div className="flex justify-between items-center">
                        <span className="text-sm text-gray-600">Subtotal ({totalItems} items)</span>
                        <span className="text-lg font-bold text-gray-900">{formatEgp(totalPrice)}</span>
                      </div>
                      
                      <div className="space-y-2">
                        <Link
                          href="/cart"
                          className="block w-full bg-orange-500 hover:bg-orange-600 text-white text-center py-3 rounded-lg font-semibold transition-colors shadow-sm"
                          onClick={onClose}
                        >
                          View Cart & Checkout
                        </Link>
                        <button
                          onClick={onClose}
                          className="block w-full border border-gray-300 text-gray-700 hover:bg-gray-50 text-center py-3 rounded-lg font-medium transition-colors"
                        >
                          Continue Shopping
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
        </>
      )}
    </>
  );
}
