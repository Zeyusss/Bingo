// The hold a case puts on a shop's money, netted against what has already been taken back.
//
// Measured on a real store: an order earns 9000, it matures, a case is opened and
// released, then the refund settles as a 9000 reversal under
// order:<id>:reversal:1. The credits alone read held 9000 on a credit whose net is
// zero, so the seller showed as holding money they no longer had and the withdrawal
// cap inherited it. These cases hand the reader a client of their own: the module
// client knows nothing about these orders, so a figure that came from anywhere but
// the client passed in reads 0 and fails here.

jest.mock("@packages/libs/prisma", () => {
  const client = {
    ledger_entries: { findMany: jest.fn(async () => []) },
    orders: { findMany: jest.fn(async () => []) },
  };
  return { __esModule: true, default: client, prisma: client };
});

import { walletBalanceOf, WalletFiguresUnreadable } from "@packages/utils/seller-ledger";
import {
  heldMinorForShop,
  reservedRefundHoldMinorForShop,
} from "../../apps/order-service/src/utils/seller-ledger-write";

const PAST = new Date(Date.now() - 60 * 60 * 1000);

const clientOf = (
  orders: Array<{ id: string }>,
  rows: Array<Record<string, unknown>>,
) => ({
  orders: {
    // The hold reads the shop's orders through one raw pipeline, and the ledger rows arrive inside
    // that reply through the `$lookup`: this answers one call, with the rows hanging off the order
    // whose id the join reaches. Without aggregateRaw the hold is zero and every case here would
    // pass over nothing.
    aggregateRaw: jest.fn(async () =>
      orders.map((row) => ({
        _id: { $oid: String(row.id) },
        rows: rows
          .filter((ledgerRow) => String(ledgerRow.orderId) === String(row.id))
          .map((ledgerRow) => ({
            orderId: { $oid: String(ledgerRow.orderId) },
            entryType: ledgerRow.entryType,
            direction: ledgerRow.direction,
            ...("amountMinor" in ledgerRow ? { amountMinor: ledgerRow.amountMinor } : {}),
            availableAt:
              ledgerRow.availableAt instanceof Date ? { $date: ledgerRow.availableAt.toISOString() } : null,
          })),
      })),
    ),
    findMany: jest.fn(async ({ where }: any = {}) => {
      const ids = where?.id?.in;
      if (!Array.isArray(ids)) return orders;
      return orders.filter((row) => ids.map(String).includes(String(row.id)));
    }),
  },
  ledger_entries: {
    findMany: jest.fn(async () => rows),
    // The hold reads once now, and its ledger rows arrive inside the orders reply through the
    // `$lookup` - where a row whose amount is missing is still the shape one case below is about.
    // A second raw read of the ledger is a throw here rather than a quiet second answer.
    aggregateRaw: jest.fn(async () => {
      throw new Error("the hold reads once; the ledger rows arrive in the orders reply");
    }),
  },
});

const earning = (orderId: string, amountMinor: number) => ({
  orderId,
  entryType: "sale_earning",
  direction: "credit",
  amountMinor,
  availableAt: PAST,
});

// A coupon took the order's charge to zero, so its share of the fee, taken on the
// pre-coupon total, is money the shop owes rather than money it earned.
const owedEarning = (orderId: string, amountMinor: number) => ({
  orderId,
  entryType: "sale_earning",
  direction: "debit",
  amountMinor,
  availableAt: PAST,
});

const reversal = (orderId: string, amountMinor: number) => ({
  orderId,
  entryType: "sale_reversal",
  direction: "debit",
  amountMinor,
  availableAt: PAST,
});

describe("heldMinorForShop reads an earning row's direction", () => {
  // Row 1053 makes a sale_earning row a debit on an order a coupon took to zero. This
  // reader selected every column but direction and added every sale_earning row, so it
  // added the fee the shop owes: one frozen order with a 5000 debit earning read as
  // 5000 held, where the answer is 0. The figure is a payout decision's input.
  it("holds nothing on an order whose earning is the fee it owes", async () => {
    const client = clientOf([{ id: "o1" }], [owedEarning("o1", 5000)]);
    await expect(heldMinorForShop("shop1", client)).resolves.toBe(0);
  });

  it("takes an owed fee off a credit the same order still holds", async () => {
    // Both rows cannot come from one order today (one earning key per order), so this
    // pins the arithmetic rather than a state: a debit is subtracted, not added.
    const client = clientOf([{ id: "o1" }], [earning("o1", 9000), owedEarning("o1", 5000)]);
    await expect(heldMinorForShop("shop1", client)).resolves.toBe(4000);
  });
});

