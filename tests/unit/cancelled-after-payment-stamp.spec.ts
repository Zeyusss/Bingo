// The stamp that stops a cancelled order saying "nothing to claim for" over money that was taken.
//
// The where has two clauses, both filters on optional columns, and both were bare: a plain `null`
// matches only an explicit null on this schema, and a negation does not match an absent field at
// all. So a row that never carried `refundedMinor` - a row that refunded nothing, which is the
// shape this stamp exists for - was dropped by three-valued logic and never stamped.
//
// Driven against rows rather than asserted as a clause shape: the defect is which rows the write
// reaches, and a case that pins the object would pass on a where that still matched nothing.
import { prismaDouble } from "../helpers/prisma-double";
import { cancelledAfterPaymentStampWhere } from "../../apps/order-service/src/utils/cancelled-after-payment";

const SCHEMA = { orders: ["id", "status", "refundStatus", "refundedMinor"] };

const row = (id: string, over: Record<string, any> = {}) => ({
  id,
  status: "Cancelled",
  ...over,
});

const stamped = async (rows: any[]) => {
  const db = prismaDouble(SCHEMA as any, { orders: rows } as any);
  const result = await db.client.orders.updateMany({
    where: cancelledAfterPaymentStampWhere(rows.map((one) => one.id)),
    data: { needsReconciliationAt: new Date("2026-12-21T10:00:00.000Z"), reconciliationKind: "cancelled_after_payment" },
  });
  return { count: result.count, ids: db.rows.orders.filter((one: any) => one.needsReconciliationAt).map((one: any) => one.id) };
};

describe("the cancelled-after-payment stamp", () => {
  it("reaches the row whose refundedMinor was never set, which is the row that refunded nothing", async () => {
    const out = await stamped([row("absent")]);

    expect(out.count).toBe(1);
    expect(out.ids).toEqual(["absent"]);
  });

  it("reaches a row that says zero and a row that never carried the column, and not the one that refunded", async () => {
    const out = await stamped([
      row("absent"),
      row("zero", { refundedMinor: 0 }),
      row("refunded", { refundedMinor: 5_000 }),
    ]);

    expect(out.count).toBe(2);
    expect(out.ids.sort()).toEqual(["absent", "zero"]);
  });

  it("leaves a row that already carries a refund status alone, whatever the figure says", async () => {
    // The status clause is the other half: a row whose refund is on the record is a refund that
    // happened, so stamping it as money-with-us would send a person after money that is back.
    const out = await stamped([
      row("pending", { refundStatus: "pending" }),
      row("refunded", { refundStatus: "refunded" }),
    ]);

    expect(out.count).toBe(0);
    expect(out.ids).toEqual([]);
  });
});
