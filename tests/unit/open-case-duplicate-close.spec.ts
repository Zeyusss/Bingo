import fs from "node:fs";
import path from "node:path";
import {
  closeDuplicateCase,
  closeDuplicatesOnOrder,
  DUPLICATE_CLOSE_REASON,
  OPEN_CASE_SELECT,
} from "../../scripts/lib/open-case-duplicate-close.js";

// The collapse that lets the one-open-case index build.
//
// The rule has three arms and each one is a case below, because the arms are the whole of it: a
// moneyed case wins whatever its age, none moneyed takes the earliest, and two moneyed is a
// refusal rather than a choice. The close is driven too - the status, the reason and the event -
// because "closed through the writer" is a claim about what the row says afterwards.
type Row = { id: string; orderId?: string; status: string; openedAt: Date; fundsFrozenAt?: Date | null };

const makeClient = (rows: Row[], order: { id: string; refundOwedMinor?: number | null } | null) => {
  const updates: Array<{ id: string; data: any }> = [];
  const events: any[] = [];
  const pointerMoves: Array<{ where: any; data: any }> = [];
  const byId = new Map(rows.map((row) => [row.id, { ...row }]));
  const client = {
    order_cases: {
      findMany: async ({ where }: any) =>
        rows
          .filter((row) => String(row.orderId) === String(where.orderId) && where.status.in.includes(row.status))
          .map((row) => ({ ...row })),
      findUnique: async ({ where }: any) => {
        const row = byId.get(String(where.id));
        return row ? { ...row } : null;
      },
      update: async ({ where, data }: any) => {
        updates.push({ id: String(where.id), data });
        const row = byId.get(String(where.id));
        if (row) Object.assign(row, { status: data.status, closeReason: data.closeReason });
        return { ...row };
      },
    },
    orders: {
      findUnique: async () => order,
      updateMany: async ({ where, data }: any) => {
        pointerMoves.push({ where, data });
        return { count: 1 };
      },
    },
    case_events: {
      create: async ({ data }: any) => {
        events.push(data);
        return data;
      },
    },
  };
  return { client, updates, events, pointerMoves };
};

const open = (id: string, openedAt: string, extra: Partial<Row> = {}): Row => ({
  id,
  orderId: "order-1",
  status: "open",
  openedAt: new Date(openedAt),
  ...extra,
});

describe("collapsing the open cases on one order", () => {
  it("keeps the case that holds money, whatever its age - moneyed first", async () => {
    const moneyed = open("case-moneyed", "2026-12-02T10:00:00Z", { fundsFrozenAt: new Date("2026-12-02T10:00:00Z") });
    const empty = open("case-empty", "2026-12-01T10:00:00Z");
    const { client, updates } = makeClient([moneyed, empty], { id: "order-1", refundOwedMinor: 0 });

    const result = await closeDuplicatesOnOrder(client, "order-1");

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.keptCaseId).toBe("case-moneyed");
    expect(updates.map((one) => one.id)).toEqual(["case-empty"]);
  });

  it("keeps the case that holds money - empty first", async () => {
    // The same rule with the creation order swapped, so the arm is read rather than the list order.
    const empty = open("case-empty", "2026-12-01T10:00:00Z");
    const moneyed = open("case-moneyed", "2026-12-02T10:00:00Z", { fundsFrozenAt: new Date("2026-12-02T10:00:00Z") });
    const { client, updates } = makeClient([empty, moneyed], { id: "order-1", refundOwedMinor: 0 });

    const result = await closeDuplicatesOnOrder(client, "order-1");

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.keptCaseId).toBe("case-moneyed");
    expect(updates.map((one) => one.id)).toEqual(["case-empty"]);
  });

  it("keeps the earliest when none holds money", async () => {
    const later = open("case-later", "2026-12-03T10:00:00Z");
    const earlier = open("case-earlier", "2026-12-01T10:00:00Z");
    const { client, updates } = makeClient([later, earlier], { id: "order-1", refundOwedMinor: 0 });

    const result = await closeDuplicatesOnOrder(client, "order-1");

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.keptCaseId).toBe("case-earlier");
    expect(updates.map((one) => one.id)).toEqual(["case-later"]);
  });

  it("reads the order's refundOwedMinor as money, and then refuses rather than choosing", async () => {
    // Two cases, neither frozen, and the order still owes a refund: both are moneyed, so the
    // script does not pick one. Nothing is written.
    const first = open("case-a", "2026-12-01T10:00:00Z");
    const second = open("case-b", "2026-12-02T10:00:00Z");
    const { client, updates, events } = makeClient([first, second], { id: "order-1", refundOwedMinor: 2500 });

    const result = await closeDuplicatesOnOrder(client, "order-1");

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("more_than_one_holds_money");
    expect(result.moneyed.sort()).toEqual(["case-a", "case-b"]);
    expect(updates).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  it("is a no-op on an order that already holds one open case", async () => {
    const { client, updates, events } = makeClient([open("case-only", "2026-12-01T10:00:00Z")], { id: "order-1" });

    const result = await closeDuplicatesOnOrder(client, "order-1");

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.keptCaseId).toBe("case-only");
    expect(result.closed).toHaveLength(0);
    expect(updates).toHaveLength(0);
    expect(events).toHaveLength(0);
  });
});

