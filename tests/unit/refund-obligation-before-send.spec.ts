// Three arms send a refund and record it afterwards: the replaced-session and seller-unavailable
// arms of the payment webhook, and the completion-refused arm. Between the send and that record the
// row still reads clean, and the buyer's own cancel is a door that reads only the row - its claim
// requires no refundStatus - so a cancel inside the window closes the order as nothing-was-paid
// while the money is on its way back, and the arm's own claim then misses.
//
// The obligation is now written before the send. These cases hold the two halves of that: what the
// obligation write is (pending and owed, never refunded), and that it closes the door the window
// left open, measured against the double's own matcher rather than against a stubbed answer.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn() }),
}));

import { readFileSync } from "fs";
import { join } from "path";
import { prismaDouble } from "../helpers/prisma-double";
import { recordRefundObligation } from "../../apps/order-service/src/utils/order-refund-record";
import { cancelSafetyArms } from "../../apps/order-service/src/utils/order-cancel";

const SCHEMA = {
  orders: [
    "id",
    "status",
    "total",
    "updatedAt",
    "refundStatus",
    "refundedMinor",
    "deliveryStatus",
    "chargebackLostAt",
    "chargebackLostMinor",
    "refundSettledMinor",
    "fundsFrozenAt",
    "openCaseId",
    "refundOwedMinor",
    "refundSettledBaseMinor",
    "refundNote",
    "refundAttempts",
  ],
};

const seedRow = (over: Record<string, any> = {}) => ({
  id: "order-1",
  status: "pending_payment",
  total: 100,
  updatedAt: new Date("2026-12-16T10:00:00Z"),
  ...over,
});

const install = (rows: Record<string, any>[]) => prismaDouble(SCHEMA, { orders: rows });

describe("the refund obligation written before a send", () => {
  it("records a pending refund and the figure owed, not a refunded one", async () => {
    const double = install([seedRow()]);

    const claimed = await recordRefundObligation(double.client, [
      { id: "order-1", status: "pending_payment", total: 100 },
    ]);

    expect(claimed).toEqual(["order-1"]);
    // Pending and owed: the sweep selects exactly this state, and no screen may read it as money
    // returned. `refunded` here would be the mirror defect - a decision with no money behind it.
    expect(double.rows.orders[0]).toMatchObject({
      refundStatus: "pending",
      refundedMinor: 10_000,
    });
  });

  it("closes the door the window left open: the buyer's cancel claim no longer matches", async () => {
    const double = install([seedRow()]);
    const row = double.rows.orders[0];
    const cancelClaim = {
      id: row.id,
      status: row.status,
      AND: [...cancelSafetyArms(row as any)],
    };

    // Before the obligation is written the row reads as an unpaid order with nothing owed, which is
    // what let a cancel inside the window close it and lose the refund.
    const before = await double.client.orders.updateMany({
      where: cancelClaim,
      data: { status: "Cancelled" },
    });
    expect(before).toEqual({ count: 1 });

    const double2 = install([seedRow()]);
    await recordRefundObligation(double2.client, [
      { id: "order-1", status: "pending_payment", total: 100 },
    ]);
    const after = await double2.client.orders.updateMany({
      where: cancelClaim,
      data: { status: "Cancelled" },
    });
    expect(after).toEqual({ count: 0 });
    // The row the cancel could not take still says what is owed.
    expect(double2.rows.orders[0]).toMatchObject({ refundStatus: "pending", refundedMinor: 10_000 });
  });

  it("lands on a row a person is being asked to pay, because the record after the send would", async () => {
    // `manual` is the sweep's mark for a refund a person must send. The recorder prices it (its
    // early return is refunded, disputed and manual_pending only), so the obligation has to land
    // here too - skipping it would leave the send's window open on the one row where a second
    // payment is most expensive. This state is reachable: the obligation stamps pending without
    // moving the order's status, and the sweep flips a day-old pending row to manual on the status
    // alone, which leaves a pending_payment row carrying manual inside every arm's selection.
    const double = install([seedRow({ refundStatus: "manual", refundOwedMinor: 10_000 })]);

    const claimed = await recordRefundObligation(double.client, [
      { id: "order-1", status: "pending_payment", total: 100 },
    ]);

    expect(claimed).toEqual(["order-1"]);
    expect(double.rows.orders[0]).toMatchObject({ refundStatus: "pending", refundedMinor: 10_000 });
  });

  it("claims a row whose provider answer could not be read, because the recorder would write it", async () => {
    // The obligation lands wherever the record that follows the send would land, so the cancel window
    // stays closed on a row a person is being asked to pay - the row where a cancel click costs the
    // most. Claiming it is safe rather than destructive because the provider is asked before any send
    // on this row: the send carries an idempotency key stable across a redelivery, and the sweep
    // selects pending and unverified rows and records the provider's answer instead of sending again.
    // So the claim turns the row into pending and the next sweep asks the provider.
    const double = install([seedRow({ refundStatus: "unverified" })]);

    const claimed = await recordRefundObligation(double.client, [
      { id: "order-1", status: "pending_payment", total: 100 },
    ]);

    expect(claimed).toEqual(["order-1"]);
    expect(double.rows.orders[0]).toMatchObject({ refundStatus: "pending", refundedMinor: 10_000 });
  });

  it("skips exactly the three states the recorder refuses to price again", async () => {
    for (const settled of ["refunded", "disputed", "manual_pending"]) {
      const double = install([seedRow({ refundStatus: settled, refundedMinor: 10_000 })]);
      const claimed = await recordRefundObligation(double.client, [
        { id: "order-1", status: "pending_payment", total: 100 },
      ]);
      expect({ settled, claimed }).toEqual({ settled, claimed: [] });
      expect(double.rows.orders[0].refundStatus).toBe(settled);
    }
  });

  it("leaves a row another run already recorded alone", async () => {
    const double = install([seedRow({ refundStatus: "refunded", refundedMinor: 10_000 })]);

    const claimed = await recordRefundObligation(double.client, [
      { id: "order-1", status: "pending_payment", total: 100 },
    ]);

    expect(claimed).toEqual([]);
    expect(double.rows.orders[0]).toMatchObject({ refundStatus: "refunded", refundedMinor: 10_000 });
  });

});

