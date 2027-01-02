// The statement line a live withdrawal request makes, and the arithmetic it must not move.
//
// A seller asked for their money, the available figure fell, and the Money movements list below it
// showed nothing: the balance subtracts the live requests (`withdrawalWaitSplitOf`) while the
// statement is built from `ledger_entries`, and a request writes no ledger row. These cases pin the
// line that closes the gap, and - the half that matters more - that the line is a statement of the
// subtraction rather than a second one.
import { SELLER_ENTRY } from "@packages/utils/seller-ledger";
import {
  CAP_COUNTS,
  WITHDRAWAL_REQUEST_STATEMENT_TYPE,
  withdrawalRequestStatementLines,
  withdrawalWaitSplitOf,
  type WithdrawalStatus,
} from "@packages/utils/seller-withdrawal";

const requestedAt = new Date("2027-01-02T08:00:00Z");

const request = (overrides: Record<string, any> = {}) => ({
  id: "w1",
  status: "pending",
  amountMinor: 50000,
  requestedAt,
  ...overrides,
});

describe("a request that is holding the seller's money", () => {
  it("makes one debit line, saying it is spoken for rather than sent", () => {
    const [line] = withdrawalRequestStatementLines([request()]);

    expect(line.type).toBe(WITHDRAWAL_REQUEST_STATEMENT_TYPE);
    expect(line.direction).toBe("debit");
    expect(line.amountMinor).toBe(50000);
    expect(line.requestId).toBe("w1");
    expect(line.at).toBe(requestedAt);
    // Not a payout: no release date, and the memo says which wait it is in.
    expect(line.availableAt).toBeNull();
    expect(line.memo).toContain("waiting for us to approve");
  });

  it("says an approved request is waiting to be paid", () => {
    const [line] = withdrawalRequestStatementLines([request({ status: "approved" })]);

    expect(line.memo).toContain("waiting to be paid");
  });

  it("makes no line for a request that is not holding anything", () => {
    // Paid is the important one: it already has a `withdrawal_paid` ledger row, so a line here would
    // show one payout twice - once as spoken for and once as sent.
    for (const status of ["paid", "declined", "cancelled", "failed"]) {
      expect(withdrawalRequestStatementLines([request({ status })])).toEqual([]);
    }
  });

  it("is not a ledger row type, so the statement cannot read it as money that moved", () => {
    const ledgerTypes = Object.values(SELLER_ENTRY) as string[];

    expect(ledgerTypes).not.toContain(WITHDRAWAL_REQUEST_STATEMENT_TYPE);
  });
});

describe("the lines and the balance's own subtraction", () => {
  it("total the figure the balance took off, with the pending rows present", () => {
    // The case that keeps the two from drifting: the statement's request lines are the subtraction
    // the available figure already made, so a seller adding the lines up reaches the same number the
    // balance came from - and nothing is subtracted twice.
    const rows = [
      request({ id: "w1", status: "pending", amountMinor: 50000 }),
      request({ id: "w2", status: "approved", amountMinor: 12500 }),
      request({ id: "w3", status: "paid", amountMinor: 9900 }),
      request({ id: "w4", status: "declined", amountMinor: 7000 }),
    ];

    // The wallet read hands this helper the rows `pendingRequestRowsFor(prisma, shopId,
    // COUNTED_TOWARD_CAPS)` returned, which is the same set the balance subtracts - so the
    // comparison is against the split of that set, not against every row in the shop.
    const counted = rows.filter((row) => CAP_COUNTS[row.status as WithdrawalStatus]);

    const lines = withdrawalRequestStatementLines(counted);
    const lineTotal = lines.reduce((sum, line) => sum + line.amountMinor, 0);

    expect(lines).toHaveLength(2);
    expect(lineTotal).toBe(withdrawalWaitSplitOf(counted).countedTowardCapsMinor);
    expect(lineTotal).toBe(62500);
    // And the helper drops a closed row on its own too, so a caller that hands it the shop's whole
    // list still cannot put a paid payout on the statement twice.
    expect(withdrawalRequestStatementLines(rows)).toHaveLength(2);
  });

  it("leaves a row with no readable amount out of the total rather than counting it as nothing", () => {
    // `rowAmountMinor` refuses an unreadable figure, which is the same refusal the balance makes: a
    // request read as zero would put a line saying nothing was asked for over money that was.
    expect(() => withdrawalRequestStatementLines([request({ amountMinor: undefined })])).toThrow();
  });
});
