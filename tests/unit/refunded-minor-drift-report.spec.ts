// The finder for rows whose refund figures disagree with their own log, and for which of those
// disagreements a repair may touch.
//
// The heal that keeps the column and the log saying one thing fires on an append, so a row that
// gains no event keeps its stale snapshot for ever. The pass therefore reads the orders themselves
// and folds each log - no event, no wait.
//
// What these cases pin, in the order the row names them: a row lands in the set its figures name,
// and the sets are split by what each figure MEANS rather than by the size of the delta. The case
// that matters most is the one the old report got wrong: `orders.refundedMinor` is a commitment and
// the fold's `refundedMinor` is money that moved, so a row carrying a reservation is not a stale
// cache of the settled figure - and the report may not propose a repair for the commitment column at
// all. `order-events-replay.ts:363-380` forbids that comparison in its own comment.
//
// The last case is the reason this cut needs no authority: it is a db double whose every write
// throws, so a pass that tried to repair a row would fail rather than quietly do it.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import { prismaDouble } from "../helpers/prisma-double";
import {
  driftSet,
  provenanceOf,
  reportRefundedMinorDrift,
} from "../../scripts/report-refunded-minor-drift";

const SCHEMA = {
  orders: ["id", "refundedMinor", "refundSettledMinor", "refundOwedMinor", "total", "status", "refundStatus"],
  order_events: ["id", "orderId", "seq", "at", "kind", "actorType", "actorId", "idempotencyKey", "data"],
};

const event = (orderId: string, seq: number, kind: string, data: Record<string, any> = {}) => ({
  id: `${orderId}-${seq}`,
  orderId,
  seq,
  at: new Date("2026-12-01T00:00:00Z"),
  kind,
  actorType: "system",
  actorId: null,
  idempotencyKey: `${orderId}:${seq}`,
  data,
});

const lines: string[] = [];
const out = (line: string) => lines.push(line);
beforeEach(() => {
  lines.length = 0;
});

describe("a decision that reserved money nobody has read at the provider", () => {
  // The third account. An answer that needed the provider read first lands the row on `unverified`
  // and reserves the money on the column with no commitment and no settle: `refundOwedMinor` is
  // written only for a hand payout, so nothing on the row states this money, and the log's
  // `committedMinor` never counted it. Without the account every one of these rows prices as "a
  // commitment nothing states" - the band that means a person has to decide - on rows that are right
  // by construction.
  const row = (over: Record<string, any> = {}) => ({
    id: "o-unverified",
    refundedMinor: 5_000,
    refundSettledMinor: null,
    refundOwedMinor: null,
    total: 100,
    status: "Cancelled",
    refundStatus: "unverified",
    ...over,
  });

  it("prices the reserved money from the log, so the row is clean rather than a person's decision", async () => {
    const double = prismaDouble(SCHEMA, {
      orders: [row()],
      order_events: [event("o-unverified", 1, "refund_unverified", { amountMinor: 5_000 })],
    });

    const report = await reportRefundedMinorDrift(double.client, { out });

    expect(report.readOnly).toEqual([]);
    expect(report.clean).toBe(1);
  });

  it("still calls it a person's decision when the log carries no such amount", async () => {
    // The same row with the event gone: the account is the log's, so a row that states nothing and
    // carries no unverified amount stays where it was - the readOnly band, which is what this row
    // would be if the decision had never recorded its movement.
    const double = prismaDouble(SCHEMA, {
      orders: [row()],
      order_events: [event("o-unverified", 1, "order_created", {})],
    });

    const report = await reportRefundedMinorDrift(double.client, { out });

    expect(report.readOnly.map((entry) => entry.orderId)).toEqual(["o-unverified"]);
    expect(report.readOnly[0].unverifiedMovedMinor).toBe(0);
  });

  it("does not read the amount on a row that has moved off unverified", async () => {
    // The status is selected for exactly this: a `refund_unverified` amount on a row that has since
    // settled is history, and counting it would price money that has already been accounted for.
    const double = prismaDouble(SCHEMA, {
      orders: [row({ refundStatus: "refunded", refundSettledMinor: 5_000 })],
      order_events: [
        event("o-unverified", 1, "refund_unverified", { amountMinor: 5_000 }),
        event("o-unverified", 2, "refund_settled", { amountMinor: 5_000, refundId: "re_9" }),
      ],
    });

    const report = await reportRefundedMinorDrift(double.client, { out });

    expect(report.readOnly).toEqual([]);
    expect(report.clean).toBe(1);
  });
});

