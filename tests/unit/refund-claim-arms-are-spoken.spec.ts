// The counting sites act on one arm of the movement claim - `one`, the arm that suppresses a count - and
// the other three were computed and dropped. An answer nobody reads is the shape this row is about one
// layer down, so these cases pin that every arm is written at the site that asked, with the entries
// behind it.
//
// Written, not delivered: the line goes to the structured logger, and with Kafka on that reaches the
// admin Loggers page through logger-service. Nothing in the tree alerts on it, so these cases assert the
// sentence and where it lands, never that somebody was told.
//
// `several` and `unproven` are a warning, because they are money that may be counted twice and a code
// that has declined to decide. `none` is the ordinary case and is said at debug, so the arm is on the
// record without drowning the log. `one` is an info line, because a suppression changes what the row
// records and the reader needs to know why nothing was written.
jest.mock("@packages/libs/prisma", () => {
  const client: any = {};
  return { __esModule: true, default: client, prisma: client };
});

const logged: { level: string; message: string }[] = [];
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({
    debug: (message: string) => logged.push({ level: "debug", message }),
    info: (message: string) => logged.push({ level: "info", message }),
    warning: (message: string) => logged.push({ level: "warning", message }),
    error: (message: string) => logged.push({ level: "error", message }),
  }),
}));

import prismaMock from "@packages/libs/prisma";
import { prismaDouble } from "../helpers/prisma-double";
import type { CountedMovementClaim } from "@packages/utils/settled-refund-movement";
import {
  logMovementClaim,
  recordRefundedMinor,
  raiseRefundedMinorToTotal,
} from "../../apps/order-service/src/utils/order-refund-record";

const SCHEMA = {
  orders: [
    "id", "total", "status", "refundStatus", "refundedMinor", "refundSettledMinor", "refundSettledAt",
    "refundSettledIds", "refundSettledMovements", "refundFailedIds", "refundSettledBaseMinor",
    "refundOwedMinor", "refundNote", "updatedAt", "stateVersion", "lastEventAt", "stateProjection",
  ],
  order_events: ["id", "orderId", "seq", "at", "kind", "actorType", "actorId", "idempotencyKey", "data"],
};

const row = (over: Record<string, any> = {}) => ({
  id: "order-arms-1",
  total: 50,
  status: "Cancelled",
  refundStatus: "refunded",
  refundedMinor: 0,
  refundSettledMinor: 0,
  refundSettledAt: null,
  refundSettledIds: [],
  refundFailedIds: [],
  refundSettledBaseMinor: null,
  refundOwedMinor: null,
  refundNote: null,
  refundSettledMovements: [],
  updatedAt: new Date("2026-12-01T00:00:00Z"),
  ...over,
});

const install = (initial: Record<string, any>) => {
  logged.length = 0;
  const double = prismaDouble(SCHEMA, { orders: [{ ...initial }], order_events: [] });
  for (const key of Object.keys(prismaMock as any)) delete (prismaMock as any)[key];
  Object.assign(prismaMock as any, double.client);
  return { tx: double.client, double };
};

const said = (level: string) => logged.filter((entry) => entry.level === level).map((entry) => entry.message);

