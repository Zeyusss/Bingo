// The holiday table the withdrawal promise counts, and the window it exists to fix.
import {
  EGYPT_BANK_HOLIDAYS,
  egyptBankHolidaysCoverThrough,
  isEgyptBankHoliday,
} from "../../packages/utils/egypt-bank-holidays";
import { businessDaysAfter } from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const addMonths = (iso: string, months: number): string => {
  const [y, m, d] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  date.setUTCMonth(date.getUTCMonth() + months);
  return date.toISOString().slice(0, 10);
};

const today = (): string => new Date().toISOString().slice(0, 10);

describe("the Egyptian bank holiday table", () => {
  it("covers at least six months past today, so a stale table reds instead of promising a past date", () => {
    const horizon = addMonths(today(), 6);
    expect(egyptBankHolidaysCoverThrough() >= horizon).toBe(true);
  });

  it("carries a source and the day it was taken on every entry", () => {
    const bare = EGYPT_BANK_HOLIDAYS.filter(
      (holiday) => !holiday.source?.startsWith("http") || !/^\d{4}-\d{2}-\d{2}$/.test(holiday.takenAt),
    );
    expect(bare).toEqual([]);
  });

  it("says which entries are a prediction and which are a decree", () => {
    const unknown = EGYPT_BANK_HOLIDAYS.filter(
      (holiday) => !["official", "announced", "tentative"].includes(holiday.certainty),
    );
    expect(unknown).toEqual([]);
    const tentative = EGYPT_BANK_HOLIDAYS.filter((holiday) => holiday.certainty === "tentative");
    expect(tentative.length).toBeGreaterThan(0);
  });

  it("knows a day it lists, and does not invent one it does not", () => {
    expect(isEgyptBankHoliday("2026-03-19")).toBe(true);
    expect(isEgyptBankHoliday("2026-03-18")).toBe(false);
  });
});

describe("a withdrawal promise whose working days span Eid", () => {
  it("lands after the holiday, not before it", () => {
    // 2027's Eid al-Fitr is 10-12 March (the calendar's prediction). A promise given on Monday the
    // 8th counts Tuesday the 9th as its first working day; without the table the three days are the
    // 9th, 10th and 11th and the seller is told the money arrives on the second day of Eid.
    expect(businessDaysAfter("2027-03-08", 3)).toBe("2027-03-15");
  });

  it("still counts a plain week the way it always did", () => {
    expect(businessDaysAfter("2027-02-01", 3)).toBe("2027-02-04");
  });
});
