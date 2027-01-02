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
  reversalEntryFor,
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
  // Clock two: the declared date frozen at shipment. A projection without it dates nothing, which
  // is the failure the fee-marker case below caught when the column was added.
  shippedAt: new Date("2026-11-02T10:00:00Z"),
  deliveryDeclaredAt: new Date("2026-11-12T10:00:00Z"),
  createdAt: new Date("2026-11-01T10:00:00Z"),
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

  it("selects the fold, so a refund that settled past the total is clawed back in full", () => {
    // The shape the refund-column cap produces: 800.00 charged, 900.00 settled, the column stopped
    // at the order's total. The earning credit is the 800.00 the order was worth; the reversal has
    // to take back the 900.00 that moved, or the shop keeps 100.00 it gave back. `refundedMinor`
    // alone cannot say that, and the fold can.
    expect(ORDER_LEDGER_SELECT.stateProjection).toBe(true);
    expect(ORDER_LEDGER_SELECT.stateVersion).toBe(true);

    const overRefunded = {
      ...waivedOrder(),
      total: 800,
      refundedMinor: 80_000,
      refundSettledMinor: 90_000,
      refundStatus: "refunded",
      stateVersion: 3,
      stateProjection: {
        status: "Paid",
        deliveryStatus: "Delivered",
        moneyState: "refunded",
        paymentTerms: null,
        refundedMinor: 90_000,
        refundedMinorSource: "events",
        committedMinor: null,
        problemOpen: false,
        problemResolved: false,
        caseOpen: false,
        wasDelivered: true,
        wasCancelled: false,
        unattributedAt: null,
        unknownKinds: [],
        version: 3,
      },
    };

    const row = project(overRefunded, ORDER_LEDGER_SELECT);
    // 800.00 charged and 900.00 given back: the order kept -100.00.
    expect(sellerEarningMinorOf(row)).toBe(-10_000);
    // The reversal is the credit less what the order is worth now: 800.00 - (-100.00).
    const reversal = reversalEntryFor(row, 80_000, { reversalSeq: 1 });
    expect(reversal).not.toBeNull();
    expect(reversal!.entryType).toBe("sale_reversal");
    expect(reversal!.amountMinor).toBe(90_000);

    // And the control: without the fold in the select, the same row prices from the capped column
    // and the debit is short by exactly the excess. This is the state of the file before this cut,
    // kept as a case so dropping the snapshot again fails here rather than in a seller's balance.
    const withoutFold = Object.fromEntries(
      Object.entries(ORDER_LEDGER_SELECT).filter(
        ([key]) => key !== "stateProjection" && key !== "stateVersion",
      ),
    );
    const capped = project(overRefunded, withoutFold);
    expect(sellerEarningMinorOf(capped)).toBe(0);
    expect(reversalEntryFor(capped, 80_000, { reversalSeq: 1 })!.amountMinor).toBe(80_000);
  });

  it("keeps the marker in the money select the payments screens read", () => {
    // The comment on that select says why the marker has to be there; until this
    // line, nothing measured it. Dropping the column from the select fails here.
    expect(NET_MONEY_SELECT.platformFeeRecordedAt).toBe(true);
  });
});