describe("the population, and where a row lands", () => {
  it("splits a disagreement by what each figure means, not by the size of the delta", async () => {
    const double = prismaDouble(SCHEMA, {
      orders: [
        // A reservation: 50.00 settled, 70.00 still promised, so the commitment column carries
        // 120.00. The settled pair agrees, and the column's excess is the reservation - the old
        // report called this row a stale cache of the 50.00 and proposed writing that over it.
        { id: "o-reserved", refundedMinor: 12_000, refundSettledMinor: 5_000, refundOwedMinor: 7_000, total: 200, status: "Cancelled" },
        // The marker is behind the log: 50.00 moved and the row does not say so. The repair writes
        // the settled column, which is the only column this pass ever proposes a figure for.
        { id: "o-marker", refundedMinor: 5_000, refundSettledMinor: null, refundOwedMinor: null, total: 100, status: "Cancelled" },
        // A figure nothing accounts for: the log never moved it and the row never says what is owed.
        { id: "o-silent", refundedMinor: 7_500, refundSettledMinor: null, refundOwedMinor: null, total: 100, status: "Cancelled" },
        // Both pairs agree, so this row is counted clean and never listed.
        { id: "o-clean", refundedMinor: 3_000, refundSettledMinor: 3_000, refundOwedMinor: null, total: 50, status: "Cancelled" },
      ],
      order_events: [
        event("o-reserved", 1, "refund_settled", { amountMinor: 5_000, refundId: "re_1" }),
        event("o-marker", 1, "refund_settled", { amountMinor: 5_000, refundId: "re_2" }),
        event("o-silent", 1, "order_created", {}),
        event("o-clean", 1, "refund_settled", { amountMinor: 3_000, refundId: "re_3" }),
      ],
    });

    const report = await reportRefundedMinorDrift(double.client, { out });

    expect(report.read).toBe(4);
    expect(report.clean).toBe(2);
    // The reservation row is not writable: its column is a commitment, and the log agrees with the
    // settled half of it.
    expect(report.writable.map((row) => row.orderId)).toEqual(["o-marker"]);
    expect(report.readOnly.map((row) => row.orderId)).toEqual(["o-silent"]);
    // The repair names the column it would write, so no reader can take it for the commitment column.
    expect(report.writable[0]).toMatchObject({
      orderId: "o-marker",
      columnMinor: 5_000,
      settledColumnMinor: null,
      foldedMinor: 5_000,
      source: "events",
      repairsColumn: "refundSettledMinor",
    });
    expect(lines[0]).toBe(
      "refundedMinor drift: read 4 (no log 0), clean 2, writable 1, capped 0, read-only 1",
    );
    expect(lines.join("\n")).toContain(
      "o-marker  column 5000  settled column not written  folded 5000  reservation 5000  delta 0  writable (repair refundSettledMinor to 5000)",
    );
  });

  it("calls the capped shape capped, and proposes no repair for it", async () => {
    // The shape the refund-column cap produces: 600.00 on the column agreeing with its log, a 300.00
    // decision past an 800.00 total, so the column takes 200.00 and stops at the total while the log
    // keeps the 300.00 that moved. Column 800.00, folded 900.00.
    //
    // The old report read that as a stale cache of 900.00 and proposed writing the column up to it -
    // the one state the cap exists to remove, recommended by the tool that is supposed to clean it
    // up. Nothing here proposes a figure: the excess is money past the order's value, and it is
    // listed so a person meets it.
    const double = prismaDouble(SCHEMA, {
      orders: [
        { id: "o-capped", refundedMinor: 80_000, refundSettledMinor: 90_000, refundOwedMinor: null, total: 800, status: "Cancelled" },
      ],
      order_events: [
        event("o-capped", 1, "refund_settled", { amountMinor: 60_000, refundId: "re_1" }),
        event("o-capped", 2, "refund_settled", { amountMinor: 30_000, refundId: "re_2" }),
      ],
    });

    const report = await reportRefundedMinorDrift(double.client, { out });

    expect(report.writable).toEqual([]);
    expect(report.capped.map((row) => row.orderId)).toEqual(["o-capped"]);
    expect(report.capped[0]).toMatchObject({
      columnMinor: 80_000,
      settledColumnMinor: 90_000,
      foldedMinor: 90_000,
      ceilingMinor: 80_000,
      excessMinor: 10_000,
    });
    expect(report.capped[0].repairsColumn).toBeUndefined();
    expect(lines.join("\n")).toContain(
      "o-capped  column 80000  settled column 90000  folded 90000  reservation 0  ceiling 80000  excess +10000  capped (the column is at the order's total)",
    );
    // No row line offers a repair. The summary's own count says zero, which is not a proposal.
    expect(lines.filter((line) => line.includes("  writable (")).length).toBe(0);
  });

  it("names the third shape, and it is outside this population on purpose", () => {
    // `none` is a row whose log never speaks about the figure and whose column carries nothing: the
    // population requires a non-null column, so it cannot appear in the report today. The rule is
    // here so a later cut that widens the population does not find this answering `column` for a row
    // that carries no figure at all.
    const nothing = {
      source: "none" as const,
      settledColumnMinor: null,
      committedFoldedMinor: null,
      owedMinor: null,
      ceilingMinor: null,
      // The third account the pass reads: the log's `refund_unverified` amounts, null when the log
      // says nothing about them. Absent here, the type refuses the call - which is how this fixture
      // was found.
      unverifiedMovedMinor: null,
    };
    expect(provenanceOf(true, 12_000)).toBe("events");
    expect(provenanceOf(false, 7_500)).toBe("column");
    expect(provenanceOf(false, null)).toBe("none");
    expect(driftSet({ ...nothing, columnMinor: 0, foldedMinor: 0 })).toBe("clean");
    expect(driftSet({ ...nothing, columnMinor: 1, foldedMinor: 0 })).toBe("readOnly");
  });
});

