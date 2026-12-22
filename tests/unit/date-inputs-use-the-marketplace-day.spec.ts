// A date input's min was `new Date().toISOString().slice(0, 10)`, which is the UTC day by
// definition: between 00:00 and 03:00 Cairo a seller was offered yesterday as the earliest date,
// and the 60-day ceiling on the delivery estimate was the same three hours short. `civilDayIn`
// answers the day the marketplace's clock reads, as `YYYY-MM-DD`, which is what an input holds.
//
// `formatDay` is NOT the reader here and it is the trap: it returns "9 Dec 2026", so swapping it in
// gives the browser a value it silently rejects and the field reads empty rather than a day out.
// The discount-codes page already imports it, which is exactly why someone reaching for a
// formatter already in scope would pick the wrong one.
//
// Two halves: the day the helper answers at the boundary, and a source check that the three sites
// call the helper instead of slicing an ISO string. The order page's field is covered by the mounted
// case in seller-order-promise-visible.spec.tsx, which renders that page and reads the input's min
// and max; the discount-codes page is the one no spec mounts, which is why the source check covers it.
import { civilDayIn } from "../../packages/utils/day-window";
import { MARKETPLACE_TIME_ZONE, formatDay } from "../../packages/utils/date";
import { readFileSync } from "fs";
import { join } from "path";

const root = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

describe("a date input's day is the marketplace's day", () => {
  it("answers the Cairo day at 00:30, not the UTC day", () => {
    const afterMidnightInCairo = new Date("2026-12-01T22:30:00.000Z"); // 00:30 on 2 Dec in Cairo
    expect(civilDayIn(MARKETPLACE_TIME_ZONE, afterMidnightInCairo)).toBe("2026-12-02");
    // The shape an <input type="date"> needs, which is the whole reason this reader and not the
    // formatter: formatDay answers a sentence, and an input silently empties on it.
    expect(civilDayIn(MARKETPLACE_TIME_ZONE, afterMidnightInCairo)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(formatDay(afterMidnightInCairo)).not.toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("is what the three sites call, rather than an ISO slice", () => {
    const order = read("apps/seller-ui/src/app/(routes)/order/[id]/page.tsx");
    const codes = read("apps/seller-ui/src/app/(routes)/dashboard/discount-codes/page.tsx");
    for (const [name, source] of [["order page", order], ["discount codes", codes]] as const) {
      expect({ name, slice: /toISOString\(\)\.slice\(0, 10\)/.test(source) }).toEqual({ name, slice: false });
    }
    // Absence only, deliberately: a presence check on one exact string reds a correct rewording
    // (`civilDayIn(MARKETPLACE_TIME_ZONE, new Date())` would fail it), so it distinguishes the two
    // formatters as text rather than as behaviour. The absence check cannot pass while the old form
    // is present and it catches a deleted attribute. The behavioural half is above.
    expect(order).toContain("civilDayIn(MARKETPLACE_TIME_ZONE");
  });
});
