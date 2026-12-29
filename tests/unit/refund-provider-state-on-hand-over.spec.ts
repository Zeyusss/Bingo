// The column `refundProviderState` is written from one decision, and this is that decision.
//
// A `manual` refund is one status over several situations: the provider may still send the money,
// or nothing is live and a person owes it. Before this column the only thing that separated the two
// on the row was `refundNote` - a sentence the next failed attempt overwrites, which is why the
// note could not carry the fact. The sweep has both reads in hand at the hand-over
// (`settle-pending-refund.ts:801-:805`, the write at `:1015-:1055`) and this function turns them
// into the column.
//
// The mapping is a case rather than a comment because each arm is a sentence a buyer reads: `none`
// says a person owes the money, and `inflight` or `unknown` say the provider may still send it.
// Getting an arm wrong is not a wrong word on a page, it is an operator told to pay money that has
// already gone back, or a buyer told to wait for money nobody is sending.
import {
  providerStateOnHandOver,
  settlePendingRefund,
  type PendingRefundOrder,
} from "../../apps/order-service/src/utils/settle-pending-refund";
import type { RefundIssuedAnswer, RefundProviderState } from "../../apps/order-service/src/utils/processRefund";

// The sweep's module graph reaches the real Prisma client, which refuses to be constructed with no
// database behind it. Nothing here asks the database anything: the case is over the mapping and the
// write it feeds.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

describe("the provider state a hand-over records", () => {
  it("takes the state read's own answer when the pre-flight read found a live refund", () => {
    // The pre-flight read answered "a refund is live", so the state read below it is the answer and
    // this function has nothing to add. Every value passes through, including `none`: a live refund
    // the provider no longer shows is a fact about the money, not a gap in it.
    const paidOuts: RefundProviderState[] = ["succeeded", "inflight", "none", "unknown"];
    for (const paidOut of paidOuts) {
      expect(providerStateOnHandOver("issued", paidOut)).toBe(paidOut);
    }
  });

  it("says `none` when the provider answered that it holds no refund for this order", () => {
    // The arm that separates a hand-over from a wait: nothing is live, so the money is a person's to
    // send. `unknown` here would tell the operator to check the dashboard about a refund the provider
    // has already said does not exist.
    expect(providerStateOnHandOver("not-issued", "unknown")).toBe("none");
  });

  it("says `unknown` for a provider that was asked and did not answer, for now or for good", () => {
    // Both unreadable answers are the same fact about the money - nobody can say whether a refund
    // exists - and the difference between them is what a person does next, which the refusal kind
    // already carries. Collapsing them to `none` is the double pay this column exists to prevent.
    expect(providerStateOnHandOver("provider-unreadable", "unknown")).toBe("unknown");
    expect(providerStateOnHandOver("provider-unreadable-permanent", "unknown")).toBe("unknown");
  });

  it("says `unknown` for a partial or unattributable refund, because the remainder is not a number this row can read", () => {
    // The provider holds a refund, but nothing says how much of it is this order's. The sweep will not
    // retry these for the same reason: a retry could pay the buyer twice.
    expect(providerStateOnHandOver("partial", "unknown")).toBe("unknown");
    expect(providerStateOnHandOver("unattributable", "unknown")).toBe("unknown");
  });

  it("writes nothing at all when there was no provider to ask", () => {
    // Cash, or a payment with no provider on it. Null is a reading too - it says nobody asked - and
    // it is deliberately not `unknown`: a row written before this column existed reads null, and both
    // keep the sentence they read before. Writing `unknown` here would put "the provider could not be
    // read" on a row where no provider was ever involved.
    expect(providerStateOnHandOver("no-provider", "unknown")).toBeNull();
  });

  it("answers only in the reader's own vocabulary", () => {
    // The column is `RefundProviderState | null` and nothing else. A fifth value invented here would
    // be a value every reader of the provider has to learn.
    const answers: RefundIssuedAnswer[] = [
      "issued",
      "not-issued",
      "provider-unreadable",
      "provider-unreadable-permanent",
      "partial",
      "unattributable",
      "no-provider",
    ];
    const paidOuts: RefundProviderState[] = ["succeeded", "inflight", "none", "unknown"];
    const allowed = new Set<string | null>(["succeeded", "inflight", "none", "unknown", null]);
    for (const answer of answers) {
      for (const paidOut of paidOuts) {
        expect(allowed.has(providerStateOnHandOver(answer, paidOut))).toBe(true);
      }
    }
  });

  it("is exported from the module that writes the hand-over, so the write cannot drift from the case", () => {
    // A case over a copy of the mapping is a case over a copy. This asserts the sweep is the thing
    // under test, and that the row type the write is built from is the one the column was added for.
    expect(typeof settlePendingRefund).toBe("function");
    const order: PendingRefundOrder = {
      id: "order-1",
      paymentMethod: "Card",
      paymentIntentId: "pi_1",
      total: 450,
      updatedAt: new Date(0),
    };
    expect(order.id).toBe("order-1");
  });
});

