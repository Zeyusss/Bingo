/**
 * The seller wallet's rules, without a database.
 *
 * The wallet's whole claim is that a seller can be paid the number the ledger
 * sums, and the ledger is only worth reading if the rules that produce it are
 * one thing in one place. That is this file: an order in, a row out, and a set of
 * rows in, a balance out - all pure, so every rule can be stated as a case
 * instead of as a paragraph.
 *
 * The amounts are chosen so that the expected answer is arithmetic a person can
 * check by hand: an order of 500.00 with a 50.00 platform fee leaves the seller
 * 450.00, which is 45000 piastres.
 */
import {
  SELLER_ENTRY,
  chargebackEntryFor,
  earningEntryFor,
  earningKeyOf,
  releaseAtOf,
  reversalEntryFor,
  refundEventIdOf,
  walletBalanceOf,
  type OrderForLedger,
} from "../../packages/utils/seller-ledger";


const order = (overrides: Partial<OrderForLedger> = {}): OrderForLedger => ({
  id: "0123456789abcdef01234567",
  shopId: "0123456789abcdef01234568",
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
  // The sale no longer dates anything here: clock one uses it for the ship-by and clock two reads
  // the declared date below. The delivery is deliberately LATER than the declared date's release, so
  // the default fixture proves the declared arm carries no delivery floor.
  createdAt: new Date("2026-11-01T10:00:00Z"),
  shippedAt: new Date("2026-11-02T10:00:00Z"),
  deliveryDeclaredAt: new Date("2026-11-12T10:00:00Z"),
  deliveredAt: new Date("2026-12-01T10:00:00Z"),
  deliveryConfirmedAt: null,
  cashRemittedAt: null,
  ...overrides,
});

describe("what an order earns its seller", () => {
  it("dates the earning from the date the seller declared at shipment", () => {
    const entry = earningEntryFor(order());
    expect(entry).not.toBeNull();
    expect(entry!.entryType).toBe(SELLER_ENTRY.earning);
    expect(entry!.direction).toBe("credit");
    // 500.00 taken, 50.00 fee kept by the platform.
    expect(entry!.amountMinor).toBe(45000);
    // Declared 12 Nov - ten days after the 2 Nov shipment, inside the fourteen-day cap - plus the
    // three-day buffer. The parcel's own date is 1 Dec and does NOT hold
    // this back: the seller's declared date is the promise the buyer got, and a seller who never
    // stamps Delivered must not be able to hold the buyer's money by withholding the stamp.
    expect(entry!.availableAt).toEqual(new Date("2026-11-15T10:00:00Z"));
    expect(entry!.idempotencyKey).toBe(earningKeyOf(order().id));
  });

  it("does not date the earning from the sale, whatever the sale was", () => {
    // The sale used to be the fallback anchor and is no longer either clock. A month of movement in
    // createdAt changes nothing when the seller declared a date.
    for (const createdAt of [
      new Date("2026-10-01T10:00:00Z"),
      new Date("2026-11-25T10:00:00Z"),
      new Date("2026-11-30T10:00:00Z"),
    ]) {
      expect(earningEntryFor(order({ createdAt }))!.availableAt).toEqual(
        new Date("2026-11-15T10:00:00Z"),
      );
    }
  });

  it("uses the buffer it is given, and the platform's when it is not a number", () => {
    expect(earningEntryFor(order(), { bufferDays: 1 })!.availableAt).toEqual(
      new Date("2026-11-13T10:00:00Z"),
    );
    expect(earningEntryFor(order(), { bufferDays: Number.NaN })!.availableAt).toEqual(
      new Date("2026-11-15T10:00:00Z"),
    );
  });

  it("releases on the buyer's confirmation, and keeps the delivery floor there", () => {
    // A confirmation is the buyer saying the parcel arrived, so it is the anchor - and it is the one
    // arm that keeps the delivery plus buffer floor, because a confirmation can be a misclick.
    const confirmed = earningEntryFor(
      order({ deliveryConfirmedAt: new Date("2026-12-03T10:00:00Z") }),
      { bufferDays: 3 },
    );
    expect(confirmed!.availableAt).toEqual(new Date("2026-12-04T10:00:00Z"));
    // Confirmed before the parcel's own date: the floor still holds it to the delivery plus the
    // buffer rather than the day they tapped.
    expect(
      earningEntryFor(order({ deliveryConfirmedAt: new Date("2026-11-25T10:00:00Z") }))!.availableAt,
    ).toEqual(new Date("2026-12-04T10:00:00Z"));
  });

  it("does not let the seller's delivery stamp move the date at all", () => {
    // The declared date is frozen at shipment, so no later step can move the money clock: an earlier
    // stamp cannot pull it in and a later one cannot push it out. That is what the frozen column is
    // for - the estimate the delivery route rewrites is a different field.
    const early = earningEntryFor(order({ deliveredAt: new Date("2026-11-13T10:00:00Z") }));
    const late = earningEntryFor(order({ deliveredAt: new Date("2026-12-20T10:00:00Z") }));
    expect(early!.availableAt).toEqual(new Date("2026-11-15T10:00:00Z"));
    expect(late!.availableAt).toEqual(new Date("2026-11-15T10:00:00Z"));
  });

  it("caps a declared date that runs past fourteen days from the shipment", () => {
    // The ship route refuses such a date, so this is the belt for a row that already carries one: the
    // clock reads the cap rather than a promise nobody would call a promise.
    const entry = earningEntryFor(
      order({ deliveryDeclaredAt: new Date("2027-01-20T10:00:00Z") }),
      { bufferDays: 3 },
    );
    // Shipped 2 Nov, so the cap is 16 Nov, plus the three-day buffer.
    expect(entry!.availableAt).toEqual(new Date("2026-11-19T10:00:00Z"));
  });

  it("converts an earning to piastres without a float drifting", () => {
    // 9.95 x 1 line is not representable; the earning must still be a whole
    // number of piastres.
    const entry = earningEntryFor(order({ total: 9.95, platformFeeMinor: 99 }));
    expect(entry!.amountMinor).toBe(896);
    expect(Number.isInteger(entry!.amountMinor)).toBe(true);
  });
});

