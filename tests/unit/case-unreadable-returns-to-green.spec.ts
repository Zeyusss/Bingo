// The two arms of "an unreadable case, and the way back to green".
//
// The row this covers says a case document that will not convert produces an incident nobody can see,
// and that the sweep records a non-success every fifteen minutes with no consumer for the list. The
// incident record landed in #1843 with sending off; `recordVerifiedRepair` in the same module is the
// exit, and nothing calls it. Before any screen exists, these cases answer the question the screen
// depends on: does a repair return the sweep to green, and can a closed incident hide a document that
// still does not convert?
//
// The store below models the database rather than answering what it is told, because the fact under
// test is a conversion failure: a document missing a required column throws on a full read and reads
// fine when only `id` is selected. A mocked findMany cannot be in both states, and a case built on one
// would assert the fixture instead of the behaviour.
import { transactionView } from "../helpers/interactive-transaction-fixture";

jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
// The module imports the client for its default argument; nothing in these cases uses that default,
// every call passes its own store. The double stands in so the import does not construct a client.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import { unset } from "@packages/libs/mongo/unset";
import { readCasePage } from "../../apps/order-service/src/utils/case-page-read";
import {
  NO_REPAIR,
  recordVerifiedRepair,
  reportUnreadableCase,
} from "../../apps/order-service/src/utils/case-unreadable-incidents";

// The failure Prisma raises on a document it cannot convert: the row's own field, named the way
// conversionFieldOf reads it.
const conversionFailure = (field: string, code: "P2032" | "P2023" = "P2032") => {
  const error: any = new Error(
    code === "P2023"
      ? `Inconsistent column data: Failed to convert '"not-a-date-mizan-1901"' to 'DateTime' for the field '${field}'.`
      : `Error converting field "${field}" of expected non-nullable type "String", found incompatible value of "null"`,
  );
  error.code = code;
  return error;
};

type Doc = Record<string, any>;

// What a document needs to convert. A document without it is the shape the row is about.
const REQUIRED = "helpRequestId";

const matches = (where: any, row: Doc): boolean => {
  for (const [key, want] of Object.entries(where ?? {})) {
    if (key === "AND") {
      if (!(want as any[]).every((one) => matches(one, row))) return false;
      continue;
    }
    if (key === "OR") {
      if (!(want as any[]).some((one) => matches(one, row))) return false;
      continue;
    }
    const value = row[key];
    if (want && typeof want === "object" && !Array.isArray(want)) {
      const w: any = want;
      if ("isSet" in w) {
        const set = value !== null && value !== undefined;
        if (w.isSet !== set) return false;
        continue;
      }
      if ("in" in w && !(w.in as any[]).includes(value)) return false;
      if ("notIn" in w && (w.notIn as any[]).includes(value)) return false;
      if ("not" in w && value === w.not) return false;
      if ("gte" in w && !(value >= w.gte)) return false;
      if ("lte" in w && !(value <= w.lte)) return false;
      if ("equals" in w && value !== w.equals) return false;
      continue;
    }
    // A plain null does not match an absent field - the rule unset.ts documents, and the reason
    // every optional-column filter goes through it.
    if (want === null) {
      if (value !== null) return false;
      continue;
    }
    if (value !== want) return false;
  }
  return true;
};

