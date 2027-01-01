// The pending-request term of the wallet subtraction, in the places it is summed.
//
// `walletBalanceOf` subtracts four terms. #1805 made the hold and the reserved refund refuse an
// unreadable row; this is the fourth, and it is summed in five places rather than built once. The
// direction that costs money is the same in every one: a pending request read as zero is subtracted
// as nothing, so it OVERSTATES what the seller may ask for, and in the cap sums it UNDERSTATES what
// the rail has already been asked for - which is how a second request passes a limit the first one
// used up.
//
// The case that matters is the absent amount. A stated zero is a request for nothing, which the
// request route refuses to create, so the zero cases below are controls: they prove the fix did not
// turn a readable zero into a refusal.
jest.mock("@packages/libs/prisma", () => {
  const client = { withdrawal_requests: { findMany: jest.fn(async () => []) } };
  return { __esModule: true, default: client, prisma: client };
});

import { WalletFiguresUnreadable } from "@packages/utils/seller-ledger";
import { withdrawalWaitSplitOf } from "@packages/utils/seller-withdrawal";
import { sumCountedTowardCaps } from "../../apps/order-service/src/utils/withdrawal-caps";

const SHOP = "0123456789abcdef01234567";

/**
 * A client whose rows the case decides, and which honours the shop the caller asks about - so a case
 * about two shops sharing a destination is a case rather than a fixture that answers whatever it was
 * handed.
 */
const clientOf = (rows: Array<Record<string, unknown>>, shopId: string = SHOP) => ({
  withdrawal_requests: {
    findMany: jest.fn(async ({ where }: any = {}) =>
      (rows as any[]).filter((row) => (where?.shopId === undefined ? true : String(row.shopId ?? shopId) === String(where.shopId))),
    ),
  },
});

describe("withdrawalWaitSplitOf, the figure the wallet, the admin row and the pay guard subtract", () => {
  it("refuses a pending request whose amount was not read", () => {
    let thrown: any = null;
    try {
      withdrawalWaitSplitOf([{ id: "w1", status: "pending" }]);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(WalletFiguresUnreadable);
    expect(thrown.detail).toContain("withdrawalWaitSplitOf");
  });

  it("still counts a request that states zero", () => {
    const split = withdrawalWaitSplitOf([{ id: "w1", status: "pending", amountMinor: 0 }]);

    expect(split.countedTowardCapsMinor).toBe(0);
    expect(split.awaitingDecisionMinor).toBe(0);
  });

  it("reads an amount that arrives as a numeric string, a belt no read delivers today", () => {
    // No read in this tree can deliver a string - every amount comes through a typed `findMany` - so
    // this pins the belt rather than a shape a seller can walk into. It exists so that a read that
    // ever does hand one back prices it instead of taking a balance down over a readable row.
    const split = withdrawalWaitSplitOf([{ id: "w1", status: "pending", amountMinor: "9000" }]);

    expect(split.countedTowardCapsMinor).toBe(9000);
    expect(split.awaitingDecisionMinor).toBe(9000);
  });
});

describe("sumCountedTowardCaps, the rail's own counter", () => {
  it("refuses a row whose amount was not read", async () => {
    const client = clientOf([{ amountMinor: undefined }]);
    const error = await sumCountedTowardCaps({ shopId: SHOP, methodIdentifierHash: "hash" }, new Date(), client as any).catch((thrown) => thrown);

    expect(error).toBeInstanceOf(WalletFiguresUnreadable);
    expect(error.detail).toContain("sumCountedTowardCaps");
  });

  it("still sums rows that state their amounts", async () => {
    const client = clientOf([{ amountMinor: 5000 }, { amountMinor: 2500 }]);
    await expect(sumCountedTowardCaps({ shopId: SHOP, methodIdentifierHash: "hash" }, new Date(), client as any)).resolves.toBe(7500);
  });

  it("asks the database for the shop, not for whatever was in the first slot", async () => {
    // The reviewer swapped the two identifiers at both call sites - a seller id into the shop slot -
    // and 151 specs and 1,097 tests stayed green. It matters because `withdrawal_requests.shopId`
    // holds shop ids: a seller id matches no rows, the sum reads zero, and the cap is silently
    // unbounded. Two things answer it, and neither makes the swap impossible: the named fields make
    // a swap visible at the call site instead of reading as two identifiers in a row, and this case
    // pins the where the sum hands the database. Both fields are strings, so a caller that swaps its
    // own arguments still compiles and still passes - branding the identifiers is its own row.
    const client = clientOf([{ amountMinor: 5000, shopId: SHOP }], SHOP);
    await sumCountedTowardCaps({ shopId: SHOP, methodIdentifierHash: "hash" }, new Date(), client as any);
    const where = (client.withdrawal_requests.findMany as jest.Mock).mock.calls[0][0].where;
    expect(where.shopId).toBe(SHOP);
    expect(where.methodIdentifierHash).toBe("hash");
    // The two are not interchangeable: the shop slot holds the shop.
    expect(where.shopId).not.toBe("hash");
  });

  it("counts one shop's payouts, not every shop that pays out to the same destination", async () => {
    // Two shops paying out to one wallet are two caps. Zeyad's decision of 1 January: a cap one shop
    // consumes for another is a limit on the marketplace wearing a seller's name. The where names the
    // shop, so another shop's rows are not in this sum - and dropping shopId from the where reds this
    // case and nothing else.
    const other = "0123456789abcdef0123beef";
    const client = clientOf(
      [
        { amountMinor: 5000, shopId: SHOP },
        { amountMinor: 7000, shopId: other },
      ],
      SHOP,
    );
    await expect(sumCountedTowardCaps({ shopId: SHOP, methodIdentifierHash: "hash" }, new Date(), client as any)).resolves.toBe(5000);
    await expect(sumCountedTowardCaps({ shopId: other, methodIdentifierHash: "hash" }, new Date(), client as any)).resolves.toBe(7000);
    // And the query asked for the shop rather than filtering afterwards.
    expect((client.withdrawal_requests.findMany as jest.Mock).mock.calls[0][0].where.shopId).toBe(SHOP);
  });
});
