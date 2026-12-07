import React from "react";
import { CHECKOUT_PAYMENT_METHODS } from "@packages/utils/payment-method";

// The cart's payment panel. It used to show a "payment methods" image with
// PayPal, Apple Pay and Google Pay on it and the line "We accept PayPal, Visa,
// Mastercard, Stripe, and Apple Pay" beside the button that starts a checkout
// which takes a Stripe card or cash on delivery, and nothing else. The list now
// comes from the same place the cash test lives, so the panel cannot advertise a
// method checkout does not offer.
const PaymentMethodsPanel: React.FC = () => (
  <div className="bg-white p-6 shadow rounded-lg text-sm">
    <h4 className="font-semibold mb-3">Payment methods</h4>
    <ul className="space-y-1">
      {CHECKOUT_PAYMENT_METHODS.map((method) => (
        <li key={method.id} className="text-gray-700">
          {method.label}
        </li>
      ))}
    </ul>

    <p className="text-gray-600 mt-3">
      Card payments are processed by Stripe. Cash on delivery orders have no
      card details to protect.
    </p>

    {/* No window and no guarantee. This panel used to promise a "14 Days Money
        Back Guarantee" counted from the purchase, which is neither the platform's
        rule - a return window belongs to the item and is counted from delivery -
        nor anything this screen can see. Refunds go through the case system, so
        the sentence says that and stops. */}
    <p className="text-gray-600">
      Refunds are handled case by case through the case system: open a case from
      the order and our team picks it up there.
    </p>
  </div>
);

export default PaymentMethodsPanel;