describe("heldMinorForShop nets a reversal on the same order", () => {
  it("holds nothing on a credit the refund has already taken back", async () => {
    const client = clientOf([{ id: "o1" }], [earning("o1", 9000), reversal("o1", 9000)]);
    await expect(heldMinorForShop("shop1", client)).resolves.toBe(0);
    // One read, and the ledger rows arrive inside the orders reply: a second read of the ledger
    // would be a second answer about the same money.
    expect(client.orders.aggregateRaw).toHaveBeenCalledTimes(1);
    expect(client.ledger_entries.aggregateRaw).not.toHaveBeenCalled();
  });

  it("still holds the credit when nothing was taken back", async () => {
    const client = clientOf([{ id: "o1" }], [earning("o1", 9000)]);
    await expect(heldMinorForShop("shop1", client)).resolves.toBe(9000);
  });

  it("holds what is left of a partly refunded credit", async () => {
    const client = clientOf([{ id: "o1" }], [earning("o1", 9000), reversal("o1", 4000)]);
    await expect(heldMinorForShop("shop1", client)).resolves.toBe(5000);
  });

  it("floors a reversal larger than the credit at zero and does not hold the excess", async () => {
    const client = clientOf(
      [{ id: "o1" }],
      [earning("o1", 9000), reversal("o1", 9000), reversal("o1", 4000)],
    );
    await expect(heldMinorForShop("shop1", client)).resolves.toBe(0);
  });

  it("keeps each order's hold to its own rows", async () => {
    const client = clientOf(
      [{ id: "o1" }, { id: "o2" }],
      [earning("o1", 9000), reversal("o1", 9000), earning("o2", 3000)],
    );
    await expect(heldMinorForShop("shop1", client)).resolves.toBe(3000);
  });

  // Where the excess goes, measured rather than assumed: the hold floors at zero, so a
  // reversal larger than the credit is not held against anything - but it is still a
  // debit on the shop's wallet, so it lands in the shop's overall negative instead of
  // disappearing. Same rows the reviewer measured, with a second reversal row. The
  // object this returns carries owedMinor now, defined in walletBalanceOf as every debit
  // plus a hold with no credit behind it, less the credits, so the -4000 below is the
  // 4000 the seller reads as owed and it is the same figure the page prints.
  it("leaves an excess reversal in the shop's overall negative, not in the hold", async () => {
    const rows = [
      { entryType: "sale_earning", direction: "credit", amountMinor: 9000, availableAt: PAST },
      { entryType: "sale_reversal", direction: "debit", amountMinor: 9000, availableAt: PAST },
      { entryType: "sale_reversal", direction: "debit", amountMinor: 4000, availableAt: PAST },
    ] as any;
    const client = clientOf(
      [{ id: "o1" }],
      [earning("o1", 9000), reversal("o1", 9000), reversal("o1", 4000)],
    );
    const held = await heldMinorForShop("shop1", client);
    const balance = walletBalanceOf(rows, { now: new Date(), heldMinor: held, pendingRequestMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */});
    expect(held).toBe(0);
    expect(balance.availableMinor).toBe(-4000);
  });

  // The dangerous direction: an excess reversal on one order must not wipe another frozen
  // order's hold, or the seller draws money a case is holding. Two mutants passed every
  // case above without this one - flooring the sum instead of each order, and keying every
  // order under one key - because in those cases the order with the reversal netted to
  // exactly zero, which hides both.
  it("does not let one order's excess reversal wipe another order's hold", async () => {
    const client = clientOf(
      [{ id: "o1" }, { id: "o2" }],
      [
        earning("o1", 9000),
        reversal("o1", 9000),
        reversal("o1", 4000),
        earning("o2", 3000),
      ],
    );
    await expect(heldMinorForShop("shop1", client)).resolves.toBe(3000);
  });

  // The bank taking the money is the same shape as a refund taking it back. Without this,
  // a frozen order whose earning the bank took reads held 9000 and the wallet tells the
  // seller they owe 9000 - a debt on an order whose net is zero.
  it("nets a chargeback on the same order", async () => {
    const client = clientOf(
      [{ id: "o1" }],
      [
        earning("o1", 9000),
        { orderId: "o1", entryType: "chargeback_loss", amountMinor: 9000, availableAt: PAST },
      ],
    );
    await expect(heldMinorForShop("shop1", client)).resolves.toBe(0);
  });

  // Two mechanisms meeting, so one can hide the other: the hold can read correct while the
  // available figure is too high. Measured on X frozen (earning 9000 matured, chargeback
  // 9000) beside Y pending 6000: the shop-wide balance reads available 6000 / pending 0,
  // the truth is available 0 / pending 6000.
  it("holds nothing and leaves the other order's pending credit alone", async () => {
    const future = new Date(Date.now() + 10 * 24 * 3600 * 1000);
    const rows = [
      { orderId: "X", entryType: "sale_earning", direction: "credit", amountMinor: 9000, availableAt: PAST },
      { orderId: "X", entryType: "chargeback_loss", direction: "debit", amountMinor: 9000, availableAt: PAST },
      { orderId: "Y", entryType: "sale_earning", direction: "credit", amountMinor: 6000, availableAt: future },
    ];
    const client = clientOf(
      [{ id: "X" }],
      [
        earning("X", 9000),
        { orderId: "X", entryType: "chargeback_loss", amountMinor: 9000, availableAt: PAST },
        { orderId: "Y", entryType: "sale_earning", amountMinor: 6000, availableAt: future },
      ],
    );
    const held = await heldMinorForShop("shop1", client);
    const balance = walletBalanceOf(rows as any, {
      now: new Date(),
      heldMinor: held,
      pendingRequestMinor: 0,
      refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */,
    });
    // owedMinor is defined once in walletBalanceOf and does not follow availableMinor: a
    // pending request lowers what can be asked for without being a debt, so reading the
    // shortfall below zero here would reintroduce the disagreement row 1183 removed. This
    // reads the same figure the page does rather than a third copy of the formula.
    const owed = balance.owedMinor;
    expect(held).toBe(0);
    expect(balance.availableMinor).toBe(0);
    expect(balance.pendingReleaseMinor).toBe(6000);
    expect(owed).toBe(0);
  });
});

