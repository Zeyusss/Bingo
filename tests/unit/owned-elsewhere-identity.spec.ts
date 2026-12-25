// The note a provider-side close leaves when the row's refund is not its own to write over.
//
// The question the note turns on is "did this run write this record", and the answer is the row's
// `refundWriterId` compared with the identity this run minted. This is that comparison, driven
// directly, because the arms cannot show the difference on their own: every arm fixture starts on a
// row with no record at all, so an arm-level case passes whether the predicate reads the identity or
// ignores it. Measured: replacing the body with `orderCarriesARefundRecord(order)` - identity
// ignored - leaves every arm case green.
jest.mock("@packages/libs/prisma", () => {
  const client: any = { orders: { findUnique: jest.fn() }, $transaction: jest.fn() };
  return { __esModule: true, default: client };
});

import {
  rowCarriesSomeoneElsesRecord,
} from "../../apps/order-service/src/utils/provider-refund-owned-elsewhere";
import type { RefundWriterIdentity } from "../../apps/order-service/src/utils/order-refund-record";

const MINE = "identity-this-run" as unknown as RefundWriterIdentity;
const THEIRS = "identity-an-earlier-run" as unknown as RefundWriterIdentity;

const row = (over: Record<string, any> = {}) => ({
  id: "order-1",
  status: "pending_payment",
  total: 200,
  refundStatus: "refunded",
  refundedMinor: 200_00,
  refundSettledMinor: 200_00,
  refundOwedMinor: null,
  ...over,
});

describe("whose record is on the row", () => {
  it("says nothing of this run's own record, which the close has already put on the log", () => {
    // The double count this cut removes: the close wrote the record and the append put the movement
    // on the log, so a note here would record the same money twice.
    expect(rowCarriesSomeoneElsesRecord(row({ refundWriterId: MINE }), MINE)).toBe(false);
  });

  it("speaks for a record an earlier run wrote, because that run's close did not land", () => {
    expect(rowCarriesSomeoneElsesRecord(row({ refundWriterId: THEIRS }), MINE)).toBe(true);
  });

  it("speaks for a record with no identity, because nothing here can claim to have written it", () => {
    // A case's settle, a person's hand payout and every row written before the identity existed all
    // land here, and all of them are someone else's.
    expect(rowCarriesSomeoneElsesRecord(row({ refundWriterId: null }), MINE)).toBe(true);
    expect(rowCarriesSomeoneElsesRecord(row(), MINE)).toBe(true);
  });

  it("says nothing when the row carries no record at all", () => {
    // Not a note: there is nothing on the row to own. The close either claimed it or refused on
    // something that is not a record, and the note is for the second case only.
    expect(
      rowCarriesSomeoneElsesRecord(
        row({ refundStatus: null, refundedMinor: null, refundSettledMinor: null }),
        MINE,
      ),
    ).toBe(false);
  });
});
