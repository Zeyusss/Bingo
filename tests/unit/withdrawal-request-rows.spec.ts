// The two shapes the withdrawal request reads have to keep, and the one they must never answer.
//
// `withdrawal_requests.shopId` is `@db.ObjectId` and live rows hold the plain string too, so both
// reads go through a raw pipeline with `orderIdEitherType`. The integration case beside this one
// measures that against a real server; these cases pin the parts a mock can see: the match asks for
// both forms, the amount is passed through unread rather than turned into a zero, and a reply that
// is not a list of rows is a throw instead of an empty answer.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import { pendingRequestRowsFor, requestHistoryFor, rivalRequestFor } from "../../apps/order-service/src/utils/withdrawal-request-rows";
// The reader the commit cap refuses a row through, imported from where it is exported: it lives in
// the ledger rules, not in the writer that uses it.
import { rowAmountMinor, WalletFiguresUnreadable } from "@packages/utils/seller-ledger";

const clientOf = (reply: unknown) => ({
  withdrawal_requests: { aggregateRaw: jest.fn(async () => reply) },
});

describe("the pending rows a shop has already asked for", () => {
  it("asks for both id forms on the shop, and for the states the caps count", async () => {
    const client = clientOf([]);
    await pendingRequestRowsFor(client, "shop-1", ["pending", "approved"]);

    expect(((client.withdrawal_requests.aggregateRaw.mock.calls[0] as any[])[0] as any).pipeline[0]).toEqual({
      $match: {
        shopId: { $in: [{ $oid: "shop-1" }, "shop-1"] },
        status: { $in: ["pending", "approved"] },
      },
    });
  });

  it("passes the amount through unread, so a row without one still refuses", async () => {
    // The commit cap is enforced on this sum, and `rowAmountMinor` is what refuses a row whose
    // amount was not read. A helper that answered 0 here would remove that refusal silently.
    const client = clientOf([{ _id: { $oid: "wd-1" }, status: "pending" }]);
    const rows = await pendingRequestRowsFor(client, "shop-1", ["pending"]);

    expect(rows[0].amountMinor).toBeUndefined();
    // The refusal itself, not "something threw". Asserting only that would have passed on a
    // TypeError, and did: this spec first imported `rowAmountMinor` from the writer, which
    // declares it and does not export it, so the binding was undefined and the case proved
    // nothing about the refusal. The class and the diagnostic sentence are both asserted, so
    // the case fails if the refusal goes away rather than if the import does.
    let refusal: WalletFiguresUnreadable | null = null;
    try {
      rowAmountMinor(rows[0].amountMinor, "pendingMinorFor");
    } catch (error) {
      refusal = error as WalletFiguresUnreadable;
    }
    expect(refusal).toBeInstanceOf(WalletFiguresUnreadable);
    expect(refusal?.detail).toBe(
      "pendingMinorFor: a row's amountMinor was not read, so the total that row belongs to cannot be priced",
    );
    expect(refusal?.message).toMatch(/Part of your balance could not be read/);
    // And the value it refuses is the value the row carried: a numeric string is read, which is
    // the other half of passing it through unread.
    expect(rowAmountMinor("1500", "pendingMinorFor")).toBe(1500);
  });

  it("throws rather than answering no requests when the reply is not a list", async () => {
    // An empty list is a figure here: it says the shop has asked for nothing, which is money the
    // wallet would then offer. A reply this reader cannot read is a failed read.
    await expect(pendingRequestRowsFor(clientOf(undefined), "shop-1", ["pending"])).rejects.toThrow(
      /not a list of rows/,
    );
  });
});

describe("the rival request carrying the rail's reference", () => {
  it("matches the shop in both forms and excludes the request being paid by its own id", async () => {
    const client = clientOf([
      { _id: { $oid: "wd-mine" }, payoutAt: { $date: "2026-12-08T09:00:00.000Z" } },
      { _id: { $oid: "wd-other" }, payoutAt: null },
    ]);

    await expect(rivalRequestFor(client, "shop-1", "PMB-1", "wd-mine")).resolves.toEqual({
      id: "wd-other",
      payoutAt: null,
    });
    expect(((client.withdrawal_requests.aggregateRaw.mock.calls[0] as any[])[0] as any).pipeline[0]).toEqual({
      $match: { shopId: { $in: [{ $oid: "shop-1" }, "shop-1"] }, payoutReference: "PMB-1" },
    });
  });

  it("answers nothing when the only row carrying the reference is the request being paid", async () => {
    // Otherwise the request would be its own rival and every payout would be refused.
    const client = clientOf([{ _id: { $oid: "wd-mine" }, payoutAt: null }]);
    await expect(rivalRequestFor(client, "shop-1", "PMB-1", "wd-mine")).resolves.toBeNull();
  });
});

describe("the seller's own history", () => {
  it("reads the shop's rows newest first, in both forms, and names each row by its id", async () => {
    const client = clientOf([{ _id: { $oid: "wd-1" }, amountMinor: 1000 }]);
    const rows = await requestHistoryFor(client, "shop-1", 50);

    expect(rows[0].id).toBe("wd-1");
    const pipeline = ((client.withdrawal_requests.aggregateRaw.mock.calls[0] as any[])[0] as any).pipeline;
    expect(pipeline.slice(0, 3)).toEqual([
      { $match: { shopId: { $in: [{ $oid: "shop-1" }, "shop-1"] } } },
      { $sort: { requestedAt: -1 } },
      { $limit: 50 },
    ]);
    // The fields the history screen prints, named rather than left to the driver: a read that
    // decodes the whole document throws on this one the day a Json or Bytes column joins the
    // model, and this read is the seller's own record of what they asked for.
    expect(Object.keys(pipeline[3].$project).sort()).toEqual(
      [
        "_id",
        "amountMinor",
        "currency",
        "decisionNote",
        "decidedAt",
        "methodMasked",
        "methodType",
        "payRefusedAt",
        "payRefusedAvailableMinor",
        "payRefusedSettledMinor",
        "payoutReference",
        "requestedAt",
        "settledAt",
        "settledMinor",
        "settlementExpectation",
        "status",
      ].sort(),
    );
  });
});