const store = () => {
  const cases: Doc[] = [];
  const incidents: Doc[] = [];
  const events: Doc[] = [];
  let seq = 0;
  const id = (prefix: string) => `${prefix}-${++seq}`;

  // A full read converts the document; an id-only read does not. That is the asymmetry the sweep's
  // page reader is built on, and the one a mock gets wrong by answering both the same way.
  const convert = (rows: Doc[], select: any) => {
    const idOnly = select && Object.keys(select).length === 1 && select.id;
    if (idOnly) return rows.map((row) => ({ id: row.id }));
    for (const row of rows) {
      if (!row[REQUIRED]) throw conversionFailure(REQUIRED);
    }
    return rows.map((row) => ({ ...row }));
  };

  const client: any = {
    order_cases: {
      findMany: async ({ where, select, take }: any = {}) =>
        convert(cases.filter((row) => matches(where ?? {}, row)), select).slice(0, take ?? undefined),
      findUnique: async ({ where, select }: any = {}) => {
        const row = cases.find((one) => one.id === where?.id);
        if (!row) return null;
        const [converted] = convert([row], select);
        return converted ?? null;
      },
    },
    case_events: {
      create: async ({ data, select }: any) => {
        const row = { id: id("event"), ...data };
        events.push(row);
        return select ? { id: row.id } : { ...row };
      },
      findFirst: async ({ where, select }: any = {}) => {
        const rows = events
          .filter((row) => matches(where ?? {}, row))
          .sort((a, b) => b.at.getTime() - a.at.getTime());
        const row = rows[0];
        if (!row) return null;
        return select ? { id: row.id, at: row.at } : { ...row };
      },
    },
    case_unreadable_incidents: {
      create: async ({ data, select }: any) => {
        const row = { id: id("incident"), firstSeenAt: data.observedAt, ...data };
        incidents.push(row);
        return select ? { id: row.id } : { ...row };
      },
      findFirst: async ({ where }: any = {}) => {
        const row = incidents.find((one) => matches(where ?? {}, one));
        return row ? { ...row } : null;
      },
      updateMany: async ({ where, data }: any) => {
        const hit = incidents.filter((row) => matches(where ?? {}, row));
        for (const row of hit) Object.assign(row, data);
        return { count: hit.length };
      },
    },
    // The once-only guarantee is the deployed index, so the store answers with the shape the module
    // asks for rather than with a yes.
    $runCommandRaw: async () => ({
      cursor: { firstBatch: [{ name: "caseId_1_repairEventId_1", key: { caseId: 1, repairEventId: 1 }, unique: true }] },
    }),
    $transaction: async (fn: any) => fn(transactionView(client)),
  };

  return { client, cases, incidents, events };
};

const unreadableCase = (db: ReturnType<typeof store>, caseId: string) => {
  // The document as the database holds it: the required column was never written.
  db.cases.push({ id: caseId, orderId: "order-1", status: "open", openedAt: new Date("2026-12-01T00:00:00Z") });
};

const repair = (db: ReturnType<typeof store>, caseId: string) => {
  const row = db.cases.find((one) => one.id === caseId);
  if (row) row[REQUIRED] = "help-request-1";
};

const page = (db: ReturnType<typeof store>) =>
  readCasePage(db.client, { where: { status: "open" }, take: 25 });

const report = (db: ReturnType<typeof store>, caseId: string, now: Date) =>
  reportUnreadableCase({
    db: db.client,
    now,
    runId: "run-1",
    observation: { caseId, field: REQUIRED, step: "due" },
  });