describe("a row whose amount was not read is not a zero", () => {
  // The hold and the reserved refund are both SUBTRACTED from what the seller may withdraw, so a row
  // that contributes nothing does not round the figure down - it overstates the balance, and this
  // figure is what the request route refuses on and what the pay guard prices. A seller can then ask
  // for money a case is holding. `Math.round(Number(row.amountMinor) || 0)` did exactly that.
  const unreadable = (orderId: string) => ({
    orderId,
    entryType: "sale_earning",
    direction: "credit",
    availableAt: PAST,
  });

  it("refuses the hold rather than reading an unreadable row as nothing held", async () => {
    const client = clientOf([{ id: "o1" }], [unreadable("o1")]);
    const error = await heldMinorForShop("shop1", client).catch((thrown) => thrown);

    expect(error).toBeInstanceOf(WalletFiguresUnreadable);
    // The log line names the reader that could not read it, not the balance's own reader.
    expect(error.detail).toContain("heldMinorForShop");
  });

  it("still reads a row that states zero as zero", async () => {
    // The zero case is the one that already worked, and it has to go on working: a stated zero is a
    // fact about a movement that happened, not an absence.
    const client = clientOf([{ id: "o1" }], [earning("o1", 0)]);
    await expect(heldMinorForShop("shop1", client)).resolves.toBe(0);
  });

  it("still holds a row that states an amount", async () => {
    const client = clientOf([{ id: "o1" }], [earning("o1", 9000)]);
    await expect(heldMinorForShop("shop1", client)).resolves.toBe(9000);
  });

  it("refuses the reserved refund when a credit's amount was not read", async () => {
    const client = clientOf([{ id: "o1" }], [unreadable("o1")]);
    const error = await reservedRefundHoldMinorForShop("shop1", client).catch((thrown) => thrown);

    expect(error).toBeInstanceOf(WalletFiguresUnreadable);
    expect(error.detail).toContain("reservedRefundHoldMinorForShop");
  });
});

describe("the balance's own row loop reads an amount the same way", () => {
  // The hold sums were the first place this expression appeared; `walletBalanceOf`'s own loop is the
  // other, and it is the function that prices the payout. A row read as zero there is a movement that
  // never happened, in the figure a withdrawal is refused on.
  const options = { now: new Date(), heldMinor: 0, pendingRequestMinor: 0, refundReservedMinor: 0 };

  it("refuses a row whose amount was not read", () => {
    const rows = [{ orderId: "o1", entryType: "sale_earning", direction: "credit", availableAt: PAST }];
    let thrown: any = null;
    try {
      walletBalanceOf(rows as any, options);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(WalletFiguresUnreadable);
    // The reader that could not read it, named by the caller rather than defaulted.
    expect(thrown.detail).toContain("walletBalanceOf");
  });

  it("still prices a row that states zero at zero", () => {
    const rows = [earning("o1", 0)];
    const balance = walletBalanceOf(rows as any, options);
    // A stated zero is a movement that happened and moved nothing: it prices at zero, and it is not
    // the refusal above.
    expect(balance.availableMinor).toBe(0);
    expect(balance.grossEarnedMinor).toBe(0);
  });
});