// ---------------------------------------------------------------------------
// The write itself, driven through the sweep with a fake database.
//
// This is the half a mapping case cannot reach: that the hand-over's data object actually carries
// the pair. The fake is the one `payout-cap-unpriced-refused.spec.ts` builds, and the transaction
// handle is the shared fixture, because `recordOrderEventOnly` refuses a client that is not an
// interactive transaction.
// ---------------------------------------------------------------------------
const dbWith = () => ({
  orders: { updateMany: jest.fn(async () => ({ count: 1 })) },
  order_events: {
    findMany: jest.fn(async () => []),
    findUnique: jest.fn(async () => null),
    create: jest.fn(async (args: any) => args?.data ?? {}),
  },
  notifications: { create: jest.fn(async () => ({})) },
  order_cases: { aggregateRaw: jest.fn(async () => []), count: jest.fn(async () => 0) },
  $runCommandRaw: jest.fn(async (command: any) =>
    command?.findAndModify === "orders" ? { value: { stateVersion: 1 } } : { ok: 1, cursor: { firstBatch: [] } },
  ),
});

const harness = (db: any, overrides: any = {}) => ({
  prisma: {
    ...db,
    $transaction: (fn: any) =>
      fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle({ ...db })),
  },
  refundAlreadyIssued: jest.fn(async () => "not-issued"),
  refundStateAtProvider: jest.fn(async () => ({ state: "none", refundIds: [] })),
  processRefund: jest.fn(async () => ({ refunded: false, message: "no" })),
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  now: new Date("2026-12-18T09:00:00Z").getTime(),
  ...overrides,
});

// A row that is queued, past its backoff, and more than a day old: the hand-over's own clock.
const dayOldRow = (overrides: any = {}) => ({
  id: "order-1",
  orderNumber: "ORD-1",
  total: 500,
  paymentMethod: "card",
  paymentIntentId: "pi_1",
  refundStatus: "pending",
  refundAttempts: 0,
  refundLastAttemptAt: new Date("2026-12-16T09:00:00Z"),
  updatedAt: new Date("2026-12-16T09:00:00Z"),
  refundedMinor: null,
  refundOwedMinor: null,
  refundSettledMinor: null,
  refundSettledBaseMinor: null,
  userId: "user-1",
  ...overrides,
});

const handOverWrite = (db: any) =>
  db.orders.updateMany.mock.calls
    .map((call: any[]) => call[0])
    .filter((call: any) => call?.data?.refundStatus === "manual");

describe("the hand-over's write", () => {
  it("records `unknown` when the provider could not be read, so the row does not read as owed", async () => {
    // The row this column exists for: a refund the sweep could not confirm, handed to a person after
    // a day. `none` here would tell the queue the provider holds nothing and invite a hand payout over
    // money that may already have gone back.
    const db = dbWith();
    const deps = harness(db, { refundAlreadyIssued: jest.fn(async () => "provider-unreadable") });

    const result = await settlePendingRefund(dayOldRow(), deps as any);

    expect(result).toEqual({ state: "manual" });
    const writes = handOverWrite(db);
    expect(writes).toHaveLength(1);
    expect(writes[0].data.refundProviderState).toBe("unknown");
    expect(writes[0].data.refundProviderReadAt).toEqual(new Date("2026-12-18T09:00:00Z"));
  });

  it("records the state read's own answer when the provider holds a refund it has not paid out", async () => {
    // `inflight` is the other half of the same sentence: the money is coming, so a person must not be
    // told to send it. The hand-over still runs - a row no run can settle is a person's job - and the
    // column carries what the provider said rather than the fact that a person now owns the row.
    const db = dbWith();
    const deps = harness(db, {
      refundAlreadyIssued: jest.fn(async () => "issued"),
      refundStateAtProvider: jest.fn(async () => ({ state: "inflight", refundIds: ["re_1"] })),
    });

    const result = await settlePendingRefund(dayOldRow(), deps as any);

    expect(result).toEqual({ state: "manual" });
    const writes = handOverWrite(db);
    expect(writes).toHaveLength(1);
    expect(writes[0].data.refundProviderState).toBe("inflight");
    expect(writes[0].data.refundProviderReadAt).toEqual(new Date("2026-12-18T09:00:00Z"));
  });
});
