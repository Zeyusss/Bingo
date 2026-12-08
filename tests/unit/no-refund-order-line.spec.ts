// What a refusal leaves the buyer with, and the way out of it.
//
// A no_refund decision is the only thing a buyer reads in this product that leaves
// them with nothing to do about it, so both screens that print it offer the same
// way to follow it up - and the line under it may not contradict the reason printed
// directly above it.
import fs from "node:fs";
import path from "node:path";
import {
  NO_REFUND_REASONS,
  REFUSAL_FOLLOW_UP_HREF,
  REFUSAL_FOLLOW_UP_LEAD,
  REFUSAL_FOLLOW_UP_LINK,
  noRefundOrderLine,
} from "@packages/utils/refund-copy";

const ORDER_PAGE = "../../apps/user-ui/src/app/(routes)/order/[orderId]/page.tsx";
const CASE_PAGE = "../../apps/user-ui/src/app/(routes)/order/[orderId]/case/page.tsx";

const read = (relative: string) => fs.readFileSync(path.resolve(__dirname, relative), "utf8");

describe("the line under a no-refund decision", () => {
  it("says the order is unchanged when nothing happened to it", () => {
    expect(noRefundOrderLine(null)).toBe("The order stands as it was.");
    expect(noRefundOrderLine(undefined)).toBe("The order stands as it was.");
    expect(noRefundOrderLine("")).toBe("The order stands as it was.");
    expect(noRefundOrderLine("outside_policy")).toBe("The order stands as it was.");
    expect(noRefundOrderLine("claim_not_supported")).toBe("The order stands as it was.");
  });

  it("says nothing when the reason says the order was already put right", () => {
    // "this order has already been put right" and "The order stands as it was" in
    // two consecutive lines is the buyer reading both that something was done and
    // that nothing changed.
    expect(noRefundOrderLine("already_made_whole")).toBeNull();
    // A reason written by a later build is not this one, so it keeps the line.
    expect(noRefundOrderLine("seller_answered")).toBe("The order stands as it was.");
  });

  it("is read from the shared module by the case page, not written again there", () => {
    const page = read(CASE_PAGE);
    expect(page).toContain("noRefundOrderLine(orderCase.reasonCode)");
    expect(page).not.toContain("The order stands as it was.");
  });

  it("is offered to the buyer in the same words, to the same page, on both screens", () => {
    // The order page's refusal line and the case page's are one offer, so neither
    // writes the words or the destination itself.
    for (const relative of [ORDER_PAGE, CASE_PAGE]) {
      const page = read(relative);
      expect(page).toContain("REFUSAL_FOLLOW_UP_LEAD");
      expect(page).toContain("REFUSAL_FOLLOW_UP_LINK");
      expect(page).toContain("REFUSAL_FOLLOW_UP_HREF");
      expect(page).not.toContain("If you have another problem with this order,");
    }
    // The order page keeps its other contact link - the manual refund's "if you have
    // questions" - which is a different sentence and stays as it was.
    expect(read(ORDER_PAGE)).toContain('href="/contact"');
  });

  it("names the route that exists", () => {
    expect(REFUSAL_FOLLOW_UP_HREF).toBe("/contact");
    expect(REFUSAL_FOLLOW_UP_LEAD).toBe("If you have another problem with this order,");
    expect(REFUSAL_FOLLOW_UP_LINK).toBe("contact us");
    expect(fs.existsSync(path.resolve(__dirname, "../../apps/user-ui/src/app/(routes)/contact/page.tsx"))).toBe(
      true
    );
  });

  it("keeps a line for every reason it does not suppress", () => {
    // A new reason added to the set must be a deliberate decision here, not a silent
    // inheritance of the unchanged line.
    const silent = NO_REFUND_REASONS.filter((reason) => noRefundOrderLine(reason) === null);
    expect(silent).toEqual(["already_made_whole"]);
  });
});
