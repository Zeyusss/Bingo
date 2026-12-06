"use client";
import { useQuery } from "@tanstack/react-query";
import { Phone, Lock, ShieldCheck, Loader2, X } from "lucide-react";
import useDeviceTracking from "apps/user-ui/src/hooks/useDeviceTracking";
import useLocationTracking from "apps/user-ui/src/hooks/useLocationTracking";
import useUser from "apps/user-ui/src/hooks/useUser";
import { useStore } from "apps/user-ui/src/store";
import axiosInstance from "apps/user-ui/src/utils/axiosInstance";
import Image from "next/image";
import { useRouter } from "next/navigation";
import React, { useEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import InterestedInCard from "./InterestedInCard";
import ShippingAddressSection from "apps/user-ui/src/shared/components/shippingAddress";
import Footer from "apps/user-ui/src/shared/components/homepage/Footer";
import { formatEgp, FREE_SHIPPING_THRESHOLD_EGP } from "@packages/utils/currency";
import { isLine, lineKeyOf } from "apps/user-ui/src/utils/variant-key";
import { cartLineTotal, cartSubtotal, cartUnitPrice } from "apps/user-ui/src/utils/cart-price";
import {
  cartSignature,
  couponTransition,
  couponUncheckedMessage,
  reverifyCouponForCart,
} from "apps/user-ui/src/utils/cart-coupon";

// The quantity control, the same on the table and on the mobile card: the two
// used to be written twice, and a change to the stock rule in one of them would
// have let a phone add a unit the desktop refused.
const QuantityStepper = ({
  quantity,
  stock,
  onDecrease,
  onIncrease,
}: {
  quantity: number;
  stock?: number;
  onDecrease: () => void;
  onIncrease: () => void;
}) => {
  const atStock = Boolean(stock && stock > 0 && quantity >= stock);
  return (
    <>
      <div className="inline-flex items-center border border-gray-300 rounded-lg overflow-hidden shadow-sm">
        <button
          type="button"
          aria-label="Decrease quantity"
          onClick={onDecrease}
          disabled={quantity <= 1}
          className="px-3 py-2 text-gray-700 hover:bg-orange-100 hover:text-orange-500 transition-colors duration-200 font-medium disabled:opacity-50"
        >
          −
        </button>
        <span className="px-3 py-2 text-sm font-medium bg-gray-50 min-w-[2.5rem] text-center">
          {quantity}
        </span>
        <button
          type="button"
          aria-label="Increase quantity"
          onClick={onIncrease}
          disabled={atStock}
          className={`px-3 py-2 font-medium transition-colors duration-200 ${
            atStock
              ? "bg-gray-200 text-gray-400 cursor-not-allowed"
              : "text-gray-700 hover:bg-orange-100 hover:text-orange-500"
          }`}
        >
          +
        </button>
      </div>
      {stock && stock > 0 ? (
        <div className="text-xs text-gray-500 mt-2 whitespace-nowrap">{stock} in stock</div>
      ) : null}
    </>
  );
};

// The chosen colour and size of a line, in one place for both layouts.
const LineOptions = ({ item }: { item: any }) => (
  <div className="space-y-1">
    {item?.selectedOptions?.color && (
      <div className="flex items-center gap-2 text-sm text-gray-600">
        <span className="font-medium">Color:</span>
        <span>{item.selectedOptions.color}</span>
      </div>
    )}
    {item?.selectedOptions?.size && (
      <div className="flex items-center gap-2 text-sm text-gray-600">
        <span className="font-medium">Size:</span>
        <span>{item.selectedOptions.size}</span>
      </div>
    )}
  </div>
);

const CartPage = () => {
  const router = useRouter();
  const { user, isLoading } = useUser();
  const location = useLocationTracking();
  const deviceInfo = useDeviceTracking();
  const {
    getAuthenticatedCart,
    removeFromCart,
    updateCartItemQuantity,
    isLoadingCart,
    loadCartFromBackend,
    cartOwnerId,
  } = useStore();
  

  const cart = getAuthenticatedCart(user);

  const [couponCode, setCouponCode] = useState("");
  const [discountProductId, setDiscountProductId] = useState("");
  const [discountPercent, setDiscountPercent] = useState(0);
  const [discountAmount, setDiscountAmount] = useState(0);
  const [storedCouponCode, setStoredCouponCode] = useState("");
  // The cart the stored coupon was checked against. When the cart changes, the
  // coupon is checked again.
  const [couponCartSignature, setCouponCartSignature] = useState("");
  const [selectedAddressId, setSelectedAddressId] = useState("");
  const [error, setError] = useState("");
  // A notice, not an error: the coupon is still applied and nothing was lost.
  const [couponNotice, setCouponNotice] = useState("");
  const [loading, setLoading] = useState(false);
  const [showAddressModal, setShowAddressModal] = useState(false);
  // An empty cart and a cart that has not arrived yet look the same otherwise.
  const cartStillLoading = isLoadingCart && (cart?.length || 0) === 0;
  const [slowCartLoad, setSlowCartLoad] = useState(false);
  const [cartLoadFailed, setCartLoadFailed] = useState(false);
  // Loading and failed both mean the cart is not known, and neither may read as
  // an empty cart: no zero totals, no "0 items", no enabled checkout.
  const cartUnknown = cartStillLoading || cartLoadFailed;

  // A failed load leaves an empty cart behind, and the login toast is gone by the
  // time the buyer opens this page. Load here too, and keep the failure on the
  // page instead of only in a toast.
  useEffect(() => {
    if (!user?.id || cartOwnerId === user.id) return;
    let cancelled = false;
    setCartLoadFailed(false);
    loadCartFromBackend(user).catch(() => {
      if (!cancelled) setCartLoadFailed(true);
    });
    return () => {
      cancelled = true;
    };
  }, [user?.id, cartOwnerId, loadCartFromBackend]);

  const retryCartLoad = () => {
    if (!user?.id) return;
    setCartLoadFailed(false);
    loadCartFromBackend(user).catch(() => setCartLoadFailed(true));
  };

  useEffect(() => {
    if (!cartStillLoading) {
      setSlowCartLoad(false);
      return;
    }
    const timer = setTimeout(() => setSlowCartLoad(true), 5000);
    return () => clearTimeout(timer);
  }, [cartStillLoading]);

  // One number for the rows, the line totals and the cart total: the same
  // helper the side cart and the checkout summary use.
  const subtotal = cartSubtotal(cart);

  const { data: addresses = [] } = useQuery<any[], Error>({
    queryKey: ["shipping-addresses"],
    queryFn: async () => {
      const res = await axiosInstance.get("/api/shipping-addresses");
      return res.data.addresses;
    },
  });

  
  useEffect(() => {
    if (addresses.length && !selectedAddressId) {
      const defaultAddr = addresses.find((a) => a.isDefault);
      if (defaultAddr) setSelectedAddressId(defaultAddr.id);
    }
  }, [addresses, selectedAddressId]);

  useEffect(() => {
    if (!isLoading && !user) {
      router.replace("/login");
    }
  }, [isLoading, user, router]);

  // The coupon was checked against the cart as it was then. Changing the cart
  // changes what it is worth, or whether it applies at all, so the stored code
  // is checked again.
  //
  // Three rules, all of them because this check now runs on its own:
  // - debounced, because a buyer clicking the quantity up three times is one
  //   cart, not three checks, and the verify-coupon limiter counts every call;
  // - the coupon is cleared only on an answer saying it does not apply. A 429
  //   or a dropped request is not a verdict, so the coupon stays and the check
  //   retries quietly; a buyer must not lose a discount they are entitled to
  //   because they edited their cart;
  // - an answer that belongs to a cart no longer on screen changes nothing.
  const cartSignatureNow = cartSignature(cart);
  const couponCheckToken = useRef(0);
  // Failures are counted per cart shape, so a later edit starts a fresh count
  // instead of inheriting one that already reached the sentence.
  const couponRetries = useRef<{ signature: string; count: number }>({ signature: "", count: 0 });
  // The pending retry, so unmounting or editing the cart again cancels it
  // rather than letting it fire a check for a cart that is gone.
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (retryTimer.current) clearTimeout(retryTimer.current);
    },
    []
  );
  const [couponCheckNonce, setCouponCheckNonce] = useState(0);
  const cartSignatureRef = useRef(cartSignatureNow);
  cartSignatureRef.current = cartSignatureNow;

  useEffect(() => {
    if (!storedCouponCode || cartUnknown) return;
    if (cartSignatureNow === couponCartSignature) return;
    const token = ++couponCheckToken.current;
    let cancelled = false;
    const debounce = setTimeout(() => {
      void reverifyCouponForCart({
        code: storedCouponCode,
        cart,
        // Quiet: the buyer did not send this, so a failure says nothing here.
        // The three-failure notice below is the only thing they ever read.
        verify: (code, lines) =>
          axiosInstance
            .put(
              "/order/api/verify-coupon",
              { couponCode: code, cart: lines },
              { quiet: true } as any
            )
            .then((res) => res.data),
        currentSignature: () => cartSignatureRef.current,
        isLatest: () => token === couponCheckToken.current,
      }).then((result) => {
        if (cancelled || !result) return;
        const transition = couponTransition(
          { code: storedCouponCode, discountAmount, discountPercent, discountProductId },
          result
        );
        if (transition.retry) {
          // No answer: the coupon stays exactly as it is, and the check comes
          // back. Only after it keeps failing does the buyer hear about it, and
          // even then the coupon is not taken away.
          if (couponRetries.current.signature !== cartSignatureNow) {
            couponRetries.current = { signature: cartSignatureNow, count: 0 };
          }
          couponRetries.current.count += 1;
          if (couponRetries.current.count >= 3) {
            setCouponNotice(couponUncheckedMessage(storedCouponCode));
            return;
          }
          if (retryTimer.current) clearTimeout(retryTimer.current);
          retryTimer.current = setTimeout(() => setCouponCheckNonce((n) => n + 1), 4000);
          return;
        }
        // A real answer resets the count: the next cart edit starts at one.
        couponRetries.current = { signature: cartSignatureNow, count: 0 };
        setCouponNotice("");
        if (transition.signature) setCouponCartSignature(transition.signature);
        setStoredCouponCode(transition.coupon.code);
        setDiscountAmount(transition.coupon.discountAmount);
        setDiscountPercent(transition.coupon.discountPercent);
        setDiscountProductId(transition.coupon.discountProductId);
        if (transition.message) setError(transition.message);
      });
    }, 600);
    return () => {
      cancelled = true;
      clearTimeout(debounce);
      // A newer cart change cancels the pending retry: the check for this cart
      // is no longer the one that matters.
      if (retryTimer.current) {
        clearTimeout(retryTimer.current);
        retryTimer.current = null;
      }
    };
  }, [
    cartSignatureNow,
    couponCartSignature,
    storedCouponCode,
    cartUnknown,
    cart,
    couponCheckNonce,
  ]);

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin" />
      </div>
    );
  }

  if (!user) {
    return null;
  }

  // Both buttons go through the store, which persists the line to the update
  // endpoint and puts the old number back if the server refuses. Changing the
  // store directly here left the page showing a quantity the server never
  // took, so the buyer came back to the old number.
  const decreaseQuantity = (id: string, variantKey: string) => {
    const line = cart.find((item: any) => isLine(item, id, variantKey));
    const currentQuantity = line?.quantity ?? 1;
    if (!line || currentQuantity <= 1) return;
    void updateCartItemQuantity(
      id,
      currentQuantity - 1,
      user,
      location,
      deviceInfo,
      variantKey
    );
  };

  const increaseQuantity = (id: string, variantKey: string) => {
    const line = cart.find((item: any) => isLine(item, id, variantKey));
    if (!line) return;
    const currentQuantity = line.quantity ?? 1;
    const stock = line.stock ?? 0;
    // Stop at stock when it is known. When stock is not recorded the button
    // stays enabled (the server checks stock at checkout); the quantity used
    // to drop to 0 here.
    if (stock > 0 && currentQuantity >= stock) return;
    void updateCartItemQuantity(
      id,
      currentQuantity + 1,
      user,
      location,
      deviceInfo,
      variantKey
    );
  };

  const removeItem = (id: string, variantKey: string) => {
    removeFromCart(id, user, location, deviceInfo, variantKey);
  };

  const couponCodeApplyHandler = async () => {
    setError("");
    // A rejection is about this attempt, not about the coupon that is applied:
    // the old "we could not re-check it" notice must not sit beside a rejection
    // while the totals show no discount.
    setCouponNotice("");
    if (!couponCode.trim()) {
      setError("Coupon code is required!");
      return;
    }
    try {
      const res = await axiosInstance.put("/order/api/verify-coupon", {
        couponCode: couponCode.trim(),
        cart,
      });

      if (res.data.valid) {
        setStoredCouponCode(couponCode.trim());
        setDiscountAmount(parseFloat(res.data.discountAmount));
        setDiscountPercent(res.data.discount);
        setDiscountProductId(res.data.discountedProductId);
        setCouponCartSignature(cartSignature(cart));
        setCouponCode("");
      } else {
        setDiscountAmount(0);
        setDiscountPercent(0);
        setDiscountProductId("");
        setError(res.data.message || "Invalid coupon.");
      }
    } catch (err: any) {
      setDiscountAmount(0);
      setDiscountPercent(0);
      setDiscountProductId("");
      setError(err?.response?.data?.message || "Error verifying coupon.");
    }
  };

  const createPaymentSession = async () => {
    if (!cart || cart.length === 0) {
      toast.error("Cart is empty or invalid.");
      return;
    }

    if (!selectedAddressId) {
      toast.error("Please add an address first.");
      return;
    }

    setLoading(true);
    try {
      const res = await axiosInstance.post(
        "/order/api/create-payment-session",
        {
          cart,
          selectedAddressId,
          coupon: {
            code: storedCouponCode,
            discountAmount,
            discountPercent,
            discountProductId,
          },
        }
      );
      router.push(`/checkout?sessionId=${res.data.sessionId}`);
    } catch (error: any) {
      // Say what the server said. "Something went wrong" left the buyer with no
      // idea whether the address, the coupon or the stock was the problem.
      toast.error(error?.response?.data?.message || "Could not start checkout. Please try again.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div>
      <div className="max-w-[1240px] mx-auto px-4 py-10">
        <div className="lg:flex gap-8">
          {/* Left side */}
          <div className="w-full lg:w-[70%]">
            {/* Free Shipping Indicator */}
            <div className={`border rounded-md p-4 mb-6 ${
              subtotal >= 5000 
                ? "bg-green-50 border-green-200" 
                : "bg-orange-50 border-orange-200"
            } ${cartUnknown ? "opacity-50" : ""}`}>
              {subtotal >= 5000 ? (
                <>
                  <div className="flex items-center gap-2 mb-2">
                    <div className="w-3 h-3 bg-green-500 rounded-full"></div>
                    <p className="text-sm font-medium text-green-700">
                      🎉 Your order qualifies for free shipping!
                    </p>
                  </div>
                  <div className="h-2 bg-green-100 rounded-full overflow-hidden">
                    <div className="h-full w-full bg-green-500 rounded-full" />
                  </div>
                </>
              ) : (
                <>
                  <div className="flex justify-between items-center mb-2">
                    <p className="text-sm font-medium text-orange-600">
                      Free shipping at {formatEgp(FREE_SHIPPING_THRESHOLD_EGP)}
                    </p>
                    <p className="text-sm font-medium text-orange-800">
                      {formatEgp(FREE_SHIPPING_THRESHOLD_EGP - subtotal)} to go
                    </p>
                  </div>
                  <div className="h-2 bg-orange-100 rounded-full overflow-hidden">
                    <div 
                      className="h-full bg-orange-400 rounded-full transition-all duration-300"
                      style={{ width: `${Math.min((subtotal / FREE_SHIPPING_THRESHOLD_EGP) * 100, 100)}%` }}
                    />
                  </div>
                  <p className="text-xs text-orange-600 mt-2">
                    Add {formatEgp(FREE_SHIPPING_THRESHOLD_EGP - subtotal)} more to your cart for free shipping
                  </p>
                </>
              )}
            </div>
            {cartLoadFailed && (
              <div
                role="status"
                className="mb-6 flex flex-wrap items-center gap-3 rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900"
              >
                <span>We couldn&apos;t load your cart. Your cart hasn&apos;t been changed.</span>
                <button
                  type="button"
                  onClick={retryCartLoad}
                  className="font-semibold underline whitespace-nowrap"
                >
                  Retry
                </button>
              </div>
            )}

            {/* Cart Items Table */}
            <div className="bg-white shadow-lg rounded-xl border border-gray-100 overflow-hidden">
              <div className="px-6 py-4 bg-gray-50 border-b border-gray-200">
                <h3 className="text-lg font-semibold text-gray-800">Shopping Cart Items</h3>
                <p className="text-sm text-gray-600 mt-1">
                  {cartStillLoading
                    ? "Loading your cart…"
                    : cartLoadFailed
                      ? "Your cart could not be loaded"
                      : `${cart?.length || 0} ${cart?.length === 1 ? 'item' : 'items'} in your cart`}
                </p>
              </div>
              {/* A five-column table needs room the phone does not have: at
                  390px the title ran into the price and the quantity and line
                  total were pushed off the screen, so the numbers a buyer is
                  meant to add up were the ones they could not see. The table
                  waits for md (768px), where its fixed columns leave the title
                  a readable width; below that each line is a card. At sm (640px)
                  the fixed columns take 440 of 606px and leave the title 50px,
                  which is ten lines and a 293px row. */}
              <table className="w-full hidden md:table table-fixed">
                {/* The product column takes the free width; the three number
                    columns keep their place and their own size. Without fixed
                    widths the table split the slack between all five columns
                    and the title wrapped into a narrow strip with empty space
                    on either side of it. */}
                <colgroup>
                  <col className="w-11" />
                  <col />
                  <col className="w-[8rem]" />
                  <col className="w-[8.5rem]" />
                  <col className="w-[8.25rem]" />
                </colgroup>
                <thead className="bg-gray-50 border-b border-gray-200">
                  <tr className="text-left text-sm font-medium text-gray-700">
                    <th className="px-6 py-4 w-12"></th>
                    <th className="px-6 py-4">PRODUCT</th>
                    <th className="px-6 py-4 text-center">PRICE</th>
                    <th className="px-6 py-4 text-center">QUANTITY</th>
                    <th className="px-6 py-4 text-right">SUBTOTAL</th>
                  </tr>
                </thead>

                <tbody>
                  {cartStillLoading && (
                    <tr>
                      <td colSpan={5} className="px-6 py-10 text-center text-gray-500">
                        <span
                          role="status"
                          aria-label="Loading your cart"
                          className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-gray-300 border-t-orange-500 align-middle"
                        />
                        {slowCartLoad && (
                          <p className="mt-3 text-sm">This is taking longer than usual.</p>
                        )}
                      </td>
                    </tr>
                  )}
                  {cart.map((item: any) => {
                  return (
                    <tr
                      key={`${item.id}|${lineKeyOf(item)}`}
                      className="border-b border-gray-100 group hover:bg-orange-50 transition-colors duration-200"
                    >
                      {/* Remove Button */}
                      <td className="px-2 py-5 align-top">
                        <button
                          onClick={() => removeItem(item.id, lineKeyOf(item))}
                          className="p-2 rounded-full text-gray-400 hover:text-red-500 hover:bg-red-50 transition-all duration-200"
                          title="Remove item"
                          aria-label="Remove item"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </td>

                      {/* Product Info. The free width goes to this column: the
                          other three are fixed by their own content, so without
                          this the table split the slack between them and the
                          title wrapped into a narrow strip with empty space on
                          both sides of it. */}
                      <td className="px-4 py-5">
                        <div className="flex items-start gap-3">
                          <div className="relative shrink-0">
                            <Image
                              src={item.images?.[0]?.url || item.image || '/assets/categories/default.jpg'}
                              alt={item.title}
                              width={72}
                              height={72}
                              className="rounded-lg object-cover border border-gray-200 shadow-sm"
                            />
                          </div>
                          <div className="flex-1 min-w-0">
                            <h4 className="font-semibold text-gray-900 text-base leading-tight mb-2">
                              {item.title}
                            </h4>
                            <LineOptions item={item} />
                          </div>
                        </div>
                      </td>

                      {/* Price */}
                      <td className="px-3 py-5 text-center">
                        <div className="font-semibold text-gray-900 text-lg whitespace-nowrap">
                          {formatEgp(cartUnitPrice(item))}
                        </div>
                        <div className="text-xs text-gray-500 mt-1">per item</div>
                      </td>

                      {/* Quantity */}
                      <td className="px-3 py-5 text-center">
                        <QuantityStepper
                          quantity={item.quantity ?? 1}
                          stock={item.stock}
                          onDecrease={() => decreaseQuantity(item.id, lineKeyOf(item))}
                          onIncrease={() => increaseQuantity(item.id, lineKeyOf(item))}
                        />
                      </td>

                      {/* Subtotal */}
                      <td className="px-3 py-5 text-right">
                        <div className="font-bold text-orange-500 text-lg whitespace-nowrap">
                          {formatEgp(cartLineTotal(item))}
                        </div>
                      </td>
                    </tr>
                  );
                  })}
                </tbody>
              </table>

              {/* The same lines as cards, below 768px. */}
              <ul className="md:hidden divide-y divide-gray-100">
                {cartStillLoading && (
                  <li className="px-4 py-10 text-center text-gray-500">
                    <span
                      role="status"
                      aria-label="Loading your cart"
                      className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-gray-300 border-t-orange-500 align-middle"
                    />
                    {slowCartLoad && (
                      <p className="mt-3 text-sm">This is taking longer than usual.</p>
                    )}
                  </li>
                )}
                {cart.map((item: any) => (
                  <li key={`${item.id}|${lineKeyOf(item)}`} className="p-4">
                    <div className="flex items-start gap-3">
                      <Image
                        src={item.images?.[0]?.url || item.image || '/assets/categories/default.jpg'}
                        alt={item.title}
                        width={72}
                        height={72}
                        className="rounded-lg object-cover border border-gray-200 shadow-sm shrink-0"
                      />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-start justify-between gap-2">
                          <h4 className="font-semibold text-gray-900 text-sm leading-tight">
                            {item.title}
                          </h4>
                          <button
                            onClick={() => removeItem(item.id, lineKeyOf(item))}
                            className="p-1.5 -mr-1 rounded-full text-gray-400 hover:text-red-500 hover:bg-red-50 transition-colors duration-200 shrink-0"
                            title="Remove item"
                            aria-label="Remove item"
                          >
                            <X className="w-4 h-4" />
                          </button>
                        </div>
                        <div className="mt-1">
                          <LineOptions item={item} />
                        </div>
                        <div className="mt-2 text-sm text-gray-600">
                          {formatEgp(cartUnitPrice(item))} each
                        </div>
                      </div>
                    </div>
                    <div className="mt-3 flex items-end justify-between gap-3">
                      <QuantityStepper
                        quantity={item.quantity ?? 1}
                        stock={item.stock}
                        onDecrease={() => decreaseQuantity(item.id, lineKeyOf(item))}
                        onIncrease={() => increaseQuantity(item.id, lineKeyOf(item))}
                      />
                      <div className="text-right">
                        <div className="text-xs text-gray-500">Line total</div>
                        <div className="font-bold text-orange-500 text-lg whitespace-nowrap">
                          {formatEgp(cartLineTotal(item))}
                        </div>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>

              {/* Coupon Section */}
              <div className="px-6 py-6 bg-gray-50 border-t border-gray-200">
                <div className="flex flex-col lg:flex-row items-start lg:items-end justify-between gap-6">
                  <div className="flex flex-col sm:flex-row items-start sm:items-end gap-4 flex-1">
                    <div className="flex-1 max-w-xs">
                      <label className="block text-sm font-medium text-gray-700 mb-2">Have a coupon?</label>
                      <input
                        value={couponCode}
                        onChange={(e) => setCouponCode(e.target.value)}
                        placeholder="Enter coupon code"
                        className="w-full border border-gray-300 rounded-lg px-4 py-3 outline-none focus:ring-2 focus:ring-orange-300 focus:border-orange-300 transition-all duration-200"
                      />
                    </div>
                    <button
                      onClick={couponCodeApplyHandler}
                      className="bg-orange-400 hover:bg-orange-500 text-white rounded-lg px-6 py-3 font-medium transition-colors duration-200 shadow-sm hover:shadow-md whitespace-nowrap"
                    >
                      Apply Coupon
                    </button>
                  </div>
                  
                  {/* Cart Summary */}
                  <div className="text-right">
                    <div className="text-sm text-gray-600">Cart Total</div>
                    <div className="text-2xl font-bold text-gray-900">{formatEgp(subtotal)}</div>
                  </div>
                </div>

                {/* Error message */}
                {error && (
                  <div className="mt-4 p-3 bg-red-50 border border-red-200 rounded-lg">
                    <p className="text-red-600 text-sm">{error}</p>
                  </div>
                )}

                {/* A notice, not an error: the coupon is still applied. */}
                {couponNotice && (
                  <div className="mt-4 p-3 bg-amber-50 border border-amber-200 rounded-lg">
                    <p className="text-amber-800 text-sm">{couponNotice}</p>
                  </div>
                )}
              </div>


            </div>

            {/* Trust Indicators */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-6 mt-8">
              <div className="bg-white p-6 rounded-xl shadow-sm border border-gray-100 flex items-start gap-4 hover:shadow-md transition-shadow duration-200">
                <div className="p-2 bg-orange-50 rounded-lg">
                  <Phone className="text-orange-500 w-5 h-5" />
                </div>
                <div>
                  <h4 className="font-semibold text-gray-900 mb-2">Need Help?</h4>
                  <p className="text-sm text-gray-600 leading-relaxed">
                    Our customer support team is ready to assist you.{" "}
                    <a href="#" className="text-blue-600 underline hover:text-blue-700 transition-colors">
                      Contact Us
                    </a>
                  </p>
                </div>
              </div>
              <div className="bg-white p-6 rounded-xl shadow-sm border border-gray-100 flex items-start gap-4 hover:shadow-md transition-shadow duration-200">
                <div className="p-2 bg-orange-50 rounded-lg">
                  <Lock className="text-orange-500 w-5 h-5" />
                </div>
                <div>
                  <h4 className="font-semibold text-gray-900 mb-2">Secure Checkout</h4>
                  <p className="text-sm text-gray-600 leading-relaxed">Your payment information is encrypted and secure.</p>
                </div>
              </div>
              <div className="bg-white p-6 rounded-xl shadow-sm border border-gray-100 flex items-start gap-4 hover:shadow-md transition-shadow duration-200">
                <div className="p-2 bg-orange-50 rounded-lg">
                  <ShieldCheck className="text-orange-500 w-5 h-5" />
                </div>
                <div>
                  <h4 className="font-semibold text-gray-900 mb-2">Privacy Protected</h4>
                  <p className="text-sm text-gray-600 leading-relaxed">We respect your privacy and protect your data.</p>
                </div>
              </div>
            </div>
          </div>

          {/* Right side */}
          <div className="w-full lg:w-[30%] mt-10 lg:mt-0 space-y-6">
            <div
              className={`bg-white p-6 shadow rounded-lg ${cartUnknown ? "opacity-50 pointer-events-none" : ""}`}
              aria-busy={cartUnknown}
            >
              <h2 className="font-bold text-lg mb-4">Cart Totals</h2>
              <div className="flex justify-between mb-2">
                <span>Subtotal</span>
                <span>{cartUnknown ? "—" : formatEgp(subtotal)}</span>
              </div>
              <div className="flex justify-between mb-2">
                <span>Shipping</span>
                <span className={subtotal >= FREE_SHIPPING_THRESHOLD_EGP ? "text-green-600 font-medium" : ""}>
                  {cartUnknown
                    ? "—"
                    : subtotal >= FREE_SHIPPING_THRESHOLD_EGP
                      ? "Free shipping"
                      : "Calculated at checkout"}
                </span>
              </div>
              <div className="text-sm text-gray-500 mb-2">
                Shipping to:{" "}
                <span className="font-medium">
                  {(() => {
                    const selectedAddr = addresses.find((a: any) => a.id === selectedAddressId);
                    if (!selectedAddr) return "No address selected";
                    
                    let addressText = `${selectedAddr.city}, ${selectedAddr.country}`;
                    if (selectedAddr.phone) {
                      addressText = `${selectedAddr.phone} - ${addressText}`;
                    }
                    return addressText;
                  })()}
                </span>{" "}
                <button
                  className="text-blue-600 underline ml-2"
                  onClick={() => setShowAddressModal(true)}
                >
                  Add address
                </button>
              </div>
              {storedCouponCode && discountAmount > 0 && (
                <div className="flex justify-between mb-2 text-green-600">
                  <span>Discount ({storedCouponCode})</span>
                  <span>-{formatEgp(discountAmount)}</span>
                </div>
              )}
              <hr className="my-3" />
              <div className="flex justify-between text-lg font-semibold">
                <span>Total</span>
                <span className="text-orange-500">
                  {cartUnknown ? "—" : formatEgp(Math.max(0, subtotal - discountAmount))}
                </span>
              </div>
              <button
                onClick={createPaymentSession}
                disabled={loading || cartUnknown}
                title={
                  cartLoadFailed
                    ? "Your cart could not be loaded"
                    : cartStillLoading
                      ? "Your cart is still loading"
                      : undefined
                }
                className="mt-4 w-full bg-orange-400 hover:bg-orange-500 text-white rounded-full py-3 font-semibold"
              >
                {loading ? (
                  <Loader2 className="animate-spin w-5 h-5 mx-auto" />
                ) : (
                  "Proceed to checkout"
                )}
              </button>
            </div>

            <div className="bg-white p-6 shadow rounded-lg text-sm">
              <h4 className="font-semibold mb-3">Payment methods:</h4>

              <Image
                src="/assets/AddToCart/payment-methods.webp" 
                alt="Payment methods"
                width={320}
                height={40}
                className="object-contain"
              />

              <p className="text-gray-600 mt-3">
                We accept PayPal, Visa, Mastercard, Stripe, and Apple Pay.
              </p>

              <p className="mb-2">
                <strong>Delivery information:</strong> We gladly offer refunds
                if requested within 14 days of purchase.
              </p>
              <p>
                <strong>14 Days Money Back Guarantee:</strong> Your satisfaction
                is guaranteed.
              </p>
            </div>
          </div>
        </div>

        {/* Suggested products */}
        <InterestedInCard category="All" limit={5} />

        {/* Address modal */}
        {showAddressModal && (
          <div className="fixed inset-0 z-[60] bg-black bg-opacity-40 flex items-center justify-center">
            <div className="bg-white w-full max-w-3xl rounded-lg shadow-lg overflow-y-auto max-h-[90vh] p-4 relative">
              <button
                onClick={() => setShowAddressModal(false)}
                className="absolute top-2 right-2 z-10 p-2 rounded-full text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors duration-200"
                title="Close"
              >
                <X className="w-5 h-5" />
              </button>
              <ShippingAddressSection
                selectedAddressId={selectedAddressId}
                onSelectAddress={(id: any) => {
                  setSelectedAddressId(id);
                  setShowAddressModal(false);
                }}
                onAddressDeleted={(id: string) => {
                  // Drop the selection when the address it points at is gone,
                  // instead of failing later with a generic message.
                  setSelectedAddressId((current) => (current === id ? "" : current));
                }}
              />
            </div>
          </div>
        )}
      </div>
      <Footer /> 
    </div>
  );
};

export default CartPage;
