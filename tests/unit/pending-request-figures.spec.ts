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
import { capMethodHashOf, capShopIdOf, sumCountedTowardCaps } from "../../apps/order-service/src/utils/withdrawal-caps";

const SHOP = "0123456789abcdef01234567";
// The two identifiers are branded now, so a case states each one through the mint its producer uses:
// the shop as the row the query returns, the hash as the destination row that holds it.
const SHOP_ID = capShopIdOf({ id: SHOP });
const HASH = capMethodHashOf({ identifierHash: "hash" });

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
    const error = await sumCountedTowardCaps({ shopId: SHOP_ID, methodIdentifierHash: HASH }, new Date(), client as any).catch((thrown) => thrown);

    expect(error).toBeInstanceOf(WalletFiguresUnreadable);
    expect(error.detail).toContain("sumCountedTowardCaps");
  });

  it("still sums rows that state their amounts", async () => {
    const client = clientOf([{ amountMinor: 5000 }, { amountMinor: 2500 }]);
    await expect(sumCountedTowardCaps({ shopId: SHOP_ID, methodIdentifierHash: HASH }, new Date(), client as any)).resolves.toBe(7500);
  });

  it("asks the database for the shop, not for whatever was in the first slot", async () => {
    // The reviewer swapped the two identifiers at both call sites - a seller id into the shop slot -
    // and 151 specs and 1,097 tests stayed green. It matters because `withdrawal_requests.shopId`
    // holds shop ids: a seller id matches no rows, the sum reads zero, and the cap is silently
    // unbounded. Three things answer it now: the named fields make a swap visible at the call site
    // instead of reading as two identifiers in a row, this case pins the where the sum hands the
    // database, and the two fields are branded (`CapShopId`, `CapMethodIdentifierHash`) so a caller
    // that swaps its own arguments does not compile - the case below holds that.
    const client = clientOf([{ amountMinor: 5000, shopId: SHOP }], SHOP);
    await sumCountedTowardCaps({ shopId: SHOP_ID, methodIdentifierHash: HASH }, new Date(), client as any);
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
    await expect(sumCountedTowardCaps({ shopId: SHOP_ID, methodIdentifierHash: HASH }, new Date(), client as any)).resolves.toBe(5000);
    await expect(sumCountedTowardCaps({ shopId: capShopIdOf({ id: other }), methodIdentifierHash: HASH }, new Date(), client as any)).resolves.toBe(7000);
    // And the query asked for the shop rather than filtering afterwards.
    expect((client.withdrawal_requests.findMany as jest.Mock).mock.calls[0][0].where.shopId).toBe(SHOP);
  });

  it("refuses, at the type, a call site that swaps the two identifiers", async () => {
    // The guard is the brand, so this case is a `@ts-expect-error`: widen either field back to
    // `string` and the directive goes unused, which reds the spec typecheck with TS2578. The runtime
    // half is here so the cost is a case rather than a sentence - with the two swapped, the hash is
    // what the query asks the database for in the shop slot, and a shop that is not a shop matches
    // no row.
    const client = clientOf([{ amountMinor: 5000, shopId: SHOP }], SHOP);
    // @ts-expect-error the shop slot takes CapShopId and the hash slot CapMethodIdentifierHash
    await sumCountedTowardCaps({ shopId: HASH, methodIdentifierHash: SHOP_ID }, new Date(), client as any);

    const where = (client.withdrawal_requests.findMany as jest.Mock).mock.calls[0][0].where;
    expect(where.shopId).toBe("hash");
    expect(where.shopId).not.toBe(SHOP);
  });

  it("refuses, at the type, a hash minted as a shop id", () => {
    // The reviewer's reproduction: a caller who deliberately brands a destination hash as a shop id.
    // The shop mint takes a shop-shaped value - `{ id }`, what the query returns - so a hash string has
    // no way in. This case does not run a sum: it exists for the directive, which goes unused the
    // moment the shop mint widens back to a string, and that is a red spec typecheck rather than a
    // review note. A caller can still write `capShopIdOf({ id: <hash> })`, and the brand does not
    // claim otherwise: that is an object saying it is a shop row, not a string cast.
    // @ts-expect-error a destination hash is a string, and the shop mint takes a shop-shaped value
    const minted = () => capShopIdOf(String({ identifierHash: "hash" }.identifierHash));

    expect(minted).toBeInstanceOf(Function);
  });
});
