'use client'
import React from 'react'

// What the buyer is paying for. It sits on the page, not inside the card form:
// when card payment cannot be offered, the summary and the total are still the
// two things a buyer needs to decide how to pay.
const OrderSummary = ({
  cartItems,
  coupon,
  totalAmount,
}: {
  cartItems: any[];
  coupon: any;
  totalAmount: number | null;
}) => {
  const discount = typeof coupon?.discountAmount === 'number' ? coupon.discountAmount : 0;
  const linePrice = (item: any) => item?.sale_price ?? item?.price ?? 0;
  const subtotal = cartItems.reduce((sum, item) => sum + linePrice(item) * item.quantity, 0);
  // What the server will charge, in EGP, instead of a sum worked out here,
  // which can differ (coupon rounding, a price change since the cart).
  const total = typeof totalAmount === 'number' ? totalAmount : subtotal - discount;

  return (
    <div className='bg-gray-100 p-4 rounded-md text-sm text-gray-700 space-y-2'>
      {cartItems.map((item, idx) => (
        <div key={idx} className='flex justify-between text-sm pb-1'>
          <span>
            {item.quantity} * {item.title}
          </span>
          <span>{(linePrice(item) * item.quantity).toFixed(2)} EGP</span>
        </div>
      ))}
      {discount > 0 && (
        <div className='flex justify-between font-semibold pt-2 border-t border-t-gray-300'>
          <span>Discount</span>
          <span className='text-green-600'>-{discount.toFixed(2)} EGP</span>
        </div>
      )}
      <div className='flex justify-between font-semibold mt-2'>
        <span>Total</span>
        <span>{total.toFixed(2)} EGP</span>
      </div>
    </div>
  );
};

export default OrderSummary;