describe("a row that already agrees", () => {
  it("is counted clean and not listed, so the report cannot fill with rows that are already right", async () => {
    const double = prismaDouble(SCHEMA, {
      orders: [{ id: "o-clean", refundedMinor: 3_000, refundSettledMinor: 3_000, refundOwedMinor: null, total: 50, status: "Cancelled" }],
      order_events: [event("o-clean", 1, "refund_settled", { amountMinor: 3_000, refundId: "re_2" })],
    });

    const report = await reportRefundedMinorDrift(double.client, { out });

    expect(report).toEqual({ read: 1, noLog: 0, clean: 1, writable: [], capped: [], readOnly: [] });
    expect(lines).toEqual(["refundedMinor drift: read 1 (no log 0), clean 1, writable 0, capped 0, read-only 0"]);
  });
});

describe("a row with a column figure and no log at all", () => {
  it("is counted as outside the population, on its own field, so the summary adds up", async () => {
    // The heal folds a log, so a row with none has no account to compare the column against: folding
    // the identity would report it as drift against a zero nobody wrote. It is not clean either - it
    // was never compared. `noLog` is the field that makes the printed line add up, and this case is
    // the one that would have caught the numbers not closing.
    const double = prismaDouble(SCHEMA, {
      orders: [
        { id: "o-nolog", refundedMinor: 4_200, refundSettledMinor: null, refundOwedMinor: null, total: 100, status: "Cancelled" },
        { id: "o-clean", refundedMinor: 3_000, refundSettledMinor: 3_000, refundOwedMinor: null, total: 50, status: "Cancelled" },
      ],
      order_events: [event("o-clean", 1, "refund_settled", { amountMinor: 3_000, refundId: "re_2" })],
    });

    const report = await reportRefundedMinorDrift(double.client, { out });

    expect(report).toEqual({ read: 2, noLog: 1, clean: 1, writable: [], capped: [], readOnly: [] });
    expect(lines).toEqual(["refundedMinor drift: read 2 (no log 1), clean 1, writable 0, capped 0, read-only 0"]);
  });
});

describe("the pass cannot write", () => {
  it("completes over a db double whose every write throws", async () => {
    const base = prismaDouble(SCHEMA, {
      orders: [
        { id: "o-marker", refundedMinor: 5_000, refundSettledMinor: null, refundOwedMinor: null, total: 100, status: "Cancelled" },
        { id: "o-silent", refundedMinor: 7_500, refundSettledMinor: null, refundOwedMinor: null, total: 100, status: "Cancelled" },
      ],
      order_events: [
        event("o-marker", 1, "refund_settled", { amountMinor: 5_000, refundId: "re_1" }),
        event("o-silent", 1, "order_created", {}),
      ],
    });
    const refuses = () => {
      throw new Error("this pass must not write");
    };
    const readOnlyDb = {
      orders: { findMany: base.client.orders.findMany, update: refuses, updateMany: refuses },
      order_events: { findMany: base.client.order_events.findMany, update: refuses, updateMany: refuses, create: refuses },
    };

    const report = await reportRefundedMinorDrift(readOnlyDb, { out });

    expect(report.read).toBe(2);
    expect(report.writable.map((row) => row.orderId)).toEqual(["o-marker"]);
    expect(report.readOnly.map((row) => row.orderId)).toEqual(["o-silent"]);
  });
});
