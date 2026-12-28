// The loop that the sweep's second population arm exists for, driven as the job drives it.
//
// The arm selects a cancelled row that carries a cap and no refundStatus - the shape a cancel door
// writes when it could not read the provider. Selecting it is only half of the loop: the row has to
// be settled, and the pass after that has to stop selecting it. A cut that lands the arm and the
// compare-and-set without this case is a loop with a comment where the exit should be.
//
// This file is the instrument, not scaffolding for one case. `runSweep` below is the job's own
// query - the same where, the same projection, the same settle call - answered by the row store, so
// the population is read from the rows rather than restated by hand. Every case here asserts a
// population before and after, and the destination status the row ends on.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn(), ttl: jest.fn() },
}));

import { prismaDouble } from "../helpers/prisma-double";
import { pendingRefundSweepWhere } from "../../apps/order-service/src/jobs/order-lifecycle.job";
import {
  PENDING_REFUND_SELECT,
  settlePendingRefund,
} from "../../apps/order-service/src/utils/settle-pending-refund";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const SCHEMA = {
  orders: [],
  users: [],
  notifications: [],
  order_events: [],
  shops: [],
  products: [],
};

/** The owed-and-unread row: cancelled, a cap recorded, and no refundStatus key at all. */
const owedAndUnreadRow = (overrides: any = {}) => ({
  id: "order-1",
  userId: "buyer-1",
  status: "Cancelled",
  total: 100,
  paymentMethod: "Credit Card",
  paymentIntentId: "pi_1",
  refundAttempts: null,
  refundLastAttemptAt: null,
  refundedMinor: 0,
  refundOwedMinor: 100_00,
  refundOwedSource: "cap",
  refundSettledMinor: null,
  refundSettledBaseMinor: null,
  refundSettledAt: null,
  refundSettledIds: [],
  refundFailedIds: [],
  refundNote: null,
  chargebackLostAt: null,
  chargebackLostMinor: null,
  stateVersion: 0,
  lastEventAt: null,
  // Older than the sweep's own delay, which is what makes it a candidate at all.
  updatedAt: new Date(Date.now() - 2 * HOUR),
  ...overrides,
});

const makeWorld = (row: any, answers: any = {}) => {
  const db = prismaDouble(SCHEMA as any, {
    orders: [row],
    users: [{ id: "admin-1", role: "admin", isDeleted: false, isBlocked: false }],
    notifications: [],
    order_events: [],
    shops: [],
    products: [],
  } as any);
  const deps = {
    prisma: db.client,
    refundAlreadyIssued: jest.fn().mockResolvedValue("not-issued"),
    refundStateAtProvider: jest.fn().mockResolvedValue({ state: "none", refundIds: [] }),
    processRefund: jest.fn().mockResolvedValue({ refunded: true, message: "issued" }),
    logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn() },
    ...answers,
  };
  return { db, deps };
};

/**
 * One pass of the reconciliation job, as the job runs it: the sweep's where, the shared projection,
 * then the settle for each row it selected. Returns what the pass selected and what each settle
 * answered, so a case asserts the population rather than the shape of the query.
 */
const runSweep = async (
  world: { db: any; deps: any },
  checkAfter: Date,
): Promise<{ selected: string[]; states: string[] }> => {
  const rows = await world.db.client.orders.findMany({
    where: pendingRefundSweepWhere(checkAfter),
    select: { ...PENDING_REFUND_SELECT },
    orderBy: { updatedAt: "asc" },
    take: 50,
  });
  const states: string[] = [];
  for (const row of rows) {
    states.push((await settlePendingRefund(row, world.deps)).state);
  }
  return { selected: rows.map((row: any) => row.id), states };
};

const theRow = (db: any) => db.rows.orders.find((row: any) => row.id === "order-1");

