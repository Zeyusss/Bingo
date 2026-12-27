/** @jest-environment jsdom */
// Row 1443. The stepper's pending label is one class for two audiences, and the
// two surfaces it lands on are not the same colour. The seller reads it on a
// white card, where gray-500 is 4.83:1. The admin reads it on a gray-800 card,
// where the same gray-500 is 3.27:1 and below AA for 12px text, so the admin
// takes gray-400 at 6.23:1 and the seller keeps gray-500.
//
// That guard is one line in a ternary chain, which is the shape a tidy-up
// deletes without noticing: the labels still render, the tests that read words
// still pass, and only a screenshot would show it. The class is pinned here so
// the guard has something in the repo besides an image.
import { render, screen, cleanup } from "@testing-library/react";
import DeliveryProgress from "../../packages/ui/components/delivery-progress";
import { deliveryProgressOf } from "../../packages/utils/delivery-status";

// The label is the span under a circle, and the circle itself carries a
// gray-500 for the same pending step, so the search is by the step's word
// rather than by colour.
const labelOf = (word: string): HTMLElement => {
  const stepper = screen.getByTestId("delivery-stepper");
  const found = Array.from(stepper.querySelectorAll("span")).find(
    (el) => el.textContent === word,
  );
  if (!found) throw new Error(`no label reading "${word}"`);
  return found as HTMLElement;
};

afterEach(cleanup);

describe("the pending label, per audience", () => {
  it("is gray-400 for the admin, and not gray-500", () => {
    render(<DeliveryProgress progress={deliveryProgressOf("Shipped")} audience="admin" />);
    for (const step of ["Out for Delivery", "Delivered"]) {
      expect(String(labelOf(step).className).split(/\s+/)).toContain("text-gray-400");
      expect(labelOf(step).className).not.toContain("text-gray-500");
    }
  });

  it("stays gray-500 for the seller, and never gray-400", () => {
    render(<DeliveryProgress progress={deliveryProgressOf("Shipped")} audience="seller" />);
    for (const step of ["Out for Delivery", "Delivered"]) {
      expect(String(labelOf(step).className).split(/\s+/)).toContain("text-gray-500");
      expect(labelOf(step).className).not.toContain("text-gray-400");
    }
  });

  // This pins the default, not a live call site: both pages now name their
  // audience (row 1438), so a default that drifted would be invisible today.
  // It is kept because the default is real and it is the safe answer, and a
  // future caller who omits the prop should get the seller's colour.
  it("is gray-500 when no audience is named at all", () => {
    render(<DeliveryProgress progress={deliveryProgressOf("Shipped")} />);
    for (const step of ["Out for Delivery", "Delivered"]) {
      expect(String(labelOf(step).className).split(/\s+/)).toContain("text-gray-500");
      expect(labelOf(step).className).not.toContain("text-gray-400");
    }
  });

  // The new branch sits between the active arm and the default, so the steps an
  // operator is about to move into must still read orange and the ones behind
  // them green, for both audiences.
  it("leaves the active and completed labels alone for both audiences", () => {
    for (const audience of ["admin", "seller"] as const) {
      render(<DeliveryProgress progress={deliveryProgressOf("Shipped")} audience={audience} />);
      expect(String(labelOf("Shipped").className).split(/\s+/)).toContain("text-orange-600");
      expect(String(labelOf("Ordered").className).split(/\s+/)).toContain("text-green-600");
      expect(String(labelOf("Packed").className).split(/\s+/)).toContain("text-green-600");
      cleanup();
    }
  });
});