// The arm and the decision are two different facts, and the line has to carry both: the claim says what it
// found, `decided` says what the write did with it. Only the allocation site produces
// `suppressed_by_id_list` - the row's own id lists already hold the refund - and it does so on arms `none`
// and `one` as well as `several`, because the id list is read before the movement claim is consulted.
//
// These cases drive the exported helper with each pair a site can produce, because the pairs are the
// helper's contract; the site-level cases above prove the sites reach it. The end-to-end shape for the
// false sentence - a re-delivered charge.refunded whose refund id is already on the row - is pinned in
// stripe-refund-event.spec.ts, where the allocation actually runs.
describe("the last clause is what the site did, not the arm it found", () => {
  const none: CountedMovementClaim = { arm: "none" };
  const one: CountedMovementClaim = {
    arm: "one",
    entry: { refundId: "re_1", amountMinor: 5000, landedMinor: 5000, paymentIntentId: "pi_1" },
    matchedBy: "id",
  };
  const several: CountedMovementClaim = {
    arm: "several",
    candidates: [
      { amountMinor: 5000, landedMinor: 5000, paymentIntentId: "pi_1" },
      { amountMinor: 5000, landedMinor: 10000, paymentIntentId: "pi_1" },
    ],
  };

  it("says the count was suppressed when the row already lists the refund and no movement matches", () => {
    // The ordinary re-delivered webhook, and the case that made this a re-cut: the id is on the row, the
    // claim finds no movement to match, so the arm is `none` and the allocation writes nothing. The first
    // version said "the money is counted" here - the same sentence this cut removes from the allocation.
    logged.length = 0;
    logMovementClaim({
      where: "charge.refunded allocation", orderId: "order-arms-1", refundIds: ["re_1"], amountMinor: 5000,
      claim: none, decided: "suppressed_by_id_list",
    });

    expect(said("debug")).toHaveLength(1);
    expect(said("debug")[0]).toMatch(/charge\.refunded allocation/);
    expect(said("debug")[0]).toMatch(/already lists this refund id/);
    expect(said("debug")[0]).not.toMatch(/the money is counted/);
    expect(said("warning")).toEqual([]);
  });

  it("names the id list, not the movement it matched, when both would suppress", () => {
    // The right outcome for the wrong reason: the arm found a movement, and the write suppressed on the id
    // list. A line that credits the movement match sends the reader to compare movements that did not decide.
    logged.length = 0;
    logMovementClaim({
      where: "charge.refunded allocation", orderId: "order-arms-1", refundIds: ["re_1"], amountMinor: 5000,
      claim: one, decided: "suppressed_by_id_list",
    });

    expect(said("info")).toHaveLength(1);
    expect(said("info")[0]).toMatch(/already lists this refund id/);
    expect(said("info")[0]).not.toMatch(/suppressed by the movement match/);
  });

  it("says the movement match suppressed it when that is what the write did", () => {
    // The other half of the pair, so the case above cannot be satisfied by a line that simply prefers the
    // id-list sentence whenever it can: when the movement is the reason, the movement is what it names.
    logged.length = 0;
    logMovementClaim({
      where: "recordRefundedMinor", orderId: "order-arms-1", refundIds: ["re_1"], amountMinor: 5000,
      claim: one, decided: "suppressed_by_movement",
    });

    expect(said("info")).toHaveLength(1);
    expect(said("info")[0]).toMatch(/suppressed by the movement match/);
    expect(said("info")[0]).not.toMatch(/already lists this refund id/);
  });

  it("keeps the warning's entries and names the person's decision when the money was counted anyway", () => {
    // The pair between the two id-list cases, and the sentence the warning exists to say: two movements could
    // be this refund, neither id list holds it, so the count proceeds and a person has to settle it. Without
    // this case the tail was unpinned - replacing it with "The money is counted." left every case green, and
    // the one thing the warning is for is that somebody has to decide.
    logged.length = 0;
    logMovementClaim({
      where: "charge.refunded allocation", orderId: "order-arms-1", refundIds: ["re_1"], amountMinor: 5000,
      claim: several, decided: "counted",
    });

    const warnings = said("warning");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/2 movements could be this refund/);
    expect(warnings[0]).toMatch(/The money is counted, and a person has to say whether it was already counted/);
  });

  it("keeps the warning's entries and names the id list when the allocation suppressed for it", () => {
    // `several` is the arm that leaves money possibly counted twice, and the allocation can suppress it on
    // the id list. The entries stay, because they are what a person reconciles; the reason changes.
    logged.length = 0;
    logMovementClaim({
      where: "charge.refunded allocation", orderId: "order-arms-1", refundIds: ["re_1"], amountMinor: 5000,
      claim: several, decided: "suppressed_by_id_list",
    });

    const warnings = said("warning");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/2 movements could be this refund/);
    expect(warnings[0]).toMatch(/already lists this refund id/);
    expect(warnings[0]).not.toMatch(/The money is counted/);
  });
});