describe("the order's pointer after a collapse", () => {
  it("moves openCaseId off the case that was closed and onto the one that was kept", async () => {
    // The sweep follows this pointer (case-sweep.job.ts:543). Aimed at the loser, it sees a case
    // that is not open, calls the release, and the release clears the order's mark because the
    // pointer still names that case - so the order ends unfrozen and unpointed while the kept case
    // is still open. The conditional update is the whole of the fix, and this case is what reds
    // when it is removed.
    const moneyed = open("case-moneyed", "2026-12-02T10:00:00Z", { fundsFrozenAt: new Date("2026-12-02T10:00:00Z") });
    const empty = open("case-empty", "2026-12-01T10:00:00Z");
    const { client, pointerMoves } = makeClient([moneyed, empty], { id: "order-1", refundOwedMinor: 0 });

    const result = await closeDuplicatesOnOrder(client, "order-1");

    expect(result.ok).toBe(true);
    expect(pointerMoves).toHaveLength(1);
    expect(pointerMoves[0]).toEqual({
      where: { id: "order-1", openCaseId: "case-empty" },
      data: { openCaseId: "case-moneyed" },
    });
  });

  it("leaves the pointer alone when it already names the case that was kept", async () => {
    // The update is conditional on the old value, so a pointer that is already right is not
    // rewritten - and a concurrent reopen that moved it is not overwritten either.
    const moneyed = open("case-moneyed", "2026-12-02T10:00:00Z", { fundsFrozenAt: new Date("2026-12-02T10:00:00Z") });
    const empty = open("case-empty", "2026-12-01T10:00:00Z");
    const { client, pointerMoves } = makeClient([moneyed, empty], { id: "order-1", refundOwedMinor: 0 });

    await closeDuplicatesOnOrder(client, "order-1");

    // The where names the closed case, so the database decides: a pointer already on the kept case
    // matches nothing and is left as it is.
    expect(pointerMoves[0].where.openCaseId).toBe("case-empty");
    expect(pointerMoves[0].data.openCaseId).toBe("case-moneyed");
  });

  it("does not move the pointer when there was nothing to collapse", async () => {
    const { client, pointerMoves } = makeClient([open("case-only", "2026-12-01T10:00:00Z")], { id: "order-1" });

    await closeDuplicatesOnOrder(client, "order-1");

    expect(pointerMoves).toHaveLength(0);
  });
});

describe("the fields the collapse selects", () => {
  it("names only fields the model actually has", () => {
    // The stub client ignores the select, so a key that does not exist on `order_cases` passes
    // every case in this file and every typecheck (the module is JavaScript) and fails on the first
    // real call with a PrismaClientValidationError. `createdAt` did exactly that on master: the
    // model has `openedAt` and no `createdAt`, so `closeDuplicatesOnOrder` threw before it read
    // anything, for every order. This is the case that reds when a select names a field the model
    // does not have.
    const schema = fs.readFileSync(path.resolve(__dirname, "../../prisma/schema.prisma"), "utf8");
    const model = schema.slice(schema.indexOf("model order_cases {"));
    const body = model.slice(0, model.indexOf("\n}"));
    const declared = new Set(
      [...body.matchAll(/^\s{2}([A-Za-z_][A-Za-z0-9_]*)\s+/gm)].map((match) => match[1]),
    );
    expect(declared.size).toBeGreaterThan(20);
    for (const field of Object.keys(OPEN_CASE_SELECT)) {
      expect(declared.has(field)).toBe(true);
    }
  });
});

describe("closing one case as a duplicate", () => {
  it("writes the status, the reason and one event naming the case that was kept", async () => {
    const { client, updates, events } = makeClient([open("case-dup", "2026-12-01T10:00:00Z")], null);

    const result = await closeDuplicateCase(client, { caseId: "case-dup", keptCaseId: "case-kept" });

    expect(result).toEqual({ ok: true, alreadyClosed: false, keptCaseId: "case-kept" });
    expect(updates[0].data.status).toBe("closed");
    expect(updates[0].data.closeReason).toBe(DUPLICATE_CLOSE_REASON);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      caseId: "case-dup",
      kind: "closed",
      fromStatus: "open",
      toStatus: "closed",
      reasonCode: "duplicate",
      metadata: { keptCaseId: "case-kept" },
    });
    expect(String(events[0].note)).toContain("case-kept");
  });

  it("does not close a case twice, and does not write a second event", async () => {
    const { client, updates, events } = makeClient([{ ...open("case-dup", "2026-12-01T10:00:00Z"), status: "closed" }], null);

    const result = await closeDuplicateCase(client, { caseId: "case-dup", keptCaseId: "case-kept" });

    expect(result).toEqual({ ok: true, alreadyClosed: true });
    expect(updates).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  it("refuses a case that is not open, rather than hiding a decision", async () => {
    const { client, updates } = makeClient([{ ...open("case-decided", "2026-12-01T10:00:00Z"), status: "decided" }], null);

    const result = await closeDuplicateCase(client, { caseId: "case-decided", keptCaseId: "case-kept" });

    expect(result).toEqual({ ok: false, reason: "not_open", status: "decided" });
    expect(updates).toHaveLength(0);
  });
});
