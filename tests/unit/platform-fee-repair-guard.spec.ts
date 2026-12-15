// The fee repair's refusal.
//
// The repair writes the platform's fee onto card orders whose fee never landed, and calls the
// ledger for each row it writes, so the seller's earning lands in the same pass. What it still
// declines is what the ledger cannot earn: a delivered row with no delivery date, whose release
// cannot be dated, and a share whose row the caller could not read at all.
//
// The window this file used to defend - a card order delivered before
// CARD_EARNING_WINDOW_DAYS was declined, because the fee would strand the row - is the sweep's
// candidate query, not a limit on what the ledger can earn, so the repair finishes those rows
// now (row 1073).
import { feeRepairRefusal, splitFeeRepairWrites } from "../../apps/order-service/src/utils/platform-fee-repair-filters";

const DAY_MS = 24 * 60 * 60 * 1000;
const now = new Date("2026-12-08T12:00:00.000Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * DAY_MS);

const row = (
  id: string,
  days: number | null,
  overrides: Record<string, any> = {},
) => ({
  id,
  status: "Paid",
  deliveryStatus: "Delivered",
  deliveredAt: days === null ? null : daysAgo(days),
  ...overrides,
});

it("allows a card order delivered outside the sweep's window, because the repair earns it", () => {
  // This used to be a decline, and the reason named the window. The repair now calls the
  // ledger for the row it repairs, and the window is the sweep's own candidate query rather
  // than a limit on what the ledger can earn - so the row this refusal protected is the row
  // the repair finishes (row 1073).
  expect(feeRepairRefusal(row("a", 40), "platform", now)).toBeNull();
});

it("allows a delivery inside the window, where the sweep still writes the earning", () => {
  expect(feeRepairRefusal(row("a", 5), "platform", now)).toBeNull();
});

it("allows a destination charge of any age, which never had an earning to write", () => {
  expect(feeRepairRefusal(row("a", 400), "seller", now)).toBeNull();
});

it("allows an order that is not delivered yet, which earns at its delivery", () => {
  expect(feeRepairRefusal(row("a", 400, { deliveryStatus: "Shipped" }), "platform", now)).toBeNull();
  expect(feeRepairRefusal(row("a", 400, { status: "pending_payment" }), "platform", now)).toBeNull();
});

it("declines a delivered row with no delivery date, which the sweep cannot date", () => {
  const reason = feeRepairRefusal(row("a", null), "platform", now);
  expect(reason).toContain("no delivery date");
});

it("splits one intent's shares: both rows are written, whatever their delivery age", () => {
  const shares = [
    { id: "old", feeMinor: 5000 },
    { id: "fresh", feeMinor: 5000 },
  ];
  const { writes, declined } = splitFeeRepairWrites({
    shares,
    fundsHeldBy: "platform",
    rows: [row("old", 45), row("fresh", 2)],
    now,
  });
  // The 45-day-old row used to be the stranded one; it is repairable now that the repair
  // writes its earning in the same pass.
  expect(writes.map((share) => share.id)).toEqual(["old", "fresh"]);
  expect(declined).toEqual([]);
});

it("declines a share whose row was not in the candidate read rather than assuming it is safe", () => {
  const { writes, declined } = splitFeeRepairWrites({
    shares: [{ id: "missing", feeMinor: 1000 }],
    fundsHeldBy: "platform",
    rows: [],
    now,
  });
  expect(writes).toEqual([]);
  expect(declined[0].reason).toContain("cannot be dated");
});
