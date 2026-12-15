// The operator's list of unreadable cases, and the one action it offers.
//
// The row this serves: an unreadable case document produced an incident nobody could see, and the
// sweep recorded a non-success every quarter hour with no consumer for the list. #1843 wrote the
// record; these cases cover the reader and the exit, which is the half that makes the record worth
// having.
//
// Two things here are load-bearing rather than decorative: the list filters on `unset("resolvedAt")`,
// because a row written by the sweep never carried the column and a plain null filter would return an
// empty list on every database that has ever reported a case; and the stored value of the broken field
// is read raw, because the typed client is the thing refusing the document.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { order_cases: { findUnique: jest.fn(), aggregateRaw: jest.fn() }, case_unreadable_incidents: { findMany: jest.fn(), count: jest.fn() } },
}));
jest.mock("../../apps/order-service/src/utils/case-unreadable-incidents", () => ({
  recordVerifiedRepair: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import { recordVerifiedRepair } from "../../apps/order-service/src/utils/case-unreadable-incidents";
import {
  listUnreadableCases,
  recordCaseRepair,
} from "../../apps/order-service/src/controllers/order/case-unreadable";

const db = prisma as any;
const repair = recordVerifiedRepair as unknown as jest.Mock;

const makeRes = () => {
  const res: any = { statusCode: 0, body: undefined };
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((body: any) => {
    res.body = body;
    return res;
  });
  return res;
};

const incident = (over: Record<string, any> = {}) => ({
  id: "incident-1",
  caseId: "case-1",
  field: "helpRequestId",
  step: "due",
  observedAt: new Date("2026-12-15T09:00:00Z"),
  runId: "run-1",
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  db.case_unreadable_incidents.findMany.mockResolvedValue([incident()]);
  db.case_unreadable_incidents.count.mockResolvedValue(1);
  db.order_cases.findUnique.mockResolvedValue({ id: "case-1", orderId: "order-1" });
  // The stored value as the raw projection returns it: the field was never written.
  db.order_cases.aggregateRaw.mockResolvedValue([{ _id: { $oid: "case-1" } }]);
});

describe("the unreadable cases an operator is shown", () => {
  it("asks for the open rows with the filter a sweep-written row answers", async () => {
    const res = makeRes();
    await listUnreadableCases({ query: {} } as any, res, jest.fn());

    const where = db.case_unreadable_incidents.findMany.mock.calls[0][0].where;
    // `unset("resolvedAt")` and not a plain null: the sweep never writes the column, so a plain null
    // matches nothing and the list would be empty on every database that has ever reported a case.
    expect(where).toEqual({ AND: [{ OR: [{ resolvedAt: null }, { resolvedAt: { isSet: false } }] }] });
  });

  it("shows the case, the order, the field and the stored value", async () => {
    const res = makeRes();
    await listUnreadableCases({ query: {} } as any, res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(res.body.incidents).toHaveLength(1);
    const [row] = res.body.incidents;
    expect(row.caseId).toBe("case-1");
    expect(row.orderId).toBe("order-1");
    expect(row.field).toBe("helpRequestId");
    // Absent rather than null: the column was never written, which is a different repair from a
    // write that landed empty.
    expect(row.storedValue).toEqual({ value: null, absent: true });
    expect(res.body.pagination.total).toBe(1);
  });

  it("says the stored value could not be read instead of showing it as empty", async () => {
    db.order_cases.aggregateRaw.mockRejectedValue(new Error("the pipeline was refused"));
    const res = makeRes();
    await listUnreadableCases({ query: {} } as any, res, jest.fn());

    expect(res.body.incidents[0].storedValue.error).toContain("could not be read");
    expect(res.body.incidents[0].storedValue).not.toHaveProperty("value");
  });

  it("still lists the incident when the order cannot be read", async () => {
    // The order is a convenience for reaching the case; a document whose order column is also broken
    // must not take the row off the list.
    db.order_cases.findUnique.mockRejectedValue(new Error("Error converting field \"orderId\""));
    const res = makeRes();
    await listUnreadableCases({ query: {} } as any, res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(res.body.incidents[0].orderId).toBeNull();
  });
});

describe("the repair, which is the only exit", () => {
  const call = async (body: any = { note: "restored the id" }, id = "case-1") => {
    const res = makeRes();
    const next = jest.fn();
    await recordCaseRepair({ params: { id }, body, user: { id: "admin-1" } } as any, res, next);
    return { res, next };
  };

  it("records the repair through the module and reports what it closed", async () => {
    repair.mockResolvedValue({ ok: true, repairEventId: "event-1", closed: 2 });
    const { res } = await call();

    expect(repair).toHaveBeenCalledWith(
      expect.objectContaining({ caseId: "case-1", adminId: "admin-1", note: "restored the id" }),
    );
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ success: true, repairEventId: "event-1", closed: 2 });
  });

  it("refuses with the module's own words when the document still does not convert", async () => {
    repair.mockResolvedValue({ ok: false, reason: "the case still does not convert, so there is nothing verified to record" });
    const { res } = await call();

    // 409, and the sentence that says which refusal it was: a generic 400 would hide whether the case
    // is missing or still broken.
    expect(res.statusCode).toBe(409);
    expect(JSON.stringify(res.body)).toContain("still does not convert");
  });

  it("refuses a repair with no note, because the note is what the record is worth", async () => {
    repair.mockResolvedValue({ ok: false, reason: "a repair needs a note saying what was done" });
    const { res } = await call({ note: "   " });

    expect(res.statusCode).toBe(409);
    expect(JSON.stringify(res.body)).toContain("a repair needs a note");
  });
});
