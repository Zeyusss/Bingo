// A money day printed in UTC is the previous day for anything recorded after local midnight.
//
// The ledger memo names the day a seller's earning became available, and that day is what the
// seller reconciles against: 00:30 in Cairo on 10 December is 22:30 UTC on 9 December, so
// `availableAt.toISOString().slice(0, 10)` printed 2026-12-09 on a row the seller saw on the 10th.
// `formatDay` formats in MARKETPLACE_TIME_ZONE, the clock every other day on Bingo is read in, and
// this case is the timestamp that tells the two apart.
import { earningEntryFor, type OrderForLedger } from "@packages/utils/seller-ledger";
import { formatDay, MARKETPLACE_TIME_ZONE } from "@packages/utils/date";

// 00:30 on 10 December in Cairo (UTC+2), which is 22:30 on 9 December in UTC.
const JUST_AFTER_LOCAL_MIDNIGHT = new Date("2026-12-09T22:30:00.000Z");

const order = (overrides: Partial<OrderForLedger> = {}): OrderForLedger => ({
  id: "ORD-1044",
  shopId: "shop-1",
  status: "Paid",
  isDeleted: false,
  paymentMethod: "Card",
  total: 500,
  platformFeeMinor: 5000,
  refundedMinor: null,
  refundStatus: null,
  refundUnattributedAt: null,
  refundSettledMinor: null,
  fundsHeldBy: "platform",
  deliveryStatus: "Delivered",
  createdAt: new Date("2026-11-20T10:00:00Z"),
  deliveredAt: new Date("2026-12-01T10:00:00Z"),
  deliveryConfirmedAt: null,
  cashRemittedAt: null,
  ...overrides,
});

it("formats that timestamp as the day it was recorded locally, not the UTC day", () => {
  expect(MARKETPLACE_TIME_ZONE).toBe("Africa/Cairo");
  expect(formatDay(JUST_AFTER_LOCAL_MIDNIGHT)).toBe("10 Dec 2026");
  // The two answers the code had to choose between, side by side.
  expect(JUST_AFTER_LOCAL_MIDNIGHT.toISOString().slice(0, 10)).toBe("2026-12-09");
});

it("names the local day in the ledger memo, so the seller reconciles against the day they saw", () => {
  const entry = earningEntryFor(
    order({ deliveryConfirmedAt: JUST_AFTER_LOCAL_MIDNIGHT }),
    // No wait and no buffer, so the confirmation is the date the memo names - which is the point of
    // this case: the local day of the timestamp, not the UTC day.
    { waitDays: 0, bufferDays: 0 },
  );
  expect(entry).not.toBeNull();
  expect(String(entry!.memo)).toContain("released 10 Dec 2026");
  expect(String(entry!.memo)).not.toContain("2026-12-09");
});