describe("the reconciliation queue and the owed-and-unread row", () => {
  it("selects the row, settles it, and stops selecting it on the next pass", async () => {
    const world = makeWorld(owedAndUnreadRow());
    const now = Date.now();

    // Pass one. The population is the point: the row is in it before the settle, because no other
    // queue lists a status the row does not have.
    const first = await runSweep(world, new Date(now - 5 * MINUTE));
    expect(first.selected).toEqual(["order-1"]);
    expect(first.states).toEqual(["refunded"]);

    // What the row became. The settle names the status it moves to; the row has to hold it.
    expect(theRow(world.db).refundStatus).toBe("refunded");

    // Pass two, with the check-after moved forward so the row's own updatedAt cannot be the reason
    // it is missing: the only thing that took it out of the population is the status the first pass
    // wrote. Asserting the where instead would pass with the loop wide open.
    const second = await runSweep(world, new Date(now + MINUTE));
    expect(second.selected).toEqual([]);
  });

  it("pins the figure it read when the provider refuses the request, and lands on a row that still holds it", async () => {
    // The provider-unreadable-permanent arm moves the row to `manual` on the first look. Its status list says
    // which states may move; the figure it priced from is a second fact, and the row store here is
    // what makes the pin a fact rather than a sentence: the write's where is evaluated against the
    // row, so a pin that is missing would land on a row whose figure moved and this case would see
    // it happen.
    const world = makeWorld(owedAndUnreadRow(), {
      refundAlreadyIssued: jest.fn().mockResolvedValue("provider-unreadable-permanent"),
    });

    const first = await runSweep(world, new Date(Date.now() - 5 * MINUTE));

    expect(first.states).toEqual(["manual"]);
    expect(theRow(world.db).refundStatus).toBe("manual");
  });

  it("refuses the same write when the figure moves between the read and the write", async () => {
    // The row the pass read carries `refundedMinor: 0`; by the time the write runs, another writer
    // has put a figure on it. Without the pin the write matches, and the row is marked `manual`
    // from a figure this pass never priced - a hand payout recorded against money whose recorded
    // state moved underneath it. With the pin it matches nothing, the row keeps the state it has,
    // and the next pass reads it again.
    const world = makeWorld(owedAndUnreadRow(), {
      refundAlreadyIssued: jest.fn(async () => {
        // The concurrent writer, inside the window the pin exists for.
        world.db.setRows("orders", [{ ...theRow(world.db), refundedMinor: 15_000 }]);
        return "provider-unreadable-permanent";
      }),
    });

    const first = await runSweep(world, new Date(Date.now() - 5 * MINUTE));

    expect(first.states).toEqual(["skipped"]);
    expect(theRow(world.db).refundStatus).not.toBe("manual");
    // And the figure the other writer wrote is still the row's: this pass wrote nothing over it.
    expect(theRow(world.db).refundedMinor).toBe(15_000);
  });

  it("asks the provider about a day-old row with no status instead of handing it to a person", async () => {
    // The reviewer's drive, as a case: the same row this file builds, three days old, and the
    // provider answering "nothing issued". The hand-over's clock is `updatedAt`, which on an
    // owed-and-unread row was set by the cancellation, not by an attempt - so an arm that took that
    // origin would move the row to `manual` and record the whole cap as a hand payout on a pass where
    // the provider had never been asked.
    //
    // The assertion is not "nothing was written": the pass should ask the provider and settle what it
    // finds, so the row entering the machine at `pending` and leaving at `refunded` is the correct
    // outcome. What must not happen is a hand-over - no `manual` write, and the provider asked first.
    const world = makeWorld(owedAndUnreadRow({ updatedAt: new Date(Date.now() - 3 * 24 * HOUR) }));

    const pass = await runSweep(world, new Date(Date.now() - 5 * MINUTE));

    expect(pass.selected).toEqual(["order-1"]);
    expect(world.deps.refundAlreadyIssued).toHaveBeenCalledTimes(1);
    expect(theRow(world.db).refundStatus).not.toBe("manual");
    expect(pass.states).toEqual(["refunded"]);
    // The journal records the call, not the landing, so the assertion is on the where the hand-over
    // wrote with: it may only take a row that is already `pending`. That is what makes the arm miss
    // here rather than move the row, and the row's own status below is the landing it did not get.
    const handedOver = world.db.entries.filter(
      (entry: any) => entry.args?.data && (entry.args.data as any).refundStatus === "manual",
    );
    // The claim now pins the figure the movement is measured from, so a writer that raised
    // `refundedMinor` between the read and this write makes the write miss instead of overwriting
    // it with the absolute total.
    expect(handedOver.map((entry: any) => entry.args.where)).toEqual([
      {
        id: "order-1",
        AND: [{ refundStatus: "pending" }, { refundedMinor: 0 }],
      },
    ]);
  });

  it("settles a row the provider already refunded without sending it through pending", async () => {
    const world = makeWorld(owedAndUnreadRow(), {
      refundAlreadyIssued: jest.fn().mockResolvedValue("issued"),
      refundStateAtProvider: jest.fn().mockResolvedValue({ state: "succeeded", refundIds: ["re_1"] }),
    });

    const pass = await runSweep(world, new Date(Date.now() - 5 * MINUTE));

    expect(pass.selected).toEqual(["order-1"]);
    expect(pass.states).toEqual(["refunded"]);
    expect(theRow(world.db).refundStatus).toBe("refunded");

    // Not "the CAS was called with the right where": no write in the pass ever put this row at
    // `pending`, so the row reached its destination in one step rather than entering the queue for
    // a later run to move. The journal is the double's own record of the writes.
    const putItAtPending = world.db.entries.filter(
      (entry: any) => entry.args?.data && (entry.args.data as any).refundStatus === "pending",
    );
    expect(putItAtPending).toHaveLength(0);
  });
});
