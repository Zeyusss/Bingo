'use client'
import React from 'react'
import { formatEgp } from "@packages/utils/currency";
import { cartUnitPrice } from "apps/user-ui/src/utils/cart-price";

// What the buyer is paying for. It sits on the page, not inside the card form:
// when card payment cannot be offered, the summary and the total are still the
// two things a buyer needs to decide how to pay.
const OrderSummary = ({
  cartItems,
  coupon,
  totalAmount,
  shippingMinor,
}: {
  cartItems: any[];
  coupon: any;
  totalAmount: number | null;
  /**
   * Delivery, in piasters, as the session recorded it - the figure the charge includes.
   *
   * It is printed as its own line rather than left inside the total because a buyer authorises one
   * number: a total that is larger than the cart with no line explaining the difference is a charge
   * the buyer never saw, and it is the kind of dispute where the screenshot is simply right. The
   * server charges `totalAmount`, which already includes this; this line is what makes the two the
   * same number rather than two numbers that happen to agree.
   */
  shippingMinor?: number | null;
}) => {
  const discount = typeof coupon?.discountAmount === 'number' ? coupon.discountAmount : 0;
  // The same unit price the cart page showed, from the same helper.
  const linePrice = (item: any) => cartUnitPrice(item);
  const subtotal = cartItems.reduce((sum, item) => sum + linePrice(item) * (item.quantity || 1), 0);
  // What the server will charge, in EGP, instead of a sum worked out here,
  // which can differ (coupon rounding, a price change since the cart).
  const total = typeof totalAmount === 'number' ? totalAmount : subtotal - discount;
  // The server caps a coupon at the cart total (resolve-coupon.ts: Math.min of
  // the discount and the line total), so the page clamps too rather than
  // printing a negative total when a stale coupon arrives with the session.
  const payable = Math.max(0, total);

  return (
    <div className='bg-gray-100 p-4 rounded-md text-sm text-gray-700 space-y-2'>
      {cartItems.map((item, idx) => (
        <div key={idx} className='flex justify-between text-sm pb-1'>
          <span>
            {item.quantity} * {item.title}
          </span>
          <span>{formatEgp(linePrice(item) * item.quantity)}</span>
        </div>
      ))}
      {discount > 0 && (
        <div className='flex justify-between font-semibold pt-2 border-t border-t-gray-300'>
          <span>Discount</span>
          <span className='text-green-600'>-{formatEgp(discount)}</span>
        </div>
      )}
      {typeof shippingMinor === 'number' && shippingMinor > 0 && (
        <div className='flex justify-between font-semibold'>
          <span>Delivery</span>
          <span>{formatEgp(shippingMinor / 100)}</span>
        </div>
      )}
      <div className='flex justify-between font-semibold mt-2'>
        <span>Total</span>
        <span>{formatEgp(payable)}</span>
      </div>
    </div>
  );
};

export default OrderSummary;
