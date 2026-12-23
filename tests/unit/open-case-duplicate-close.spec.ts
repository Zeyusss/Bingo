import {
  closeDuplicateCase,
  closeDuplicatesOnOrder,
  DUPLICATE_CLOSE_REASON,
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
    orders: { findUnique: async () => order },
    case_events: {
      create: async ({ data }: any) => {
        events.push(data);
        return data;
      },
    },
  };
  return { client, updates, events };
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
