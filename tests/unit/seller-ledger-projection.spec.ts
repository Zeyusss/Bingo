// A projection is a filter, not a hint: a column a `select` leaves out is not on
// the row at all, and the wallet's rules cannot tell "absent" from "zero". These
// cases run the rules through the projection the ledger actually queries with,
// because passing on a full document says nothing about the row the planner gets.
//
// The pair that matters is a waived commission. The fee column is non-nullable
// and defaults to 0, so a zero is a recorded zero only when the marker column
// says it was written; without the marker in the select the same order reads as
// one whose fee is unknown, and `sellerEarningMinorOf` answers null, which is no
// earning row and nothing in the seller's wallet. That is the failure the second
// case below pins: it is the state of this file before the marker was added to
// ORDER_LEDGER_SELECT, kept as a control so dropping the column again fails here.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { orders: { findMany: jest.fn(), updateMany: jest.fn(), findFirst: jest.fn() } },
}));

import { ORDER_LEDGER_SELECT } from "../../apps/order-service/src/utils/seller-ledger-write";
import {
  earningEntryFor,
  sellerEarningMinorOf,
  type OrderForLedger,
} from "../../packages/utils/seller-ledger";
import { NET_MONEY_SELECT } from "../../packages/utils/order-status";

/** What Prisma hands back for a `select`: the selected keys, and nothing else. */
const project = (
  document: Record<string, unknown>,
  select: Record<string, unknown>,
): OrderForLedger =>
  Object.fromEntries(Object.keys(select).map((key) => [key, document[key]])) as OrderForLedger;

const waivedOrder = (): Record<string, unknown> => ({
  id: "0123456789abcdef01234567",
  shopId: "0123456789abcdef01234568",
  status: "Paid",
  isDeleted: false,
  paymentMethod: "Card",
  total: 500,
  // A waived commission: the rate was set to 0 and this fee was written, so the
  // zero is the platform's own answer rather than a column nobody touched.
  platformFeeMinor: 0,
  platformFeeRecordedAt: new Date("2026-12-08T00:00:00Z"),
  refundedMinor: null,
  refundStatus: null,
  refundUnattributedAt: null,
  fundsHeldBy: "platform",
  deliveryStatus: "Delivered",
  deliveredAt: new Date("2026-12-01T10:00:00Z"),
  deliveryConfirmedAt: null,
  cashRemittedAt: null,
});

describe("the projection the ledger queries with", () => {
  it("selects the fee marker, so a waived commission still earns through it", () => {
    expect(ORDER_LEDGER_SELECT.platformFeeRecordedAt).toBe(true);

    const row = project(waivedOrder(), ORDER_LEDGER_SELECT);
    // 500.00 taken with no commission kept: the shop keeps all of it.
    expect(sellerEarningMinorOf(row)).toBe(50000);

    const entry = earningEntryFor(row);
    expect(entry).not.toBeNull();
    expect(entry!.entryType).toBe("sale_earning");
    expect(entry!.amountMinor).toBe(50000);
  });

  it("would read that same order as unknown if the marker were not selected", () => {
    const withoutMarker = Object.fromEntries(
      Object.entries(ORDER_LEDGER_SELECT).filter(([key]) => key !== "platformFeeRecordedAt"),
    );
    const row = project(waivedOrder(), withoutMarker);
    expect(sellerEarningMinorOf(row)).toBeNull();
    expect(earningEntryFor(row)).toBeNull();
  });

  it("keeps the marker in the money select the payments screens read", () => {
    // The comment on that select says why the marker has to be there; until this
    // line, nothing measured it. Dropping the column from the select fails here.
    expect(NET_MONEY_SELECT.platformFeeRecordedAt).toBe(true);
  });
});
