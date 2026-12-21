// Row 1442: the unattended refund sweep must not pay a cancelled order whose refund a
// person already paid by hand.
//
// The row's shape is ordinary on a cash launch. A hand payout nobody recorded leaves the
// order at Cancelled with `refundStatus: "pending"` - the exact pair the sweep selects - so
// the sweep issues the order's share, the buyer is paid twice, and only the provider-side
// payment is on the record.
//
// The selector is read here rather than asserted as a shape, and then applied to rows,
// because the guard is a population: what matters is that a declared order is not in it.
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

jest.mock("@packages/libs/lifecycle", () => ({
  __esModule: true,
  scheduleJob: (_name: string, _expression: string, handler: unknown) => handler,
}));

jest.mock("@packages/libs/job-runs", () => ({
  __esModule: true,
  recordJobRun: jest.fn(),
  recordJobStart: jest.fn(),
  clearJobStart: jest.fn(),
  refreshJobStart: jest.fn(),
  runningHeartbeatOf: () => ({ heartbeatMs: 60_000 }),
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { orders: { findMany: jest.fn(), updateMany: jest.fn(), count: jest.fn(), findUnique: jest.fn() } },
}));

jest.mock("@packages/libs/cron-lock", () => ({
  __esModule: true,
  acquireCronLock: jest.fn().mockResolvedValue(false),
}));

jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));

jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { paymentIntents: { retrieve: jest.fn(), cancel: jest.fn() } },
}));

jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({
  releaseReservation: jest.fn(),
  RESERVATION_MS: 15 * 60 * 1000,
}));

const {
  pendingRefundSweepWhere,
} = require("../../apps/order-service/src/jobs/order-lifecycle.job");

const DAY = 24 * 60 * 60 * 1000;

/** A row the sweep would act on if nothing excluded it. */
const sweepable = (over: Record<string, unknown> = {}) => ({
  status: "Cancelled",
  refundStatus: "pending",
  updatedAt: new Date(Date.now() - 2 * DAY),
  needsReconciliationAt: null,
  fundsFrozenAt: null,
  openCaseId: null,
  chargebackLostAt: null,
  chargebackLostMinor: null,
  handPayoutUnrecordedDeclaredAt: null,
  ...over,
});

/**
 * Apply the sweep's selector to a row, clause by clause.
 *
 * This is deliberately a small interpreter rather than a general one: it understands the
 * four clauses the selector is made of and throws on anything else, so a clause added to
 * the selector without being taught here fails the suite rather than passing it by being
 * ignored.
 */
const selected = (row: Record<string, any>, checkAfter: Date): boolean => {
  const where: any = pendingRefundSweepWhere(checkAfter);
  if (where.status !== undefined && row.status !== where.status) return false;
  // The status clause is an OR now: a row is in the population when its status names a refund in
  // the machine, or when it carries a cap and no status at all. Taught here rather than ignored,
  // because a clause the interpreter does not understand is a clause the suite passes by.
  if (Array.isArray(where.OR)) {
    if (!where.OR.some((arm: any) => matchClause(row, arm))) return false;
  }
  const inList = where.refundStatus?.in;
  if (inList && !inList.includes(row.refundStatus)) return false;
  if (where.updatedAt?.lt && !(row.updatedAt < where.updatedAt.lt)) return false;
  return (where.AND ?? []).every((clause: any) => matchClause(row, clause));
};

/** One clause, which may itself be an AND or an OR of clauses. */
const matchClause = (row: Record<string, any>, clause: any): boolean => {
  if (clause && typeof clause === "object" && Array.isArray(clause.AND)) {
    return clause.AND.every((inner: any) => matchClause(row, inner));
  }
  if (clause && typeof clause === "object" && Array.isArray(clause.OR)) {
    return clause.OR.some((arm: any) => matchClause(row, arm));
  }
  return matchLeaf(row, clause);
};

const matchLeaf = (row: Record<string, any>, leaf: any): boolean => {
  if (!leaf || typeof leaf !== "object") return false;
  const keys = Object.keys(leaf);
  if (keys.length !== 1) throw new Error(`unexpected clause shape: ${JSON.stringify(leaf)}`);
  const field = keys[0];
  const want = leaf[field];
  const value = row[field];
  if (want === null) return value === null || value === undefined;
  if (want && typeof want === "object") {
    if ("isSet" in want) return (value !== null && value !== undefined) === want.isSet;
    if ("in" in want) return Array.isArray(want.in) && want.in.includes(value);
    if ("not" in want) return value !== null && value !== undefined && value !== want.not;
    if ("lt" in want) return value instanceof Date && value < want.lt;
    if ("lte" in want) return typeof value === "number" && value <= want.lte;
    if ("gt" in want) return typeof value === "number" && value > want.gt;
    throw new Error(`unexpected clause value: ${JSON.stringify(want)}`);
  }
  return value === want;
};

describe("the refund sweep and the owed-and-unread row", () => {
  const checkAfter = new Date(Date.now() - DAY);

  it("selects a cancelled row that carries a cap and no refund status", () => {
    // The shape a cancel door writes when it could not read the provider: the figure is owed and no
    // status names it, so no queue lists it and nothing else would ever ask the provider about it.
    expect(selected(sweepable({ refundStatus: null, refundOwedMinor: 10_000 }), checkAfter)).toBe(true);
  });

  it("does not select the same row when it carries no owed figure", () => {
    // The arm is the figure, not the absence of a status: a cancelled row with nothing owed and no
    // status is the shape that means "nothing to send", and sweeping it would ask the provider about
    // money nobody says is owed.
    expect(selected(sweepable({ refundStatus: null, refundOwedMinor: null }), checkAfter)).toBe(false);
    expect(selected(sweepable({ refundStatus: null, refundOwedMinor: 0 }), checkAfter)).toBe(false);
  });

  it("still leaves the declared hand payout out, on either arm", () => {
    const declared = new Date(Date.now() - 60_000);
    expect(
      selected(sweepable({ refundStatus: null, refundOwedMinor: 10_000, handPayoutUnrecordedDeclaredAt: declared }), checkAfter),
    ).toBe(false);
  });
});

describe("the refund sweep and a declared hand payout", () => {
  const checkAfter = new Date(Date.now() - DAY);

  it("selects a cancelled order whose pending refund nobody has declared", () => {
    expect(selected(sweepable(), checkAfter)).toBe(true);
  });

  it("does not select the same order once a person declares the payout went by hand", () => {
    expect(selected(sweepable({ handPayoutUnrecordedDeclaredAt: new Date() }), checkAfter)).toBe(false);
  });

  it("treats a row written before the column existed as never declared", () => {
    const row = sweepable();
    delete (row as any).handPayoutUnrecordedDeclaredAt;
    expect(selected(row, checkAfter)).toBe(true);
  });

  it("still refuses the row for the reasons it already refused", () => {
    expect(selected(sweepable({ needsReconciliationAt: new Date() }), checkAfter)).toBe(false);
    expect(selected(sweepable({ fundsFrozenAt: new Date() }), checkAfter)).toBe(false);
    expect(selected(sweepable({ openCaseId: "case_1" }), checkAfter)).toBe(false);
    expect(selected(sweepable({ chargebackLostAt: new Date() }), checkAfter)).toBe(false);
  });

  it("keeps a row that is not the shape the sweep acts on out of the population", () => {
    expect(selected(sweepable({ status: "Delivered" }), checkAfter)).toBe(false);
    expect(selected(sweepable({ refundStatus: "refunded" }), checkAfter)).toBe(false);
  });
});
