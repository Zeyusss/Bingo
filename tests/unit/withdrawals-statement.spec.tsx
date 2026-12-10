import { SELLER_ENTRY } from "../../packages/utils/seller-ledger";
import {
  pageDayOf,
  statementAmountOf,
  statementLabelOf,
  statementNoteOf,
  statementToneOf,
} from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";
import { STATEMENT_DIRECTIONS } from "../../packages/utils/withdrawal-direction";

// The list under the figures is only honest if every movement the ledger can write has a
// readable name here. The app cannot import SELLER_ENTRY (that file reaches Prisma), so the
// map is a copy - and this is the test that keeps the copy from drifting.
describe("statementLabelOf", () => {
  it("names every entry type the ledger writes", () => {
    for (const value of Object.values(SELLER_ENTRY)) {
      const label = statementLabelOf(value);
      expect(label).not.toBe(value);
      expect(label).not.toContain("_");
      expect(label.length).toBeGreaterThan(3);
    }
  });

  it("names each known type the way a seller would say it", () => {
    expect(statementLabelOf("sale_earning")).toBe("Order earned");
    expect(statementLabelOf("sale_reversal")).toBe("Refund taken back");
    expect(statementLabelOf("chargeback_loss")).toBe("Chargeback");
    expect(statementLabelOf("chargeback_won")).toBe("Chargeback won");
    expect(statementLabelOf("withdrawal_paid")).toBe("Paid out to you");
  });

  it("falls back to readable words for a type it has never seen", () => {
    expect(statementLabelOf("reserve_release")).toBe("reserve release");
    expect(statementLabelOf(null)).toBe("Movement");
    expect(statementLabelOf("")).toBe("Movement");
  });
});

describe("pageDayOf", () => {

  it("reads the shop's day, not the reader's", () => {
    // The unit suite starts in UTC, so a formatter that followed the reader would answer
    // 15 Dec. The shop is Cairo, where the stamp is the day after the UTC one.
    expect(pageDayOf("2026-12-15T22:30:00.000Z")).toBe("16 Dec 2026");
    expect(pageDayOf("2026-01-01T00:00:00.000Z")).toBe("1 Jan 2026");
  });

  it("says nothing rather than a wrong day", () => {
    expect(pageDayOf("not a date")).toBe("");
    expect(pageDayOf(null)).toBe("");
    expect(pageDayOf("2026-13-40T00:00:00.000Z")).toBe("");
  });
});

describe("statementAmountOf", () => {
  it("signs a credit and a debit the way the balance moved", () => {
    expect(statementAmountOf({ direction: "credit", amountMinor: 45000 }, "EGP")).toBe(
      "+450.00 EGP",
    );
    expect(statementAmountOf({ direction: "debit", amountMinor: 18000 }, "EGP")).toBe(
      "-180.00 EGP",
    );
  });

  // The row that matters: a direction the set does not contain. A third word must not be
  // signed as a credit - the seller reads the sign as "money came in" - and it must not wear
  // a credit's ink either, which is the same claim in a second channel.
  it("prints no sign and wears neutral ink for a direction the set does not contain", () => {
    for (const direction of ["transfer", "", "DEBIT", "Credit", undefined]) {
      expect(statementAmountOf({ direction, amountMinor: 18000 }, "EGP")).toBe("180.00 EGP");
      expect(statementToneOf({ direction })).toBe("text-gray-500");
    }
  });

  it("keeps the set closed to the two words the ledger writes", () => {
    expect([...STATEMENT_DIRECTIONS]).toEqual(["credit", "debit"]);
  });

  it("never prints a minus twice when the stored amount is negative", () => {
    expect(statementAmountOf({ direction: "debit", amountMinor: -18000 }, "EGP")).toBe(
      "-180.00 EGP",
    );
    expect(statementAmountOf({ direction: "credit", amountMinor: -18000 }, "EGP")).toBe(
      "+180.00 EGP",
    );
  });
});

describe("statementNoteOf", () => {
  const now = Date.parse("2026-12-10T12:00:00.000Z");

  it("shows the memo when the ledger wrote one", () => {
    expect(statementNoteOf({ memo: "Vodafone Cash 0106", availableAt: "2026-12-20" }, now)).toBe(
      "Vodafone Cash 0106",
    );
  });

  it("says when money that has not landed yet will land", () => {
    expect(statementNoteOf({ availableAt: "2026-12-20T00:00:00.000Z" }, now)).toBe(
      "Available from 20 Dec 2026",
    );
  });

  it("says nothing once the release date has passed", () => {
    expect(statementNoteOf({ availableAt: "2026-12-01T00:00:00.000Z" }, now)).toBeNull();
    expect(statementNoteOf({}, now)).toBeNull();
  });
});
