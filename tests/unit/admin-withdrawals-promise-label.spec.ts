// Row 2039: the admin screen printed the stored value beside "Promised to the seller at approval",
// so a row carrying a token put `working_days` where a sentence belongs - on the screen an admin
// reads before paying a seller.
import { settlementExpectationLabel } from "@packages/utils/seller-withdrawal";

describe("the promise an admin reads beside a withdrawal", () => {
  it("prints a stored label, because the approve path only stores labels", () => {
    expect(settlementExpectationLabel("Arrives within 3 working days.")).toBe(
      "Arrives within 3 working days.",
    );
  });

  it("refuses a token, and says it could not read the promise rather than showing it", () => {
    const label = settlementExpectationLabel("working_days");
    expect(label).not.toContain("working_days");
    expect(label).toBe("the promise on this row was recorded in a form this screen cannot read");
  });

  it("reads nothing as nothing, so the line does not render at all", () => {
    expect(settlementExpectationLabel(null)).toBeNull();
    expect(settlementExpectationLabel(undefined)).toBeNull();
    expect(settlementExpectationLabel("   ")).toBeNull();
  });

  it("treats a single word as a token, because no label in the list is one word", () => {
    expect(settlementExpectationLabel("immediately")).toBe(
      "the promise on this row was recorded in a form this screen cannot read",
    );
  });
});