describe("every arm of the movement claim is written at the site that asked", () => {
  it("warns with both entries when two movements could be the refund", async () => {
    // Several is the arm that leaves money possibly counted twice, and the entries are named so the
    // reader does not have to go and read the row to know what the code compared.
    const { tx } = install(
      row({
        refundedMinor: 5000,
        refundSettledMinor: 10000,
        refundSettledMovements: [
          { refundId: null, amountMinor: 5000, landedMinor: 5000, paymentIntentId: "pi_1" },
          { refundId: null, amountMinor: 5000, landedMinor: 10000, paymentIntentId: "pi_1" },
        ],
      }),
    );

    await recordRefundedMinor({
      tx, orderId: "order-arms-1", amountMinor: 5000, orderTotalMinor: 5000, moneyMoved: true, refundId: "re_1", paymentIntentId: "pi_1",
    });

    const warnings = said("warning");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/recordRefundedMinor/);
    expect(warnings[0]).toMatch(/2 movements could be this refund/);
    expect(warnings[0]).toMatch(/5000 landed at 5000 on pi_1/);
    expect(warnings[0]).toMatch(/5000 landed at 10000 on pi_1/);
  });

  it("warns and names the reason when the caller cannot judge the movement", async () => {
    // The entry names no payment of its own, so the amount is all there is and the arm says so rather
    // than reporting an absence - "I could not look" is not "I found nothing".
    const { tx } = install(
      row({
        refundedMinor: 5000,
        refundSettledMinor: 5000,
        refundSettledMovements: [{ refundId: null, amountMinor: 5000, landedMinor: 5000, paymentIntentId: null }],
      }),
    );

    await recordRefundedMinor({
      tx, orderId: "order-arms-1", amountMinor: 5000, orderTotalMinor: 5000, moneyMoved: true, refundId: "re_1", paymentIntentId: "pi_1",
    });

    const warnings = said("warning");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/recordRefundedMinor/);
    expect(warnings[0]).toMatch(/cannot judge \(entry_names_no_payment\)/);
    expect(warnings[0]).toMatch(/5000 landed at 5000 on no payment/);
  });

  it("says the ordinary arm at debug, so a clean run is on the record without drowning the log", async () => {
    const { tx } = install(row());

    await recordRefundedMinor({
      tx, orderId: "order-arms-1", amountMinor: 5000, orderTotalMinor: 5000, moneyMoved: true, refundId: "re_1", paymentIntentId: "pi_1",
    });

    expect(said("warning")).toEqual([]);
    expect(said("debug")).toHaveLength(1);
    expect(said("debug")[0]).toMatch(/recordRefundedMinor/);
    expect(said("debug")[0]).toMatch(/the money is counted/);
  });

  it("speaks at the raise's own site too, with the marker's reason when it is below the entry", async () => {
    // The release shape: the entry stands, the marker is below it, and the provider moved the whole
    // total. The raise counts the money, and the arm that says why it did not suppress names the raise.
    const { tx } = install(
      row({
        refundedMinor: 0,
        refundSettledMinor: 0,
        refundSettledMovements: [{ refundId: null, amountMinor: 5000, landedMinor: 5000, paymentIntentId: "pi_1" }],
      }),
    );

    const outcome = await raiseRefundedMinorToTotal({
      tx, orderId: "order-arms-1", totalMinor: 5000, refundIds: ["re_1"], paymentIntentId: "pi_1",
    });

    expect(outcome).toEqual({ ok: true, refundedTotal: 5000 });
    const warnings = said("warning");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/raiseRefundedMinorToTotal/);
    expect(warnings[0]).toMatch(/cannot judge \(marker_below_entry\)/);
  });

  it("on a row whose column is already past the total, records what the marker can account for and leaves the column alone", async () => {
    // The boundary the raise used to assume away, decided rather than asserted in prose. The column
    // stands at 6000 on an order worth 5000 - a state an upstream write can produce - and the marker
    // is at nothing. The raise prices its movement from the MARKER and the total, never from the
    // column: it appends the 5000 the marker can account for, writes the marker to the total, and
    // does not touch the column, because there is nothing to add to a column that is already over.
    //
    // What that leaves is stated rather than papered over: the log reaches the total while the column
    // stays above it, so the two still disagree by the overshoot. The raise cannot close that - the
    // excess has no movement behind it, and inventing one would record money that never moved - which
    // is why the overshoot is the upstream writer's to prevent. This case pins what this function
    // does at the edge instead of claiming the edge cannot be reached.
    const { tx, double } = install(row({ refundedMinor: 6000, refundSettledMinor: 0 }));

    const outcome = await raiseRefundedMinorToTotal({ tx, orderId: "order-arms-1", totalMinor: 5000 });

    expect(outcome).toEqual({ ok: true, refundedTotal: 6000 });
    const orders = (double.rows as any).orders;
    expect(orders[0].refundedMinor).toBe(6000);
    expect(orders[0].refundSettledMinor).toBe(5000);
    const events = (double.rows as any).order_events;
    expect(events).toHaveLength(1);
    // The marker's movement, not the column's shortfall: a raise that priced from the column would
    // append 0 here and leave the money it settled unrecorded in the log.
    expect(events[0].data.amountMinor).toBe(5000);
  });
});
