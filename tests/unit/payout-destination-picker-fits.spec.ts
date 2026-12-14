// The picker gets the whole card until there is room for two fields.
//
// At 768 the content column is 488 and the withdrawals card is about 440. "Where to send it" and
// "Account name" shared a two-column grid from `sm` up, so the select got half of that card and a
// destination read "Vodafone Cash · 56" with the last two digits gone - the picker is the field
// that has to fit a name and a mask, and it was the one being cut. At 1280 the same select is 426
// wide and reads in full, so the two-column pair is right from `lg` and wrong below it.
//
// A rendered measurement is the UI reviewer's; this pins the class, because the class is the thing
// that would be lost silently - the reviewer raised the breakpoint once already and the truncation
// survived it, since the breakpoint was never the cause.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PAGE = join(
  process.cwd(),
  "apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page.tsx",
);

describe("the destination picker's row", () => {
  const source = readFileSync(PAGE, "utf8");

  it("holds the picker and the account name in one column until lg", () => {
    expect(source).toContain('className="mt-5 grid gap-4 lg:grid-cols-2"');
    // The exact class that halved the picker at 440. Named rather than implied, so putting it
    // back is a deliberate act with this case to answer to.
    expect(source).not.toContain("gap-4 sm:grid-cols-2");
  });

  it("still pairs them from lg, where the card fits both", () => {
    const at = source.indexOf('className="mt-5 grid gap-4 lg:grid-cols-2"');
    expect(at).toBeGreaterThan(-1);
    // Both fields are inside that one grid, the picker first. The distance is asserted as a bound
    // rather than as a fixed window: a window is a character count that the next legitimate edit
    // to the picker's own copy breaks, and this case is about the two fields sharing a grid, not
    // about how much prose sits between them. #1747's label added 2290-char territory - the label
    // line above the control and the comment explaining it - which the old 2200 window cut in half.
    const block = source.slice(at, at + 3200);
    expect(block).toContain("Where to send it");
    expect(block).toContain("Account name");
    expect(block.indexOf("Where to send it")).toBeLessThan(block.indexOf("Account name"));
    // A second grid between the two fields is what this bound is for: it would put the account
    // name outside the block the picker's own grid opens.
    expect(block.indexOf("Account name") - block.indexOf("Where to send it")).toBeLessThan(2600);
  });
});
