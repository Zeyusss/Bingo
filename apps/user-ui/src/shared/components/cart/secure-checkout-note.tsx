"use client";
import { Lock } from "lucide-react";
import { useCardEnabled, useCashEnabled } from "../homepage/cash-flag-context";

// Row 3403: the cart page's "Secure Checkout" card made a claim about card payment that no switch
// could take back. The sentence was hardcoded, so a deployment whose card half is off still told the
// buyer, on the page they read before checkout, that card is processed by Stripe.
//
// Both halves are read from the layout's providers rather than passed in, so this card and the
// payment panel above it answer the same two switches and cannot be told two different deployments
// in one render. A card with no method left to explain is not drawn at all: a "Secure Checkout" box
// over an empty sentence is the same drift in a different shape.
const SecureCheckoutNote = () => {
  const cardEnabled = useCardEnabled();
  const cashEnabled = useCashEnabled();
  const sentences = [
    cardEnabled ? "Card payments are processed by Stripe over an encrypted connection." : null,
    cashEnabled ? "Cash on delivery orders have no payment details to send." : null,
  ].filter((sentence): sentence is string => sentence !== null);
  if (sentences.length === 0) return null;
  return (
    <div className="bg-white p-6 rounded-xl shadow-sm border border-gray-100 flex items-start gap-4 hover:shadow-md transition-shadow duration-200">
      <div className="p-2 bg-orange-50 rounded-lg">
        <Lock className="text-orange-500 w-5 h-5" />
      </div>
      <div>
        <h4 className="font-semibold text-gray-900 mb-2">Secure Checkout</h4>
        <p className="text-sm text-gray-600 leading-relaxed">{sentences.join(" ")}</p>
      </div>
    </div>
  );
};

export default SecureCheckoutNote;
