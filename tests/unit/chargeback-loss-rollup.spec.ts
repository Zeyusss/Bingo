// The loss columns are the roll-up of the disputes an order names, and this is the derivation.
//
// Row 2054: a second dispute on one payment used to clear the first loss with the same write that named
// itself, and the seller's revenue overstated by it. The columns are now a sum over `chargebackLossIds`,
// with each dispute's amount read from the ledger, where every lost dispute is already debited under its
// own key. These cases hold the three answers that make that safe to run inside a retried transaction.
import { chargebackDisputeKeyOf } from "@packages/utils/seller-ledger";
import { recomputeChargebackLoss } from "../../apps/order-service/src/utils/chargeback-loss-rollup";

const ORDER = "order-1";
const NOW = new Date("2026-12-16T00:00:00.000Z");

const client = (
  row: { chargebackLossIds?: string[] } | null,
  entries: Array<{ disputeId: string; amountMinor: number; direction?: string }>,
) => {
  const writes: Array<Record<string, unknown>> = [];
  return {
    writes,
    orders: {
      findUnique: async () => row,
      updateMany: async (args: { data: Record<string, unknown> }) => {
        writes.push(args.data);
        return { count: 1 };
      },
    },
    ledger_entries: {
      findMany: async (args: { where: { idempotencyKey: { in: string[] } } }) =>
        entries
          .map((entry) => ({
            idempotencyKey: chargebackDisputeKeyOf(ORDER, entry.disputeId),
            amountMinor: entry.amountMinor,
            direction: entry.direction ?? "debit",
          }))
          .filter((entry) => args.where.idempotencyKey.in.includes(entry.idempotencyKey)),
    },
  } as any;
};

it("writes the sum of the disputes the order names", async () => {
  const fake = client(
    { chargebackLossIds: ["dp_1", "dp_2"] },
    [
      { disputeId: "dp_1", amountMinor: 15000 },
      { disputeId: "dp_2", amountMinor: 25000 },
    ],
  );

  expect(await recomputeChargebackLoss(fake, { orderId: ORDER, ids: ["dp_1", "dp_2"], now: NOW })).toBe("written");
  expect(fake.writes).toEqual([{ chargebackLostMinor: 40000, chargebackLostAt: NOW }]);
});

it("counts a repeated id once, before the sum rather than after it", async () => {
  // A re-delivered event pushes the same id twice. The list is an identity set, so a repeat is the same
  // loss - summed after de-duplication, or a redelivery would double the figure it names.
  const fake = client(
    { chargebackLossIds: ["dp_1", "dp_1"] },
    [{ disputeId: "dp_1", amountMinor: 15000 }],
  );

  expect(await recomputeChargebackLoss(fake, { orderId: ORDER, ids: ["dp_1", "dp_1"], now: NOW })).toBe("written");
  expect(fake.writes).toEqual([{ chargebackLostMinor: 15000, chargebackLostAt: NOW }]);
});

it("leaves the columns alone when a named dispute has no ledger row", async () => {
  // A missing row is a write that has not landed, or a loss recorded before the ledger carried the
  // dispute's identity. It is not evidence that nothing was lost, so the figure stands rather than
  // dropping to the sum of whichever rows happened to be there.
  const fake = client(
    { chargebackLossIds: ["dp_1", "dp_2"] },
    [{ disputeId: "dp_1", amountMinor: 15000 }],
  );

  expect(await recomputeChargebackLoss(fake, { orderId: ORDER, ids: ["dp_1", "dp_2"], now: NOW })).toBe(
    "missing-ledger-row",
  );
  expect(fake.writes).toEqual([]);
});

it("leaves a figure with no ids exactly as it is", async () => {
  // The legacy row: a loss recorded before the list existed. Nothing to recompute and nothing cleared.
  const fake = client({ chargebackLossIds: [] }, []);

  expect(await recomputeChargebackLoss(fake, { orderId: ORDER, ids: [], now: NOW })).toBe("no-ids");
  expect(fake.writes).toEqual([]);
});

it("clears the columns on a win only when the order names nothing else", async () => {
  const fake = client({ chargebackLossIds: [] }, []);

  expect(
    await recomputeChargebackLoss(fake, { orderId: ORDER, ids: [], now: NOW, clearWhenNoIds: true }),
  ).toBe("cleared");
  expect(fake.writes).toEqual([
    { chargebackLostMinor: null, chargebackLostAt: null, chargebackDisputeId: null },
  ]);
});

it("adds nothing for a credit under the same key", async () => {
  // The win writes a credit under the dispute's key. A key carrying only that has nothing to add to what
  // the bank took, so it contributes zero rather than a negative figure.
  const fake = client(
    { chargebackLossIds: ["dp_1"] },
    [{ disputeId: "dp_1", amountMinor: 15000, direction: "credit" }],
  );

  expect(await recomputeChargebackLoss(fake, { orderId: ORDER, ids: ["dp_1"], now: NOW })).toBe("written");
  expect(fake.writes).toEqual([{ chargebackLostMinor: 0, chargebackLostAt: NOW }]);
});
