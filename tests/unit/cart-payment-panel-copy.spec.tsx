/**
 * @jest-environment jsdom
 */
// Row 526: the cart's payment panel promised a "14 Days Money Back Guarantee
// (card payments)" counted from the purchase. That is not the platform's rule -
// a return window belongs to the item and is counted from delivery - and it is
// nothing this screen can see. The panel now says only that refunds are decided
// case by case by the team and that the buyer reports a problem from the order
// page - the delivery report - because the case routes are not reachable from
// the buyer UI yet. No window and no guarantee.
//
// A buyer reads this panel on the cart page; this renders the panel itself,
// because that is the whole surface the claim lived on.
import { render, cleanup } from "@testing-library/react";
import PaymentMethodsPanel from "../../apps/user-ui/src/shared/components/cart/PaymentMethodsPanel";

afterEach(cleanup);

it("promises no refund window", () => {
  // The panel still takes `cashEnabled` as a prop and reads it directly - the hook refactor
  // reached the footer and has not reached this panel, so wrapping it in the provider would
  // change nothing it reads. Passed the way `cart-payment-methods.spec.tsx` passes it, and passed
  // TRUE: the assertions here are negative, and the cash sentence only renders when the flag is
  // on, so a false render would test a shorter screen than the one a cash buyer sees.
  render(<PaymentMethodsPanel cashEnabled />);
  const text = document.body.textContent || "";
  expect(text).not.toMatch(/14\s*Days/i);
  expect(text).not.toMatch(/money back guarantee/i);
  expect(text).not.toMatch(/within 14 days/i);
  expect(text).toMatch(/report the problem from the order page/i);
  expect(text).not.toMatch(/open a case/i);
});
