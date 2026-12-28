// The admin order's own page carries the same second line the admin orders list does.
//
// The row: the list was fixed and the detail page was not, so an order whose refund the provider
// refused read "Refund by hand" on both screens and only the list said why. The reader of the
// detail page is the admin who acts on the row, which is the test the row sets.
//
// Two things are pinned here, because either one alone would pass while the other was wrong: the
// stamp is in the query for the admin audience (without it the sentence silently disappears, which
// is the defect), and the sentence is derived on the server from the module that owns it rather
// than composed in the page.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findUnique: jest.fn(), findFirst: jest.fn() },
    // The shared accessor reads cases through `aggregateRaw`, so a double with only `findFirst`
    // makes the read throw rather than answer - the fixture class this cut's own sweep could not
    // see, because this spec landed after the cut's base.
    order_cases: { findFirst: jest.fn().mockResolvedValue(null), aggregateRaw: jest.fn().mockResolvedValue([]) },
    order_events: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },
    products: { findMany: jest.fn().mockResolvedValue([]) },
    users: { findUnique: jest.fn().mockResolvedValue(null) },
    shops: { findUnique: jest.fn().mockResolvedValue(null) },
    address: { findUnique: jest.fn().mockResolvedValue(null) },
    discount_codes: { findUnique: jest.fn().mockResolvedValue(null) },
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import prisma from "@packages/libs/prisma";
import { getOrderDetails } from "../../apps/order-service/src/controllers/order";
import { PROVIDER_REFUSED_REFUND_OPERATOR_LINE } from "../../packages/utils/operator-refund-copy";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const row = (extra: Record<string, any> = {}) => ({
  id: "6512a1b2c3d4e5f607182900",
  total: 1000,
  status: "Paid",
  isDeleted: false,
  paymentMethod: "Credit Card",
  platformFeeMinor: 10000,
  createdAt: new Date("2026-12-01T10:00:00.000Z"),
  refundStatus: "manual",
  refundedMinor: 0,
  refundSettledMinor: 0,
  refundUnattributedAt: null,
  refundProviderRefusedAt: new Date("2026-12-05T09:00:00.000Z"),
  needsReconciliationAt: null,
  fundsFrozenAt: null,
  openCaseId: null,
  chargebackLostAt: null,
  chargebackLostMinor: null,
  items: [],
  state: { status: "Paid" },
  stateProjection: null,
  stateVersion: 1,
  userId: null,
  shopId: null,
  ...extra,
});

// Prisma answers with the selected columns only, so the fake does too - which is what makes a
// missing select column fail here instead of looking like a working one.
const selectFrom = (source: Record<string, any>, select?: Record<string, any>) => {
  if (!select) return { ...source };
  const out: Record<string, any> = {};
  for (const key of Object.keys(select)) {
    const spec = select[key];
    if (spec === true) out[key] = source[key];
    else if (spec && typeof spec === "object") out[key] = source[key] ?? null;
  }
  return out;
};

const run = async (source: Record<string, any>, role: "admin" | "buyer" = "admin") => {
  db.orders.findUnique.mockImplementation(async (args: any) => selectFrom(source, args?.select));
  const res = makeRes();
  const next = jest.fn();
  await getOrderDetails(
    { role, params: { id: source.id }, query: {}, user: { id: "u1" } } as any,
    res,
    next,
  );
  if (next.mock.calls.length) throw next.mock.calls[0][0];
  const payload = res.json.mock.calls[0]?.[0]?.order;
  return { payload, select: db.orders.findUnique.mock.calls[0]?.[0]?.select };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.order_cases.findFirst.mockResolvedValue(null);
});

it("says the provider refused the refund on the admin page, from the module that owns the sentence", async () => {
  const { payload, select } = await run(row());

  // The column has to be in the query for this audience. Without it the fake answers undefined and
  // the sentence disappears, which is exactly the defect: the field was not selected.
  expect(select.refundProviderRefusedAt).toBe(true);
  expect(payload.paymentCaveat).toBe(PROVIDER_REFUSED_REFUND_OPERATOR_LINE);
  // And the word above the line is the one the admin list's pill already prints for this row. A
  // refusal is written as `manual` plus the stamp, so a payload carrying the column alone answered
  // "Refund by hand" here while the list answered "Refund blocked" for the same order - two words
  // for one refund on two screens. The detail sends the derived answer now, and this is the caller
  // that proves it: a case that passed `manual_refused` to the reader by hand proved the reader and
  // nothing about what the route sends.
  expect(payload.refundStatus).toBe("manual_refused");
});

it("leaves a hand refund the provider never refused reading as a hand refund", async () => {
  // The other half of the same branch. The derived word is for the refusal only: a row a person
  // queued by hand carries no stamp, so the column's own answer is what goes out. Without this a
  // case asserting the refusal word alone would pass on a route that renamed every hand refund.
  const { payload } = await run(row({ refundProviderRefusedAt: null }));

  expect(payload.refundStatus).toBe("manual");
});

it("says nothing once the refused row has been settled", async () => {
  // The stamp outlives the refusal: the settle writers leave it alone. The line needs the status a
  // refusal leaves behind, so a row that was paid afterwards carries nothing - the same condition
  // the admin list uses, because it is the same module.
  const { payload } = await run(
    row({ refundStatus: "refunded", refundedMinor: 100000, refundSettledMinor: 100000 }),
  );

  expect(payload.paymentCaveat).toBeNull();
});

it("says nothing on a row where no refund was ever attempted", async () => {
  const { payload } = await run(row({ refundStatus: null, refundProviderRefusedAt: null }));

  expect(payload.paymentCaveat).toBeNull();
});

it("says the provider refused the refund on a row it only refused to READ", async () => {
  // The shape the cancel door writes for a permanently unreadable refund: no stamp - nothing was
  // sent, so there is no attempt to record - and the kind saying which refusal this was. The query
  // did not ask for the kind, so `providerRefusalOf` had no stamp to fall back on either and the
  // page said nothing at all on a row where a person has to read the dashboard before paying.
  const { payload, select } = await run(row({ refundProviderRefusedAt: null, refundRefusalKind: "refused_check" }));

  // The column is in the query for this audience. Without it the fake answers undefined and the
  // sentence disappears, which is the defect: the reader was right and nothing fed it.
  expect(select.refundRefusalKind).toBe(true);
  expect(payload.paymentCaveat).toBe(PROVIDER_REFUSED_REFUND_OPERATOR_LINE);
  // The word above the line stays the row's own status, because a refused check is not a refused
  // send: `providerRefusedRefund` excludes it, and the list's pill asks the same reader.
  expect(payload.refundStatus).toBe("manual");
});

it("keeps the refused check's sentence when the sweep's arm wrote a stamp as well", async () => {
  // The other shape: the sweep's permanent-read arm writes the stamp AND the kind. Here the stamp
  // alone used to answer, so the page printed the send's word (`manual_refused`) over the check's
  // line - one refusal named two ways on one page. With the kind read, the word follows it.
  const { payload } = await run(
    row({ refundProviderRefusedAt: new Date("2026-12-05T09:00:00.000Z"), refundRefusalKind: "refused_check" }),
  );

  expect(payload.paymentCaveat).toBe(PROVIDER_REFUSED_REFUND_OPERATOR_LINE);
  expect(payload.refundStatus).toBe("manual");
});