describe("what a refund takes back", () => {
  it("debits the difference between what was credited and what the order is worth now", () => {
    const refunded = order({ refundedMinor: 20000, refundStatus: "refunded" });
    const entry = reversalEntryFor(refunded, 45000, { reversalSeq: 1 });
    expect(entry).not.toBeNull();
    expect(entry!.entryType).toBe(SELLER_ENTRY.reversal);
    expect(entry!.direction).toBe("debit");
    // 500.00 - 200.00 refunded = 300.00 kept; fee follows the kept share:
    // 5000 * 30000/50000 = 3000, so the seller keeps 27000. 45000 - 27000 = 18000.
    expect(entry!.amountMinor).toBe(18000);
    // The key carries how many reversals this order already has, so a retry finds
    // this row and a second refund gets its own - and a reopened case that brings
    // the refunded amount back down cannot make a later refund collide with it.
    expect(entry!.idempotencyKey).toBe(`order:${refunded.id}:reversal:1`);
  });

  it("prices nothing for whichever path runs second, because the amount is not the key", () => {
    // Two paths write this movement for the same refund: the clear route's sync, keyed on the
    // event id, and the repair sweep, keyed on the sequence. If the key were the guard a seller
    // would be debited twice, so it is not: the writer prices every reversal against the rows
    // already on the order (`credited - reversed`), and the second caller finds the earning
    // already accounted for and gets nothing to write.
    const fully = order({ refundedMinor: 50000, refundStatus: "refunded" });
    const first = reversalEntryFor(fully, 45000, {
      reversalSeq: 1,
      refundEventId: "reconciliation-refunded-in-full",
    });
    expect(first!.amountMinor).toBe(45000);
    expect(first!.idempotencyKey).toBe(`order:${fully.id}:reversal:reconciliation-refunded-in-full`);

    // What the sweep passes after that row exists: the credit, less what the rows already reversed.
    const creditedMinusReversed = 45000 - first!.amountMinor;
    expect(reversalEntryFor(fully, creditedMinusReversed, { reversalSeq: 2 })).toBeNull();
  });

  it("debits nothing when nothing went back", () => {
    expect(reversalEntryFor(order(), 45000, { reversalSeq: 1 })).toBeNull();
  });

  it("debits the whole credit when the order was refunded in full", () => {
    const fully = order({ refundedMinor: 50000, refundStatus: "refunded" });
    expect(reversalEntryFor(fully, 45000, { reversalSeq: 1 })!.amountMinor).toBe(45000);
  });

  it("takes only the second refund's share when an order is refunded twice", () => {
    const first = order({ refundedMinor: 20000, refundStatus: "refunded" });
    const firstReversal = reversalEntryFor(first, 45000, { reversalSeq: 1 })!;
    expect(firstReversal.amountMinor).toBe(18000);

    const second = order({ refundedMinor: 50000, refundStatus: "refunded" });
    // The baseline is the credit less what the first reversal already took, not
    // the credit: comparing against the credit again would take the first
    // refund's share back twice and leave the seller short by it.
    const secondReversal = reversalEntryFor(second, 45000 - firstReversal.amountMinor, { reversalSeq: 2 })!;
    expect(secondReversal.amountMinor).toBe(27000);
    expect(firstReversal.amountMinor + secondReversal.amountMinor).toBe(45000);
  });

  it("keeps a settled refund larger than the order visible instead of clamping it", () => {
    // netRevenueOf reads negative on purpose: money went out that the shop never
    // took, and that is the anomaly a person has to be able to see.
    const over = order({ refundedMinor: 60000, refundStatus: "refunded" });
    expect(reversalEntryFor(over, 45000, { reversalSeq: 1 })!.amountMinor).toBe(55000);

    // A reservation is not a refund. recordRefundedMinor writes the amount a
    // decision is about to pay, and releaseRefundedMinor takes it back when that
    // payout fails; an append-only debit fired on the reservation could not be
    // taken back, so the row waits for the settled status.
    const reserved = order({ refundedMinor: 20000, refundStatus: "pending" });
    expect(reversalEntryFor(reserved, 45000, { reversalSeq: 1 })).toBeNull();

    // A case reopened brings refundedMinor back down. A second, genuine refund of
    // the same size must still get its own row - the key carries the movement's
    // sequence, not the order's cumulative amount.
    const reopened = order({ refundedMinor: 0, refundStatus: null });
    expect(reversalEntryFor(reopened, 45000, { reversalSeq: 2 })).toBeNull();
    const secondGenuine = order({ refundedMinor: 20000, refundStatus: "refunded" });
    const row = reversalEntryFor(secondGenuine, 45000, { reversalSeq: 2 })!;
    expect(row.idempotencyKey).toBe(`order:${secondGenuine.id}:reversal:2`);
  });
});

