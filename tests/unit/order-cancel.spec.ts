// The cancellation body both callers run, tested for the one thing that differs between them: whether
// the order's units and coupon use were ever committed. A pending_payment order holds a reservation
// and a claim, so restocking it adds units nobody sold; a Paid order's units are committed, so
// skipping the restock strands them.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import { cancelOrderClaim } from "../../apps/order-service/src/utils/order-cancel";

type Call = { model: string; op: string; args: any };

const fakeTx = (options: { redemptions?: any[] } = {}) => {
  const calls: Call[] = [];
  const record = (model: string, op: string, args: any) => {
    calls.push({ model, op, args });
  };
  const tx = {
    order_events: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    orders: {
      // The cancellation prices its cap against the settled marker, so it reads the
      // marker in the same transaction (row 1300).
      findUnique: async (args: any) => {
        record("orders", "findUnique", args);
        return { refundSettledMinor: 0 };
      },
      updateMany: async (args: any) => {
        record("orders", "updateMany", args);
        return { count: 1 };
      },
    },
    products: {
      updateMany: async (args: any) => {
        record("products", "updateMany", args);
        return { count: 1 };
      },
    },
    coupon_redemptions: {
      findMany: async (args: any) => {
        record("coupon_redemptions", "findMany", args);
        return options.redemptions ?? [];
      },
      deleteMany: async (args: any) => {
        record("coupon_redemptions", "deleteMany", args);
        return { count: 1 };
      },
    },
    coupon_user_usage: {
      updateMany: async (args: any) => {
        record("coupon_user_usage", "updateMany", args);
        return { count: 1 };
      },
    },
    discount_codes: {
      updateMany: async (args: any) => {
        record("discount_codes", "updateMany", args);
        return { count: 1 };
      },
    },
  };
  return { tx, calls };
};

const ITEMS = [{ productId: "p1", quantity: 2 }];

describe("cancelOrderClaim", () => {
  it("restocks and releases the redemption for an order whose completion ran", async () => {
    const { tx, calls } = fakeTx({ redemptions: [{ id: "r1", couponId: "c1", createdAt: new Date() }] });
    const order = { id: "o1", status: "Paid", stateVersion: 1, couponCode: "CODE", userId: "u1", total: 450 };

    const result = await cancelOrderClaim(tx, order, ITEMS, { unitsAlreadyReturned: false });

    expect(result).not.toBe(false);
    expect(calls.filter((c) => c.model === "products")).toHaveLength(1);
    expect(calls.find((c) => c.model === "coupon_redemptions" && c.op === "findMany")).toBeTruthy();
    expect(calls.find((c) => c.model === "coupon_redemptions" && c.op === "deleteMany")).toBeTruthy();
    const write = calls.find((c) => c.model === "orders" && c.op === "updateMany")!.args.data;
    expect(write).toMatchObject({ status: "Cancelled", deliveryStatus: "Cancelled", refundStatus: "pending" });
    // The cap carries the marker it was measured from, so the reader prices it against
    // this obligation rather than against the order's whole history (row 1300).
    expect(write).toHaveProperty("refundSettledBaseMinor", 0);
  });

  it("restocks nothing and touches no redemption for an order that never completed", async () => {
    const { tx, calls } = fakeTx({ redemptions: [{ id: "r1", couponId: "c1", createdAt: new Date() }] });
    const order = { id: "o1", status: "pending_payment", stateVersion: 1, couponCode: "CODE", userId: "u1", total: 450 };

    const result = await cancelOrderClaim(tx, order, ITEMS, { unitsAlreadyReturned: true });

    expect(result).not.toBe(false);
    const write = calls.find((c) => c.model === "orders")!.args.data;
    expect(write).toMatchObject({ status: "Cancelled", deliveryStatus: "Cancelled" });
    expect(write).not.toHaveProperty("refundStatus");
    expect(calls.filter((c) => c.model === "products")).toHaveLength(0);
    expect(calls.filter((c) => c.model === "coupon_redemptions")).toHaveLength(0);
    expect(calls.filter((c) => c.model === "discount_codes")).toHaveLength(0);
  });

  it("releases the redemption on the code alone, as the route always did", async () => {
    // An order row with no buyer on it still names the coupon: the row written for this order is this
    // order's to give back. The allowance below is per buyer and simply does nothing without one.
    const { tx, calls } = fakeTx({ redemptions: [{ id: "r1", couponId: "c1", createdAt: new Date() }] });
    const order = { id: "o1", status: "Paid", stateVersion: 1, couponCode: "CODE", total: 450 };

    await cancelOrderClaim(tx, order, ITEMS, { unitsAlreadyReturned: false });

    const read = calls.find((c) => c.model === "coupon_redemptions" && c.op === "findMany")!;
    // The buyer is not part of the filter: an order row without one must still release its rows.
    expect(read.args.where).not.toHaveProperty("userId");
    expect(calls.find((c) => c.model === "coupon_redemptions" && c.op === "deleteMany")).toBeTruthy();
    expect(calls.find((c) => c.model === "coupon_user_usage")).toBeUndefined();
  });

  it("answers false when the claim lost, before any of the giving back", async () => {
    const { tx, calls } = fakeTx();
    tx.orders.updateMany = async () => ({ count: 0 });
    const order = { id: "o1", status: "Paid", stateVersion: 1, total: 450 };

    const result = await cancelOrderClaim(tx, order, ITEMS, { unitsAlreadyReturned: false });

    expect(result).toBe(false);
    expect(calls.filter((c) => c.model === "products")).toHaveLength(0);
  });
});
