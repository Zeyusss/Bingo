// The finder for rows whose `refundedMinor` column carries a figure its own log does not support.
//
// The heal that keeps the column and the log saying one thing fires on an append, so a row that
// gains no event keeps its stale snapshot for ever. The pass therefore reads the orders themselves
// and folds each log - no event, no wait.
//
// Three things these cases pin, in the order the row names them: a row lands in the set its
// provenance names, a row that already agrees is counted clean and not listed, and the pass cannot
// write. The last one is the reason this cut needs no authority: it is a db double whose update and
// updateMany throw, so a pass that tried to repair a row would fail rather than quietly do it.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import { prismaDouble } from "../helpers/prisma-double";
import {
  driftSet,
  provenanceOf,
  reportRefundedMinorDrift,
} from "../../scripts/report-refunded-minor-drift";

const SCHEMA = {
  orders: ["id", "refundedMinor", "status"],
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

describe("the population, and where a row lands", () => {
  it("splits a disagreement by provenance: events is writable, a silent log is read-only", async () => {
    const double = prismaDouble(SCHEMA, {
      orders: [
        // The log moved this money, so the column is a cache: a repair would refresh it.
        { id: "o-events", refundedMinor: 12_000, status: "Cancelled" },
        // The log never speaks about the figure; the column is the only record of it.
        { id: "o-column", refundedMinor: 7_500, status: "Cancelled" },
        // The column and the log agree, so this row is counted clean and never listed.
        { id: "o-clean", refundedMinor: 3_000, status: "Cancelled" },
      ],
      order_events: [
        event("o-events", 1, "refund_settled", { amountMinor: 5_000, refundId: "re_1" }),
        event("o-column", 1, "order_created", {}),
        event("o-clean", 1, "refund_settled", { amountMinor: 3_000, refundId: "re_2" }),
      ],
    });

    const report = await reportRefundedMinorDrift(double.client, { out });

    expect(report.read).toBe(3);
    expect(report.clean).toBe(1);
    expect(report.writable.map((row) => row.orderId)).toEqual(["o-events"]);
    expect(report.readOnly.map((row) => row.orderId)).toEqual(["o-column"]);
    // The two figures side by side, with the delta signed: column minus fold, so a positive delta is
    // a column counting money the log does not have.
    expect(report.writable[0]).toEqual({
      orderId: "o-events",
      columnMinor: 12_000,
      foldedMinor: 5_000,
      source: "events",
      deltaMinor: 7_000,
    });
    expect(report.readOnly[0]).toEqual({
      orderId: "o-column",
      columnMinor: 7_500,
      foldedMinor: 0,
      source: "column",
      deltaMinor: 7_500,
    });
    expect(lines[0]).toBe("refundedMinor drift: read 3 (no log 0), clean 1, writable 1, read-only 1");
    expect(lines.join("\n")).toContain("o-events  column 12000  folded 5000  source events  delta +7000  writable");
    expect(lines.join("\n")).toContain("o-column  column 7500  folded 0  source column  delta +7500  read-only");
  });

  it("names the third shape, and it is outside this population on purpose", () => {
    // `none` is a row whose log never speaks about the figure and whose column carries nothing: the
    // population requires a non-null column, so it cannot appear in the report today. The rule is
    // here so a later cut that widens the population does not find this answering `column` for a row
    // that carries no figure at all.
    expect(provenanceOf(true, 12_000)).toBe("events");
    expect(provenanceOf(false, 7_500)).toBe("column");
    expect(provenanceOf(false, null)).toBe("none");
    expect(driftSet("none", 0, 0)).toBe("clean");
    expect(driftSet("none", 1, 0)).toBe("readOnly");
  });
});

describe("a row that already agrees", () => {
  it("is counted clean and not listed, so the report cannot fill with rows that are already right", async () => {
    const double = prismaDouble(SCHEMA, {
      orders: [{ id: "o-clean", refundedMinor: 3_000, status: "Cancelled" }],
      order_events: [event("o-clean", 1, "refund_settled", { amountMinor: 3_000, refundId: "re_2" })],
    });

    const report = await reportRefundedMinorDrift(double.client, { out });

    expect(report).toEqual({ read: 1, noLog: 0, clean: 1, writable: [], readOnly: [] });
    expect(lines).toEqual(["refundedMinor drift: read 1 (no log 0), clean 1, writable 0, read-only 0"]);
  });
});

describe("a row with a column figure and no log at all", () => {
  it("is counted as outside the population, on its own field, so the summary adds up", async () => {
    // The heal folds a log, so a row with none has no account to compare the column against: folding
    // the identity would report it as drift against a zero nobody wrote. It is not clean either - it
    // was never compared. `noLog` is the field that makes the printed line add up, and this case is
    // the one that would have caught the four numbers not closing.
    const double = prismaDouble(SCHEMA, {
      orders: [
        { id: "o-nolog", refundedMinor: 4_200, status: "Cancelled" },
        { id: "o-clean", refundedMinor: 3_000, status: "Cancelled" },
      ],
      order_events: [event("o-clean", 1, "refund_settled", { amountMinor: 3_000, refundId: "re_2" })],
    });

    const report = await reportRefundedMinorDrift(double.client, { out });

    expect(report).toEqual({ read: 2, noLog: 1, clean: 1, writable: [], readOnly: [] });
    expect(lines).toEqual(["refundedMinor drift: read 2 (no log 1), clean 1, writable 0, read-only 0"]);
  });
});

describe("the pass cannot write", () => {
  it("completes over a db double whose every write throws", async () => {
    const base = prismaDouble(SCHEMA, {
      orders: [
        { id: "o-events", refundedMinor: 12_000, status: "Cancelled" },
        { id: "o-column", refundedMinor: 7_500, status: "Cancelled" },
      ],
      order_events: [
        event("o-events", 1, "refund_settled", { amountMinor: 5_000, refundId: "re_1" }),
        event("o-column", 1, "order_created", {}),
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
    expect(report.writable.map((row) => row.orderId)).toEqual(["o-events"]);
    expect(report.readOnly.map((row) => row.orderId)).toEqual(["o-column"]);
  });
});
