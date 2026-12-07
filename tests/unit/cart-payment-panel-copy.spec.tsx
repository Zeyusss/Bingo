/**
 * @jest-environment jsdom
 */
// Row 526: the cart's payment panel promised a "14 Days Money Back Guarantee
// (card payments)" counted from the purchase. That is not the platform's rule -
// a return window belongs to the item and is counted from delivery - and it is
// nothing this screen can see. The panel now says only that refunds go through
// the case system, with no window and no guarantee.
//
// A buyer reads this panel on the cart page; this renders the panel itself,
// because that is the whole surface the claim lived on.
import React from "react";
import { render, screen, cleanup } from "@testing-library/react";
import PaymentMethodsPanel from "../../apps/user-ui/src/shared/components/cart/PaymentMethodsPanel";

afterEach(cleanup);

it("promises no refund window", () => {
  render(<PaymentMethodsPanel />);
  const text = document.body.textContent || "";
  expect(text).not.toMatch(/14\s*Days/i);
  expect(text).not.toMatch(/money back guarantee/i);
  expect(text).not.toMatch(/within 14 days/i);
  expect(text).toMatch(/case by case through the case system/i);
});
