import { asTransactionHandle, asTransactionClient } from "../helpers/interactive-transaction-fixture";

// The cancel loss arm is the close row 4,439 measured, and no case reached it.
//
// `cancelOrderClaim` serves four doors - the buyer's route, the admin's route, the dispute decision
// and the expiry decision - and on a paid order whose chargeback was lost it takes the arm that owes
// nothing: the bank already took the payment back, so the cancellation prices no refund. That arm
// used to null `refundStatus` unconditionally, which is the write that erased a refund the row's own
// figure records. The buyer's door refuses such an order before it gets here ("This order already has
// a refund on it, so it cannot be cancelled here"), which is why a route-level case could never see
// this arm; the admin's door and the expiry decision reach it. So the case is on the claim, at the
// level every door passes through.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {
  order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn().mockResolvedValue([]) },
  ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },
} }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import { cancelOrderClaim } from "../../apps/order-service/src/utils/order-cancel";

// A paid card order the bank took back, whose refund the provider never wrote back - the row the
// defect was measured on. `chargebackLostAt` is what makes `pricesARefund` false and sends the claim
// down the loss arm.
const lostChargebackOrder = (overrides: Record<string, any> = {}) => ({
  id: "order-1",
  status: "Paid",
  stateVersion: 1,
  deliveryStatus: "Ordered",
  paymentMethod: "Card",
  total: 50000,
  refundedMinor: 12000,
  refundSettledMinor: 12000,
  chargebackLostAt: new Date("2026-12-20T10:00:00.000Z"),
  chargebackLostMinor: 50000,
  ...overrides,
});

const claimWith = async (order: Record<string, any>) => {
  const calls: any[] = [];
  const tx = asTransactionClient(asTransactionHandle({
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble({ "order-1": 1 }),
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
    order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn(async () => []) },
    ledger_entries: { findFirst: jest.fn(async () => null) },
  }));
  const result = await cancelOrderClaim(tx, order as any, [], { unitsAlreadyReturned: true } as any);
  return { result, data: calls[0]?.data, where: calls[0]?.where };
};

describe("the cancellation's loss arm", () => {
  it("keeps a refund the row records, and says on the row that the provider reported none", async () => {
    const { result, data } = await claimWith(lostChargebackOrder());

    expect(result).toBeTruthy();
    expect(data.status).toBe("Cancelled");
    // The refund stays priced: `netRevenueOf` subtracts it only while the status says so, or while
    // the settled marker is set, so nulling either here is what credited the seller twice.
    expect(data.refundStatus).toBe("refunded");
    expect(data.refundSettledMinor).toBe(12000);
    // The marker the reader needs: the provider answered "none" on a row whose own figure says the
    // money went back, and that disagreement used to live in the log alone.
    expect(data.refundProviderSaidNoneAt).toBeInstanceOf(Date);
    // The loss arm still owes nothing, and still clears the two columns every close clears.
    expect(data.refundOwedMinor).toBeNull();
    expect(data.refundSettledBaseMinor).toBeNull();
    expect(String(data.refundNote ?? "").length).toBeGreaterThan(0);
  });

  it("fills the settled figure from the row when nothing has recorded one", async () => {
    // The marker column empty is the ordinary shape for a refund a person recorded by hand: the
    // figure is real and nothing has said when it settled, so the close writes the figure it has.
    const { data } = await claimWith(lostChargebackOrder({ refundSettledMinor: null }));
    expect(data.refundStatus).toBe("refunded");
    expect(data.refundSettledMinor).toBe(12000);
  });

  it("clears the status exactly as before when the row records no refund", async () => {
    // The guard is on the figure, never on the path: a loss on an order that records nothing keeps
    // the plain clear this arm has always written, and gains no marker it has no reason to carry.
    const { data } = await claimWith(
      lostChargebackOrder({ refundedMinor: null, refundSettledMinor: null }),
    );
    expect(data.refundStatus).toBeNull();
    expect(data.refundSettledMinor).toBeUndefined();
    expect(data.refundProviderSaidNoneAt).toBeUndefined();
    expect(data.refundOwedMinor).toBeNull();
  });
});
