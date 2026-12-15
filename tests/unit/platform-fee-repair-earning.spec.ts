// The fee repair records both sides of the number it repairs (row 1073).
//
// The fee alone is half a two-sided figure: the seller's earning is written by the ledger, and
// nothing in this repair used to call it. So the fee landed, the earning did not, and the order
// read settled with nobody paid. The old answer was to refuse the rows the sweep's window could
// not reach; the answer now is to call the ledger for the row and finish it.
import { feeRepairRefusal, feeRepairSummaryLine, splitFeeRepairWrites } from "../../apps/order-service/src/utils/platform-fee-repair-filters";
import { classifyFeeRepair, repairFeeShare } from "../../apps/order-service/src/utils/platform-fee-repair-write";

const NOW = new Date("2026-12-15T10:00:00Z");

describe("the fee repair earns the row it repairs", () => {
  it("does not count a waiting row as an earning in the summary", () => {
    // The reviewer's catch: `earned` counted every row whose fee landed, so a run repairing ten
    // undelivered orphans printed "rows written 10, earnings written 10" while every per-row line
    // in the same output said "no earning yet" and the ledger held nothing new. The summary is a
    // function so this can be asserted instead of eyeballed.
    const line = feeRepairSummaryLine({
      repairable: 1,
      unrepairable: 0,
      written: 1,
      earned: 0,
      alreadyEarned: 0,
      waitingForDelivery: 1,
      nothingToEarn: 0,
      declined: 0,
      unpriced: 0,
      apply: true,
    });
    expect(line).toContain("rows written 1");
    expect(line).toContain("earnings written 0");
    expect(line).toContain("waiting for delivery 1");
    expect(line).toContain("fees without an earning 0");
    // And the four outcomes still add up to what was written, so a real miss is visible.
    const withMiss = feeRepairSummaryLine({
      repairable: 2,
      unrepairable: 0,
      written: 2,
      earned: 1,
      alreadyEarned: 0,
      waitingForDelivery: 0,
      nothingToEarn: 0,
      declined: 0,
      unpriced: 0,
      apply: true,
    });
    expect(withMiss).toContain("fees without an earning 1");
  });

  it("no longer refuses a card order delivered outside the sweep's 30-day window", () => {
    // 60 days before NOW, so the old refusal answered with a reason and the row was declined
    // with its fee unrecorded. The ledger can earn it now, so the row is repairable.
    const row = { id: "o1", status: "Paid", deliveryStatus: "Delivered", deliveredAt: "2026-10-16T10:00:00Z" };
    expect(feeRepairRefusal(row, "platform", NOW)).toBeNull();
    const split = splitFeeRepairWrites({ shares: [{ id: "o1", feeMinor: 500 }], fundsHeldBy: "platform", rows: [row], now: NOW });
    expect(split.declined).toEqual([]);
    expect(split.writes).toEqual([{ id: "o1", feeMinor: 500 }]);
  });

  it("still refuses a delivered row with no delivery date, which the ledger cannot date", () => {
    const row = { id: "o2", status: "Paid", deliveryStatus: "Delivered", deliveredAt: null };
    expect(String(feeRepairRefusal(row, "platform", NOW))).toContain("no delivery date");
  });

  it("writes the fee and then the earning, in that order, through the guarded write", async () => {
    const calls: string[] = [];
    let seenWhere: unknown = null;
    const client = {
      orders: {
        updateMany: jest.fn(async (args: { where: unknown }) => {
          seenWhere = args.where;
          calls.push("fee");
          return { count: 1 };
        }),
      },
    };
    const result = await repairFeeShare({
      orderId: "o1",
      feeMinor: 500,
      fundsHeldBy: "platform",
      client,
      now: NOW,
      sync: async (orderId: string) => {
        calls.push(`sync:${orderId}`);
        return { written: ["order:o1:earning"] };
      },
    });
    expect(result.feeWritten).toBe(true);
    expect(result.earning?.written).toEqual(["order:o1:earning"]);
    // The ledger is called after the fee is on the row, because that is what it prices from.
    expect(calls).toEqual(["fee", "sync:o1"]);
    // And the fee write keeps its guard: still unmarked, still zero.
    const where = JSON.stringify(seenWhere);
    expect(where).toContain("platformFeeRecordedAt");
    expect(where).toContain("platformFeeMinor");
  });

  it("writes nothing on a second pass, so the run cannot double an earning or a fee", async () => {
    // A row the first pass repaired no longer matches "still unmarked, still zero", so the
    // second run never reaches the ledger. This is the idempotency the earning write also has
    // on its own key; the repair does not need to add a second guard, it needs to be proved.
    const sync = jest.fn(async () => ({ written: ["order:o1:earning"] }));
    const client = { orders: { updateMany: jest.fn(async () => ({ count: 0 })) } };
    const result = await repairFeeShare({ orderId: "o1", feeMinor: 500, fundsHeldBy: "platform", client, now: NOW, sync });
    expect(result.feeWritten).toBe(false);
    expect(result.earning).toBeNull();
    expect(sync).not.toHaveBeenCalled();
  });

  it("counts a destination charge as complete, not as a missing earning", () => {
    // The ledger writes nothing for a row the seller was paid for at capture, and an empty
    // `written` is not a miss. Reporting it as one made every run touching a destination charge
    // exit 2 with a blank reason, which teaches an operator to ignore the exit code.
    const outcome = classifyFeeRepair({
      fundsHeldBy: "seller",
      earning: { written: [], skipped: "" },
      earningAlreadyHeld: false,
    });
    expect(outcome).toEqual({ outcome: "nothing-to-earn", reason: null });
  });

  it("reports an undelivered row as waiting for its delivery transition, not as a miss", () => {
    // The candidates this repair reads have no delivery arm, so an order not delivered yet is
    // repairable: it earns at its delivery transition. The ledger is right to write nothing, and
    // reporting that as "settled with nobody paid" was wrong in both directions.
    const outcome = classifyFeeRepair({
      fundsHeldBy: "platform",
      earning: { written: [], skipped: "", earningWhy: "not-delivered-yet" },
      earningAlreadyHeld: false,
    });
    expect(outcome).toEqual({ outcome: "waiting-for-delivery", reason: null });
  });

  it("reports an undelivered platform share as waiting, from the row alone, and writes its fee", async () => {
    // The repair exists to fee a row ahead of delivery, so this is the arm that matters most: the
    // ledger writes nothing because the row has not earned yet, and that is a wait, not a miss.
    // The classification answers from the row's own delivery state, so it does not depend on the
    // ledger having been asked for a reason.
    const client = {
      orders: { updateMany: jest.fn(async () => ({ count: 1 })) },
      ledger_entries: { findFirst: jest.fn(async () => null) },
    };
    const repaired = await repairFeeShare({
      orderId: "o9",
      feeMinor: 0,
      fundsHeldBy: "platform",
      client,
      now: NOW,
      sync: async () => ({ written: [], skipped: "" }),
    });
    expect(repaired.feeWritten).toBe(true);
    const outcome = classifyFeeRepair({
      fundsHeldBy: "platform",
      status: "Paid",
      deliveryStatus: "Processing",
      earning: repaired.earning,
      earningAlreadyHeld: repaired.earningAlreadyHeld,
    });
    expect(outcome).toEqual({ outcome: "waiting-for-delivery", reason: null });
    // And the same row once it is delivered is a miss, so the arm is not a blanket excuse.
    expect(
      classifyFeeRepair({
        fundsHeldBy: "platform",
        status: "Paid",
        deliveryStatus: "Delivered",
        earning: { written: [], skipped: "" },
        earningAlreadyHeld: false,
      }).outcome,
    ).toBe("missing");
  });

  it("counts a row whose earning the ledger already holds as complete", () => {
    const outcome = classifyFeeRepair({
      fundsHeldBy: "platform",
      earning: { written: [], skipped: "" },
      earningAlreadyHeld: true,
    });
    expect(outcome).toEqual({ outcome: "already-earned", reason: null });
  });

  it("names a real miss, and never prints an empty reason", () => {
    const noShop = classifyFeeRepair({
      fundsHeldBy: "platform",
      earning: { written: [], skipped: "order-has-no-shop" },
      earningAlreadyHeld: false,
    });
    expect(noShop).toEqual({ outcome: "missing", reason: "order-has-no-shop" });
    // A platform row with nothing written and no reason is still a miss, and it has to say
    // something rather than nothing.
    const blank = classifyFeeRepair({
      fundsHeldBy: "platform",
      earning: { written: [], skipped: "" },
      earningAlreadyHeld: false,
    });
    expect(blank.outcome).toBe("missing");
    expect(blank.reason).toBeTruthy();
    // And a dropped movement is a miss whatever else is in the answer.
    expect(classifyFeeRepair({ fundsHeldBy: "platform", earning: { written: [], dropped: { why: "x" } }, earningAlreadyHeld: true }).outcome).toBe("missing");
  });

  it("reports the fee-without-earning shape rather than claiming success", async () => {
    // The ledger wrote nothing for a row whose fee landed. The caller has to be able to name
    // it, so the answer carries the ledger's own reason instead of a boolean.
    const client = { orders: { updateMany: jest.fn(async () => ({ count: 1 })) } };
    const result = await repairFeeShare({
      orderId: "o3",
      feeMinor: 500,
      fundsHeldBy: "platform",
      client,
      now: NOW,
      sync: async () => ({ written: [], skipped: "order-has-no-shop" }),
    });
    expect(result.feeWritten).toBe(true);
    expect(result.earning?.written).toEqual([]);
    expect(result.earning?.skipped).toBe("order-has-no-shop");
  });
});