describe("what the bank takes", () => {
  it("debits the whole earning on a disputed order", () => {
    const entry = chargebackEntryFor(order({ refundStatus: "disputed" }));
    expect(entry!.entryType).toBe(SELLER_ENTRY.chargeback);
    expect(entry!.direction).toBe("debit");
    expect(entry!.amountMinor).toBe(45000);
    expect(entry!.idempotencyKey).toBe(`order:${order().id}:chargeback`);
  });

  it("still debits the earning on a row whose chargeback loss is recorded", () => {
    // Row 1267. The earning is the seller's figure and the loss is the business's, so
    // the debit is priced before the loss is netted out: 500 charged, 50 fee, 450 in
    // the wallet, and a loss closed at 500 still debits 450. Debiting the 500 would
    // take the platform's fee out of the seller on a sale that was reversed, and on a
    // row whose refund settled the reversal has already debited this same earning.
    const entry = chargebackEntryFor(
      order({
        refundStatus: "disputed",
        chargebackLostAt: new Date("2026-12-08T10:00:00Z"),
        chargebackLostMinor: 50000,
      }),
    );
    expect(entry!.amountMinor).toBe(45000);
    expect(entry!.idempotencyKey).toBe(`order:${order().id}:chargeback`);
  });

  it("debits only what the bank took when that is less than the earning", () => {
    // The other side of the cap, and the case no fixture in the tree priced before 2027-01-02:
    // 500 charged, 50 fee, 450 in the wallet, and a bank that took 100.00. Debiting the earning
    // takes 350.00 of the shop's money for a loss the platform never carried - and the row then
    // records 450.00, so the receipt, the audit row and the wallet all agree on a figure the bank
    // never took. The column is the cap's input, which is why the close writes the bank's figure
    // onto the row before the sync rather than after it.
    const entry = chargebackEntryFor(
      order({
        refundStatus: "disputed",
        chargebackLostAt: new Date("2026-12-08T10:00:00Z"),
        chargebackLostMinor: 10000,
      }),
    );

    expect(entry).not.toBeNull();
    expect(entry!.amountMinor).toBe(10000);
    expect(entry!.direction).toBe("debit");
  });

  it("still plans the earning credit on a row whose chargeback loss is recorded", () => {
    // A lost order must still plan its earning credit, because the ledger debits it
    // back at the earning. Netting the loss inside netRevenueOf would price this
    // credit at nothing, and an order synced for the first time after the loss would
    // then have neither the credit nor the debit, which is a ledger whose shape
    // depends on the order of events.
    const entry = earningEntryFor(
      order({
        refundStatus: "disputed",
        chargebackLostAt: new Date("2026-12-08T10:00:00Z"),
        chargebackLostMinor: 50000,
      }),
    );
    expect(entry).not.toBeNull();
    expect(entry!.amountMinor).toBe(45000);
  });

  it("writes nothing for an order that is not disputed", () => {
    expect(chargebackEntryFor(order())).toBeNull();
  });

  it("writes nothing when the loss a person recorded is zero, because the bank took nothing", () => {
    // The roll-up recomputes `chargebackLostMinor` from the dispute's own ledger rows and
    // stamps `chargebackLostAt` on every run, so a recompute after a win writes this exact
    // shape: a marker, and a loss of zero. The gate used to open on the marker and the amount
    // fell through to the whole earning, because the cap only applies when the loss is above
    // zero - so a dispute the bank decided in the seller's favour debited them their share.
    const entry = chargebackEntryFor(
      order({
        refundStatus: null,
        chargebackLostAt: new Date("2026-12-08T10:00:00Z"),
        chargebackLostMinor: 0,
      }),
    );
    expect(entry).toBeNull();
  });

  it("still debits a real loss, priced exactly as it was before the gate changed", () => {
    // The control for the case above: a recorded loss above zero still opens the gate, and the
    // debit is still capped by the loss rather than priced from it - 45000 earned, 25000 lost,
    // 25000 debited.
    const entry = chargebackEntryFor(
      order({
        refundStatus: null,
        chargebackLostAt: new Date("2026-12-08T10:00:00Z"),
        chargebackLostMinor: 25000,
      }),
    );
    expect(entry).not.toBeNull();
    expect(entry!.amountMinor).toBe(25000);
    expect(entry!.idempotencyKey).toBe(`order:${order().id}:chargeback`);
  });

  it("keeps the reading it had when no loss figure was recorded at all", () => {
    // `null` is "not recorded", not "zero": the marker alone still opens the gate and the
    // earning is the debit. This case exists so the fix above cannot be widened into silence
    // on a row whose loss nobody has written yet.
    const entry = chargebackEntryFor(
      order({
        refundStatus: null,
        chargebackLostAt: new Date("2026-12-08T10:00:00Z"),
        chargebackLostMinor: null,
      }),
    );
    expect(entry).not.toBeNull();
    expect(entry!.amountMinor).toBe(45000);
  });

  it("still debits the earning on a disputed order with no loss recorded", () => {
    const entry = chargebackEntryFor(order({ refundStatus: "disputed", chargebackLostMinor: null }));
    expect(entry).not.toBeNull();
    expect(entry!.amountMinor).toBe(45000);
  });
});

