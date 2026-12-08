// The fee repair's refusal.
//
// The repair writes the platform's fee onto card orders whose fee never landed. The seller's
// earning for those orders is written by the ledger, and the ledger's card arm only reaches
// deliveries inside CARD_EARNING_WINDOW_DAYS. On a card order delivered before that window the
// fee write is the last thing that can ever happen to the order: it leaves feeUnknownForShop -
// the one report that names the missing money - and no earning follows. So the repair must
// decline those rows rather than record their fee, and this is the test that says so.
import { feeRepairRefusal, splitFeeRepairWrites } from "../../apps/order-service/src/utils/platform-fee-repair-filters";
import { CARD_EARNING_WINDOW_DAYS } from "../../apps/order-service/src/utils/seller-ledger-repair-filters";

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

it("declines a card order delivered outside the sweep's window and names the window", () => {
  const reason = feeRepairRefusal(row("a", 40), "platform", now);
  expect(reason).not.toBeNull();
  expect(reason).toContain(`${CARD_EARNING_WINDOW_DAYS}-day card window`);
  expect(reason).toContain(daysAgo(40).toISOString());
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

it("splits one intent's shares: the stranded row is declined and not written", () => {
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
  expect(writes.map((share) => share.id)).toEqual(["fresh"]);
  expect(declined.map((entry) => entry.id)).toEqual(["old"]);
  expect(declined[0].reason).toContain("before the");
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
