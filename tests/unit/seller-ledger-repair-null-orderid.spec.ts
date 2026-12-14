// The repair pass and a ledger row that carries no order.
//
// Both ledger-side arms select rows and hand `row.orderId` to `orders.findUnique`, which throws
// "Argument `id` must not be null" for a row that has none. The ledger legitimately holds rows
// with no order - the withdrawal entries have none - so the shape is real even while no writer
// emits a money row without one. Before the filters, sixteen such rows produced sixteen errors
// per pass, which is an error counter that climbs on a scheduled job nobody reads.
//
// The fix is a filter on each selection plus one counted line per pass, and this file pins the
// two things that could go wrong quietly: a filter that drops the whole page instead of the row,
// and a counter that counts pages instead of rows. The fixture below puts two null-orderId rows
// on one page with a real row, and the count has to answer 2 while the real row is still
// repaired.
jest.mock("@packages/libs/logs/structured-logger", () => {
  // Only methods the real structured logger has: tests/unit/logger-mock-surface.spec.ts exists
  // to catch a mock that invents one, which is how a typo passes as a passing suite.
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  ORDER_LEDGER_SELECT: {},
  syncSellerLedgerForOrder: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
}));
// The suite hung rather than failed: something under the repair pass imports
// packages/libs/redis, that module opens a real client at load, the client never connects in
// a unit run, and its reconnecting handler at packages/libs/redis/index.ts:44 keeps the event
// loop alive until Jest's per-case timeout fires. The same spec hangs on master's own tree, so
// the change that exposed it did not cause it.
//
// The mock answers the two methods this path actually reaches, not none and not thirteen. The
// repair pass calls recordReconciliation (seller-ledger-repair.job.ts:469) to queue a withheld
// chargeback debit, and that call reads and writes through Redis: hget then hset. Stubbing only
// the connection would leave hget undefined, the call would throw, and the throw is swallowed
// twice - reconciliation-queue.ts:88-94 catches around the hget and treats a failure as "no
// existing record", and the hset that follows reaches the job's own catch at :476, which only
// logs. Two reconciliation records the real pass writes would disappear and this file would
// stay green. So hset is a named mock and the case below asserts it was called.
const mockHset = jest.fn(async () => 1);
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    hget: jest.fn(async () => null),
    hset: mockHset,
    on: jest.fn(),
    quit: jest.fn(async () => "OK"),
  },
}));

jest.mock("@packages/libs/prisma", () => {
  const state: any = { rows: [] };
  // Measured on a replica set: `orderId: null` matches only an explicit null,
  // `orderId: { isSet: false }` only a row where the field is absent, and `not: null` excludes
  // both. A fake that maps absent to null answers a query the real client answers differently,
  // in the direction that hides the defect - which is why this models the difference.
  const isAbsent = (row: any) => row.orderId === undefined;
  const isNull = (row: any) => row.orderId === null;
  const matches = (row: any, where: any) => {
    if (!where) return true;
    if (where.entryType !== undefined && row.entryType !== where.entryType) return false;
    if (where.direction !== undefined && row.direction !== where.direction) return false;
    // The filter this file is about. A fake that ignored it could not tell a row filter from a
    // page filter, which is exactly the failure being pinned.
    if (where.orderId && where.orderId.not === null && (isAbsent(row) || isNull(row))) return false;
    if (where.orderId && where.orderId.isSet === false && !isAbsent(row)) return false;
    if (where.orderId === null && !isNull(row)) return false;
    if (where.AND && !where.AND.every((clause: any) => matches(row, clause))) return false;
    if (where.OR && !where.OR.some((clause: any) => matches(row, clause))) return false;
    return true;
  };
  return {
    __esModule: true,
    default: {
      orders: { findMany: jest.fn(async () => []), findUnique: jest.fn(async () => null) },
      chargeback_disputes: { findMany: jest.fn(async () => []) },
      ledger_entries: {
        findMany: jest.fn(async (args: any) => state.rows.filter((row: any) => matches(row, args?.where))),
        findUnique: jest.fn(async () => null),
        count: jest.fn(async (args: any) => state.rows.filter((row: any) => matches(row, args?.where)).length),
      },
      __state: state,
    },
  };
});