describe("releaseAtOf", () => {
  it("is the declared date plus the buffer, and nothing before the order ships", () => {
    expect(releaseAtOf(order(), { bufferDays: 3 })).toEqual(new Date("2026-11-15T10:00:00Z"));
    // A row that has not been delivered has no earning row at all, so it has no release date.
    expect(releaseAtOf(order({ deliveryStatus: "Packed" }))).toBeNull();
  });

  it("has no date without a declaration, because the clock starts there", () => {
    // The deliberate hole: no declared date means no clock two, and the order falls into clock one's
    // failure. The sale being present does not fill it - that is the fallback this cut removed.
    expect(releaseAtOf(order({ deliveryDeclaredAt: null }))).toBeNull();
    expect(releaseAtOf(order({ deliveryDeclaredAt: null, createdAt: new Date("2026-11-01T10:00:00Z") }))).toBeNull();
  });

  it("falls back to the platform buffer for a number that is not one", () => {
    expect(releaseAtOf(order(), { bufferDays: Number.NaN })).toEqual(
      new Date("2026-11-15T10:00:00Z"),
    );
  });
});

describe("the balance", () => {
  const now = new Date("2026-12-08T00:00:00Z");

  it("counts a matured credit as available and a future one as pending", () => {
    const balance = walletBalanceOf(
      [
        { entryType: SELLER_ENTRY.earning, direction: "credit", amountMinor: 45000, availableAt: new Date("2026-12-07T00:00:00Z") },
        { entryType: SELLER_ENTRY.earning, direction: "credit", amountMinor: 30000, availableAt: new Date("2026-12-20T00:00:00Z") },
      ],
      { now, heldMinor: 0, pendingRequestMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */},
    );
    expect(balance.availableMinor).toBe(45000);
    expect(balance.pendingReleaseMinor).toBe(30000);

    // A refund that lands before the release date is taken off the money that has
    // not been released yet, not off the available figure: the seller must not read
    // "30,000 coming on the 12th" beside "-20,000 available" for the same money.
    const beforeRelease = walletBalanceOf(
      [
        // Both rows carry the order: a reversal is charged to the order whose credit it
        // took back, and a row without one cannot be attributed at all.
        { entryType: SELLER_ENTRY.earning, direction: "credit", amountMinor: 45000, availableAt: new Date("2026-12-12T00:00:00Z"), orderId: "order-1" },
        { entryType: SELLER_ENTRY.reversal, direction: "debit", amountMinor: 20000, availableAt: null, orderId: "order-1" },
      ],
      { now: new Date("2026-12-08T00:00:00Z"), heldMinor: 0, pendingRequestMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */},
    );
    expect(beforeRelease.pendingReleaseMinor).toBe(25000);
    expect(beforeRelease.availableMinor).toBe(0);
    expect(beforeRelease.grossEarnedMinor).toBe(25000);
    expect(balance.grossEarnedMinor).toBe(75000);
  });

  it("takes every debit off what is available", () => {
    const balance = walletBalanceOf(
      [
        { entryType: SELLER_ENTRY.earning, direction: "credit", amountMinor: 45000, availableAt: new Date("2026-12-07T00:00:00Z") },
        { entryType: SELLER_ENTRY.reversal, direction: "debit", amountMinor: 18000, availableAt: null },
        { entryType: SELLER_ENTRY.chargeback, direction: "debit", amountMinor: 5000, availableAt: null },
        { entryType: SELLER_ENTRY.withdrawal, direction: "debit", amountMinor: 10000, availableAt: null },
      ],
      { now, heldMinor: 0, pendingRequestMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */},
    );
    expect(balance.availableMinor).toBe(12000);
    expect(balance.reversedMinor).toBe(18000);
    expect(balance.chargedBackMinor).toBe(5000);
    expect(balance.withdrawnMinor).toBe(10000);
    expect(balance.grossEarnedMinor).toBe(22000);
  });

  it("counts a credit with no date as money that is not a promise yet", () => {
    const balance = walletBalanceOf(
      [{ entryType: SELLER_ENTRY.earning, direction: "credit", amountMinor: 50000, availableAt: null }],
      { now, heldMinor: 0, pendingRequestMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */},
    );
    expect(balance.awaitingRemittanceMinor).toBe(50000);
    expect(balance.availableMinor).toBe(0);
    expect(balance.pendingReleaseMinor).toBe(0);
  });

  it("takes a case's hold and a pending request off what can be withdrawn", () => {
    const balance = walletBalanceOf(
      [{ entryType: SELLER_ENTRY.earning, direction: "credit", amountMinor: 45000, availableAt: new Date("2026-12-07T00:00:00Z") }],
      { now, heldMinor: 45000, pendingRequestMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */},
    );
    expect(balance.availableMinor).toBe(0);
    expect(balance.heldMinor).toBe(45000);
  });

  it("holds a pending request's amount so two cannot be approved against one balance", () => {
    const rows = [
      { entryType: SELLER_ENTRY.earning, direction: "credit", amountMinor: 45000, availableAt: new Date("2026-12-07T00:00:00Z") },
    ];
    const first = walletBalanceOf(rows, { now, pendingRequestMinor: 45000, heldMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */});
    expect(first.availableMinor).toBe(0);
    const second = walletBalanceOf(rows, { now, pendingRequestMinor: 45000, heldMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */});
    expect(second.availableMinor).toBe(0);
  });

  it("goes negative rather than hiding that a paid seller was refunded", () => {
    const balance = walletBalanceOf(
      [
        { entryType: SELLER_ENTRY.earning, direction: "credit", amountMinor: 45000, availableAt: new Date("2026-12-07T00:00:00Z") },
        { entryType: SELLER_ENTRY.withdrawal, direction: "debit", amountMinor: 45000, availableAt: null },
        { entryType: SELLER_ENTRY.reversal, direction: "debit", amountMinor: 45000, availableAt: null },
      ],
      { now, heldMinor: 0, pendingRequestMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */},
    );
    expect(balance.availableMinor).toBe(-45000);
  });
});

