// A paid order whose last refund attempt failed could not be cancelled (row 1462).
//
// Measured at master f4e779d: the door refused from `refundStateRefusesCancel`, which answered
// "refuses" for any status that was set, and the claim carried `unset("refundStatus")`, which
// matches null and absent only. So a row carrying `failed` - the record of an attempt the provider
// answered no to, or one that was never sent, in both cases money that never moved - was refused
// by the read and would have been refused again by the write. On a cash launch that is a buyer
// waiting on an order the operator cannot close.
//
// What the two readers ask now: a refund state that could still move money, or one that already
// did, refuses; `failed` does not, because the cancellation's own write replaces it with "pending"
// and queues the refund the attempt left owing. The clause matcher below is Mongo's semantics for
// the two shapes the filter is built from, so the cases match documents rather than compare JSON.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn().mockResolvedValue([]) },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },
  },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import { asTransactionHandle, asTransactionClient } from "../helpers/interactive-transaction-fixture";
import { cancelOrderClaim, cancelSafetyArms } from "../../apps/order-service/src/utils/order-cancel";
import { unset } from "../../packages/libs/mongo/unset";
import {
  refundStateAllowsCancelWhere,
  refundStateRefusesCancel,
} from "../../packages/utils/cancel-refusal";

const matchesWhere = (where: any, doc: Record<string, any>): boolean => {
  for (const [key, value] of Object.entries(where)) {
    if (key === "AND") {
      if (!(value as any[]).every((clause) => matchesWhere(clause, doc))) return false;
      continue;
    }
    if (key === "OR") {
      if (!(value as any[]).some((clause) => matchesWhere(clause, doc))) return false;
      continue;
    }
    if (value === null) {
      if (doc[key] !== null) return false;
      continue;
    }
    if (value && typeof value === "object" && "isSet" in (value as any)) {
      const isSet = doc[key] !== undefined && doc[key] !== null;
      if ((value as any).isSet !== isSet) return false;
      continue;
    }
    if (doc[key] !== value) return false;
  }
  return true;
};

// The row the register describes: Paid, a refund that was attempted and failed, nothing else
// decided on it.
const failedRow = {
  id: "order-1462",
  status: "Paid",
  stateVersion: 1,
  deliveryStatus: "Ordered",
  refundStatus: "failed",
  refundedMinor: 0,
  refundSettledMinor: 0,
  total: 300,
  paymentMethod: "Card",
};

const claimWith = async (row: Record<string, any>) => {
  const calls: any[] = [];
  const tx = asTransactionClient(asTransactionHandle({
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble({ [String(row.id)]: 1 }),
    order_events: {
      findMany: jest.fn(async () => []),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    orders: {
      updateMany: async (args: any) => {
        calls.push(args);
        return { count: 1 };
      },
      findUnique: jest.fn(async () => ({ stateVersion: 1 })),
    },
    order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn().mockResolvedValue([]) },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },
  }));
  const result = await cancelOrderClaim(tx, row as any, [], { unitsAlreadyReturned: true } as any);
  return { result, where: calls[0]?.where, data: calls[0]?.data };
};

describe("the cancellation's refund-state rule", () => {
  it("admits a failed attempt, which produced no money", () => {
    expect(refundStateRefusesCancel("failed")).toBe(false);
    expect(matchesWhere(refundStateAllowsCancelWhere(), { refundStatus: "failed" })).toBe(true);
  });

  it("still refuses every state that could move money or already did", () => {
    for (const state of ["pending", "manual", "manual_pending", "manual_settled", "unverified", "disputed", "refunded"]) {
      expect(refundStateRefusesCancel(state)).toBe(true);
      expect(matchesWhere(refundStateAllowsCancelWhere(), { refundStatus: state })).toBe(false);
    }
  });

  it("refuses a state nobody has described yet, in both readers", () => {
    // The list is of the states that produced nothing, so an unknown one refuses until someone
    // says it is safe - the direction this question has to fail in.
    expect(refundStateRefusesCancel("something_new")).toBe(true);
    expect(matchesWhere(refundStateAllowsCancelWhere(), { refundStatus: "something_new" })).toBe(false);
  });

  it("admits an absent status, which is what it always admitted", () => {
    expect(refundStateRefusesCancel(null)).toBe(false);
    expect(refundStateRefusesCancel(undefined)).toBe(false);
    expect(matchesWhere(refundStateAllowsCancelWhere(), {})).toBe(true);
    expect(matchesWhere(refundStateAllowsCancelWhere(), { refundStatus: null })).toBe(true);
  });

  it("does not match a failed row through the old arm, which is the defect", () => {
    // Without the fix the claim's arm was this, and a failed row matched neither branch: the
    // cancellation was refused with nothing said. Keeping the comparison here is what makes the
    // cases above a regression test rather than a description.
    expect(matchesWhere(unset("refundStatus"), { refundStatus: "failed" })).toBe(false);
  });
});

describe("the cancellation claim on a paid order whose refund attempt failed", () => {
  it("claims the row and queues the refund the attempt left owing", async () => {
    const { result, where, data } = await claimWith(failedRow);

    expect(result).not.toBe(false);
    expect(where.id).toBe(failedRow.id);
    expect(where.status).toBe("Paid");
    // The whole filter matches the row as Mongo would read it.
    expect(matchesWhere(where, failedRow)).toBe(true);
    expect(data.status).toBe("Cancelled");
    expect(data.refundStatus).toBe("pending");
    expect(data.refundOwedMinor).toBe(30_000);
  });

  it("still refuses the same row while a refund is in the refund path", async () => {
    const { where } = await claimWith({ ...failedRow, refundStatus: "pending" });
    expect(matchesWhere(where, { ...failedRow, refundStatus: "pending" })).toBe(false);
  });

  it("keeps the arms shared by every door, not only this one", () => {
    // The webhook and the expiry decision call the same function; a fix in the route alone would
    // leave those doors refusing the row.
    expect(cancelSafetyArms(failedRow as any)).toContainEqual(refundStateAllowsCancelWhere());
  });
});
