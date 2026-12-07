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
        nor anything this screen can see. Refunds are decided case by case by our
        team, and the buyer's way in is the order page's problem report: the case
        routes are not reachable from the buyer UI yet, so this sentence must not
        send them to a control that does not exist. */}
    <p className="text-gray-600">
      Refunds are decided case by case by our team. If something is wrong with an
      order, report the problem from the order page and we will pick it up there.
    </p>
  </div>
);

export default PaymentMethodsPanel;