describe("an unreadable case, and the way back to green", () => {
  it("returns the sweep to green when the repair lands, without anyone touching the job", async () => {
    const db = store();
    unreadableCase(db, "case-broken");

    // The break: the page cannot convert it, and it is named rather than silently dropped.
    const broken = await page(db);
    expect(broken.unreadable.map((one: any) => one.id)).toEqual(["case-broken"]);
    expect(broken.rows).toEqual([]);

    const written = await report(db, "case-broken", new Date("2026-12-15T09:00:00Z"));
    expect(written.status).toBe("opened");
    expect(db.incidents).toHaveLength(1);

    // The repair lands, and the module records it only because the document converts now.
    repair(db, "case-broken");
    const repaired = await recordVerifiedRepair({
      db: db.client,
      caseId: "case-broken",
      adminId: "admin-1",
      note: "restored the help request id from the request that opened the case",
      now: new Date("2026-12-15T09:30:00Z"),
    });
    expect(repaired.ok).toBe(true);
    expect(db.incidents[0].resolvedAt).toEqual(new Date("2026-12-15T09:30:00Z"));

    // The next pass reads the page cleanly: the case is a row, and nothing is named as unreadable.
    const after = await page(db);
    expect(after.unreadable).toEqual([]);
    expect(after.rows.map((one: any) => one.id)).toEqual(["case-broken"]);

    // And a report over the same document writes nothing, because there is nothing to report. This
    // is the arm that says the green comes from the document converting, not from the row being
    // closed: the report path asks the document, not the incident.
    const again = await report(db, "case-broken", new Date("2026-12-15T09:45:00Z"));
    expect(again.status).toBe("no_longer_unreadable");
    expect(db.incidents).toHaveLength(1);
  });

  it("still names the case on the next pass when an incident was closed without a repair", async () => {
    const db = store();
    unreadableCase(db, "case-broken");
    await report(db, "case-broken", new Date("2026-12-15T09:00:00Z"));
    expect(db.incidents).toHaveLength(1);

    // The state the model must not be able to hide behind: the row is closed, the document still
    // does not convert. Nothing in the codebase does this - recordVerifiedRepair refuses - so the
    // store is written to directly, which is the only way to reach it.
    db.incidents[0].resolvedAt = new Date("2026-12-15T09:10:00Z");
    db.incidents[0].resolutionNote = "closed by hand";

    const after = await page(db);
    expect(after.unreadable.map((one: any) => one.id)).toEqual(["case-broken"]);
    expect(after.rows).toEqual([]);

    // The report path is driven by the document, so a closed row does not silence it: it asks the
    // document first and answers that it is still unreadable rather than that it has been handled.
    const again = await report(db, "case-broken", new Date("2026-12-15T09:45:00Z"));
    expect(again.status).not.toBe("no_longer_unreadable");
  });

  it("refuses to record a repair for a document that still does not convert", async () => {
    const db = store();
    unreadableCase(db, "case-broken");

    const refused = await recordVerifiedRepair({
      db: db.client,
      caseId: "case-broken",
      adminId: "admin-1",
      note: "looks fine to me",
    });

    expect(refused.ok).toBe(false);
    expect(String((refused as any).reason)).toContain("still does not convert");
    expect(db.events).toHaveLength(0);
  });

  // The code the driver raises, at the question the sweep asks before it opens an incident: a case
  // it cannot read answers true, so the pass records a failure instead of throwing on the row it is
  // there to name.
  it("answers true for a P2023, so the sweep records a failure rather than throwing", async () => {
    const { stillUnreadable } = require("../../apps/order-service/src/utils/case-unreadable-incidents");
    const db = {
      order_cases: {
        findUnique: jest.fn(async () => {
          throw conversionFailure("openedAt", "P2023");
        }),
      },
    };

    await expect(stillUnreadable(db, "case-1")).resolves.toBe(true);
  });

  // And at the repair: a document that still does not convert is the module's own refusal, in the
  // module's words, not the driver's message quoted at an admin.
  it("refuses a repair for a P2023 in the module's words, not the driver's", async () => {
    const db = {
      order_cases: {
        findUnique: jest.fn(async () => {
          throw conversionFailure("openedAt", "P2023");
        }),
      },
      case_events: { create: jest.fn() },
      case_unreadable_incidents: { updateMany: jest.fn() },
      $transaction: jest.fn(),
    };

    const refused = await recordVerifiedRepair({
      db: db as any,
      caseId: "case-1",
      adminId: "admin-1",
      note: "checked by hand",
    });

    expect(refused.ok).toBe(false);
    expect(String((refused as any).reason)).toContain("still does not convert");
    expect(String((refused as any).reason)).not.toContain("Failed to convert");
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("refuses to record a repair for a case that does not exist", async () => {
    const db = store();

    const refused = await recordVerifiedRepair({
      db: db.client,
      caseId: "case-that-never-existed",
      adminId: "admin-1",
      note: "recorded against an id that is not a case",
    });

    expect(refused.ok).toBe(false);
    expect(String((refused as any).reason)).toContain("no case exists");
    expect(db.events).toHaveLength(0);
  });

  it("refuses to record a repair with no note saying what was done", async () => {
    const db = store();
    unreadableCase(db, "case-broken");
    repair(db, "case-broken");

    const refused = await recordVerifiedRepair({
      db: db.client,
      caseId: "case-broken",
      adminId: "admin-1",
      note: "   ",
    });

    expect(refused.ok).toBe(false);
    expect(String((refused as any).reason)).toContain("a repair needs a note");
    expect(db.events).toHaveLength(0);
  });

  it("closes only the rows that are still open, so a repair cannot rewrite history", async () => {
    // The filter is `unset("resolvedAt")`, and this is the arm that makes it load-bearing: a plain
    // `resolvedAt: null` matches no row written without the column at all, so the repair would be
    // recorded while the incident stayed open.
    const db = store();
    unreadableCase(db, "case-broken");
    await report(db, "case-broken", new Date("2026-12-15T09:00:00Z"));
    expect(db.incidents[0]).not.toHaveProperty("resolvedAt");
    repair(db, "case-broken");

    const repaired = await recordVerifiedRepair({
      db: db.client,
      caseId: "case-broken",
      adminId: "admin-1",
      note: "restored the id",
      now: new Date("2026-12-15T09:30:00Z"),
    });

    expect(repaired.ok).toBe(true);
    expect((repaired as any).closed).toBe(1);
    expect(unset("resolvedAt")).toEqual({ OR: [{ resolvedAt: null }, { resolvedAt: { isSet: false } }] });
    expect(NO_REPAIR).toBe("none");
  });
});