import prisma from "@packages/libs/prisma";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { syncSellerLedgerForOrder } from "../../apps/order-service/src/utils/seller-ledger-write";
import { repairSellerLedger } from "../../apps/order-service/src/jobs/seller-ledger-repair.job";

const db = prisma as any;
const state = db.__state;
const sync = syncSellerLedgerForOrder as jest.Mock;
const logger = createLogger("test") as any;

const earning = { id: "row-earning", entryType: "sale_earning", direction: "credit", orderId: "order-1", amountMinor: 8000 };
const debit = { id: "row-debit", entryType: "chargeback_loss", direction: "debit", orderId: "order-1", amountMinor: 7920, idempotencyKey: "order:order-1:chargeback" };
const nullDebit = { id: "row-null-debit", entryType: "chargeback_loss", direction: "debit", orderId: null, amountMinor: 500, idempotencyKey: "fixture:null" };
const nullEarning = { id: "row-null-earning", entryType: "sale_earning", direction: "credit", orderId: null, amountMinor: 500 };
// The shape the schema invites: a field the movement does not have is absent, not null. The real
// client counts it in neither `orderId: null` nor `not: null`, so a count that does not name it
// separately would skip it silently.
const absentDebit = { id: "row-absent-debit", entryType: "chargeback_loss", direction: "debit", amountMinor: 700 };

beforeEach(() => {
  jest.clearAllMocks();
  state.rows = [];
  sync.mockResolvedValue({ written: [], skipped: "", refusals: [] });
  db.orders.findUnique.mockResolvedValue(null);
});

it("counts every row with no order on one page, absent or null, and still repairs the row that has one", async () => {
  state.rows = [earning, debit, nullDebit, nullEarning, absentDebit];

  const result = await repairSellerLedger();

  // Rows, not pages: one page carries three rows with no order - two explicit nulls and one
  // where the field is absent - and the answer is 3. A count that named only `orderId: null`
  // would answer 2 here and skip the absent row silently, which is what the replica set showed.
  expect(result.moneyRowsWithNoOrder).toBe(3);
  // The filter is on the selection, so the real row is still examined rather than dropped with
  // the page: the arm reads that order's dispute rows. (It then refuses the credit, because a
  // per-order debit with no dispute row has nothing saying it was won - that is the arm's own
  // judgment, and it is not what this file is about.)
  expect(db.chargeback_disputes.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ where: expect.objectContaining({ orderId: "order-1" }) }),
  );
  expect(sync).not.toHaveBeenCalled();
  // Nothing was ever read for a null id.
  for (const call of db.orders.findUnique.mock.calls) {
    expect(call[0].where.id).not.toBeNull();
  }
  // The reconciliation record this pass writes really is written, under the key the sweep reads,
  // naming this order, with the arm's own kind - and the write resolved rather than rejecting into
  // the catch that only logs. `toHaveBeenCalled` alone did not say that: a mock whose hset throws
  // is still a mock whose hset was called, so the failure the comment above describes stayed green.
  // These two assertions are what go red when hset rejects, and when the record moves to another
  // key, another event id, or another kind.
  expect(mockHset).toHaveBeenCalledWith(
    "stripe-reconciliation:pending",
    "seller-ledger-repair:legacy-chargeback:order-1",
    expect.stringContaining('"kind":"legacy-chargeback-debit-withheld"'),
  );
  await expect(mockHset.mock.results[0].value).resolves.toBe(1);
  // One line per pass, not one per row, and not an error. The pass logs other warnings - the
  // chargeback arm's own refusal among them - so the assertion is about this line, matched by
  // its message.
  const counted = logger.warning.mock.calls.filter((call: any[]) =>
    String(call[0]).includes("carry no order"),
  );
  expect(counted).toHaveLength(1);
  expect(String(counted[0][0])).toContain("3 rows of a money type carry no order: skipped, this needs a person.");
  expect(result.errors).toBe(0);
});

it("answers 0 when every money row names its order", async () => {
  state.rows = [earning, debit];

  const result = await repairSellerLedger();

  expect(result.moneyRowsWithNoOrder).toBe(0);
  expect(logger.warning.mock.calls.filter((call: any[]) => String(call[0]).includes("carry no order"))).toHaveLength(0);
});
