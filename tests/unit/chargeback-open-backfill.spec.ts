// The dispute-opening backfill decides one thing: which disputes need an opening written on
// their order's log. Every case here is about that decision and nothing else, because the
// write itself is `recordOrderEventIn` - the writer the webhook already uses - and the key it
// writes under is what makes the second run a no-op.
//
// The two halves that a backfill case usually misses are both here: a row that must be
// planned (the repair), and rows that must not be (the event already on the log, an order
// that records no dispute, a soft-deleted order, a dispute whose order row is gone).

import {
  openEventKey,
  openDiscriminator,
  carriesDisputeState,
  planChargebackOpens,
} from "../../scripts/lib/chargeback-open-backfill";
import { orderEventKey } from "../../apps/order-service/src/utils/order-events";

const OPENED_AT = new Date("2025-11-02T10:00:00.000Z");

const dispute = (overrides = {}) => ({
  orderId: "order-1",
  disputeId: "dp-1",
  state: "open",
  openedAt: OPENED_AT,
  providerAmountMinor: 5000,
  ...overrides,
});

const order = (overrides = {}) => ({
  id: "order-1",
  refundStatus: "disputed",
  chargebackLostAt: null,
  deletedAt: null,
  ...overrides,
});

const plan = ({ disputes = [dispute()], orders = [order()], existingKeys = new Set<string>() } = {}) =>
  planChargebackOpens({
    disputes,
    orders: new Map(orders.map((row) => [row.id, row])),
    existingKeys,
  });

describe("the key the backfill writes under", () => {
  it("is the key the webhook writes, spelled by the writer itself", () => {
    const spelled = openEventKey({ orderId: "order-9", disputeId: "dp-9" });
    const writer = orderEventKey({
      kind: "chargeback_opened",
      orderId: "order-9",
      discriminator: "dispute:dp-9",
    });
    expect(spelled).toBe(writer);
    expect(spelled).toBe("chargeback_opened:order-9:dispute:dp-9");
  });

  it("keys the dispute, not the order, so two disputes on one payment are two rows", () => {
    expect(openEventKey({ orderId: "order-1", disputeId: "a" })).not.toBe(
      openEventKey({ orderId: "order-1", disputeId: "b" }),
    );
  });
});

describe("which disputes are planned", () => {
  it("plans a dispute whose order carries the disputed status and has no opening", () => {
    const { planned, alreadyOpen } = plan();
    expect(alreadyOpen).toEqual([]);
    expect(planned).toHaveLength(1);
    expect(planned[0]).toMatchObject({
      orderId: "order-1",
      disputeId: "dp-1",
      state: "open",
      key: "chargeback_opened:order-1:dispute:dp-1",
      at: OPENED_AT,
      amountMinor: 5000,
    });
  });

  it("plans a lost dispute whose order carries the loss stamp alone", () => {
    const { planned } = plan({
      disputes: [dispute({ state: "lost" })],
      orders: [order({ refundStatus: null, chargebackLostAt: new Date("2025-12-01T00:00:00.000Z") })],
    });
    expect(planned).toHaveLength(1);
    expect(planned[0].state).toBe("lost");
  });

  it("carries the dispute's own clock, not the run's", () => {
    const { planned } = plan();
    expect(planned[0].at).toEqual(OPENED_AT);
  });

  it("keeps an absent provider amount absent rather than writing zero", () => {
    const { planned } = plan({ disputes: [dispute({ providerAmountMinor: null })] });
    expect(planned[0].amountMinor).toBeNull();
  });
});

describe("which disputes are left alone", () => {
  it("leaves a dispute whose opening is already on the log", () => {
    const existingKeys = new Set(["chargeback_opened:order-1:dispute:dp-1"]);
    const { planned, alreadyOpen } = plan({ existingKeys });
    expect(planned).toEqual([]);
    expect(alreadyOpen).toHaveLength(1);
  });

  it("leaves an order that records no dispute at all, rather than writing a fact the columns deny", () => {
    const { planned, columnsSilent } = plan({
      orders: [order({ refundStatus: "refunded", chargebackLostAt: null })],
    });
    expect(planned).toEqual([]);
    expect(columnsSilent).toHaveLength(1);
  });

  it("leaves a soft-deleted order, because the queue that reads these rows never shows it", () => {
    const { planned, deletedOrder } = plan({ orders: [order({ deletedAt: new Date() })] });
    expect(planned).toEqual([]);
    expect(deletedOrder).toHaveLength(1);
  });

  it("leaves a dispute whose order row is gone", () => {
    const { planned, noOrder } = plan({ orders: [] });
    expect(planned).toEqual([]);
    expect(noOrder).toHaveLength(1);
  });
});

describe("running it twice", () => {
  it("plans nothing the second time, because the first plan's keys are on the log", () => {
    const first = plan({
      disputes: [dispute(), dispute({ disputeId: "dp-2", state: "won" })],
    });
    expect(first.planned).toHaveLength(2);

    const second = plan({
      disputes: [dispute(), dispute({ disputeId: "dp-2", state: "won" })],
      existingKeys: new Set(first.planned.map((row) => row.key)),
    });
    expect(second.planned).toEqual([]);
    expect(second.alreadyOpen).toHaveLength(2);
  });
});

describe("the report the run prints", () => {
  it("counts the planned rows by the state the dispute row carries", () => {
    const { byState } = plan({
      disputes: [
        dispute({ disputeId: "a", state: "open" }),
        dispute({ disputeId: "b", state: "open" }),
        dispute({ disputeId: "c", state: "lost" }),
        dispute({ disputeId: "d", state: "won" }),
      ],
    });
    expect(byState).toEqual({ open: 2, lost: 1, won: 1 });
  });

  it("names a row with no state rather than counting it as an empty string", () => {
    const { byState } = plan({ disputes: [dispute({ state: null })] });
    expect(byState).toEqual({ "(none)": 1 });
  });
});

describe("the predicate the plan turns on", () => {
  it("is the disputed status or the loss stamp, and nothing else", () => {
    // Full rows rather than the two fields alone: the predicate takes an OrderRow, and a partial
    // literal is a row that does not exist - the type-check job refuses it even though jest strips
    // the types and the case would pass.
    expect(carriesDisputeState(order({ refundStatus: "disputed" }))).toBe(true);
    expect(carriesDisputeState(order({ refundStatus: null, chargebackLostAt: OPENED_AT }))).toBe(true);
    expect(carriesDisputeState(order({ refundStatus: "manual", chargebackLostAt: null }))).toBe(false);
    expect(carriesDisputeState(order({ refundStatus: null, chargebackLostAt: null }))).toBe(false);
    expect(carriesDisputeState(null)).toBe(false);
  });

  it("names the discriminator the webhook writes", () => {
    expect(openDiscriminator("dp-1")).toBe("dispute:dp-1");
  });
});
