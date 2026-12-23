// One zone, one literal in `packages/utils`.
//
// `date.ts` and `day-window.ts` both spelled "Africa/Cairo" until this cut, so a zone change had
// to touch both or the screens split: a day formatter reading one zone and a business-day window
// reading another disagree for the hours between the two midnights, which is the defect row 418
// fixed inside one module and this pins across two.
import { readFileSync } from "fs";
import { join } from "path";
import { MARKETPLACE_TIME_ZONE } from "../../packages/utils/date";
import { BUSINESS_TIME_ZONE } from "../../packages/utils/day-window";

const read = (file: string) => readFileSync(join(__dirname, "../..", file), "utf8");

it("spells the marketplace zone once, under both names its callers import", () => {
  expect(MARKETPLACE_TIME_ZONE).toBe(BUSINESS_TIME_ZONE);
  // And the formatter module does not carry a second copy: the equality above would still hold if
  // both files spelled the same string, which is the arrangement this cut removes.
  expect(read("packages/utils/date.ts")).not.toContain("Africa/Cairo");
});