describe("the obligation is written before the send in all three arms", () => {
  const read = (file: string) => readFileSync(join(__dirname, "../..", file), "utf8");

  // Each arm is found by a string that sits inside its own processRefund call, and the case asserts
  // the obligation write is the nearest one BEFORE that send rather than merely present somewhere in
  // the file. Moving a call after its send, or dropping it, reds here.
  const arms: [string, string][] = [
    ["apps/order-service/src/controllers/order/orders.ts", "A real order id, so a refund that reached Stripe"],
    ["apps/order-service/src/controllers/order/orders.ts", "id: `seller-unavailable-${sessionId}`"],
    ["apps/order-service/src/controllers/order/shared.ts", "id: `${refundKey}-${details.sessionId}`"],
  ];

  it.each(arms)("writes the obligation before the send in %s (%s)", (file, sendAnchor) => {
    const source = read(file);
    const sendAt = source.indexOf(sendAnchor);
    expect(sendAt).toBeGreaterThan(-1);
    // The send's own call, which begins before the argument that identified it.
    const callAt = source.lastIndexOf("await processRefund(", sendAt);
    expect(callAt).toBeGreaterThan(-1);
    const obligationAt = source.lastIndexOf("recordRefundObligation(", callAt);
    expect(obligationAt).toBeGreaterThan(-1);
    // Written before this send, with no other send in between, so it is this arm's own call and
    // not another arm's sitting earlier in the file.
    expect(obligationAt).toBeLessThan(callAt);
    expect(source.slice(obligationAt, callAt)).not.toContain("await processRefund(");
    expect(callAt - obligationAt).toBeLessThan(1500);
  });

  it("has one obligation write per arm and no more, so a fourth arm cannot be added quietly", () => {
    const orders = read("apps/order-service/src/controllers/order/orders.ts");
    const shared = read("apps/order-service/src/controllers/order/shared.ts");
    const count = (source: string) => (source.match(/recordRefundObligation\(/g) ?? []).length;
    expect(count(orders)).toBe(2);
    expect(count(shared)).toBe(1);
  });
});