describe("the refund event identity", () => {
  it("sorts two ids so the same set always produces the same key, across orders", () => {
    // The sweep passes the refunds that settled a charge; Stripe does not promise an
    // order, and a replay that lists them differently must still produce one key.
    expect(refundEventIdOf([{ id: "re_b" }, { id: "re_a" }])).toBe("re_a+re_b");
    expect(refundEventIdOf([{ id: "re_a" }, { id: "re_b" }])).toBe("re_a+re_b");
    // A different set is a different movement.
    expect(refundEventIdOf([{ id: "re_a" }])).toBe("re_a");
    expect(refundEventIdOf([{ id: "re_a" }, { id: "re_c" }])).toBe("re_a+re_c");
    // Nothing to key on, and blank ids are not an id.
    expect(refundEventIdOf([])).toBeUndefined();
    expect(refundEventIdOf(null)).toBeUndefined();
    expect(refundEventIdOf([{ id: "  " }, {}])).toBeUndefined();
  });
});

describe("a ledger row written before the direction column existed", () => {
  const now = new Date("2026-12-08T00:00:00Z");

  it("counts as a credit, because every row was a credit then", () => {
    // The column arrived with the wallet; rows before it carry no direction at all. Read
    // as "anything that is not a credit is a debit", the seller's own money is subtracted
    // from their balance, and a guard that asks whether re-holding an order would create
    // a debt answers yes when nothing is owed.
    const balance = walletBalanceOf(
      [{ entryType: SELLER_ENTRY.earning, amountMinor: 45000, availableAt: new Date("2026-12-07T00:00:00Z") } as any],
      { now, heldMinor: 0, pendingRequestMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */},
    );
    expect(balance.availableMinor).toBe(45000);
    expect(balance.withdrawnMinor).toBe(0);
  });
});
