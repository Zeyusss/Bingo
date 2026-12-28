import { transactionView } from "../helpers/interactive-transaction-fixture";
// Row 234: the reconciliation stamp is a lock, not a note.
//
// A stamped order is one a person is deciding about - paid, but its units were
// already given back. The stamp stopped claimableOrderWhere from completing it
// and nothing else, so the lost-webhook sweep cancelled and refunded an order an
// admin had just re-sourced.
//
// One test drives both sweeps in one run, because the feeder and the refund are
// two halves of one path: the abandonment pass flips a stale pending_payment
// order to abandoned (that is what puts it in the intent sweep's set), and the
// intent sweep cancels and refunds it one grace period later. A test per arm
// would pass with the other arm open.
//
// The prisma mock is a small in-memory collection that actually applies the
// where clauses, so a missing filter shows up as a write that happened rather
// than as a shape that looks right. Its matching follows Mongo's rule that a
// bare null does not match an absent column.
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));
// The raw commands this client was asked to run. The version write is one `findAndModify` with a
// `$ifNull` pipeline; a client that does not answer it makes the writer throw inside the transaction
// and the sweep's catch turn that into a refusal, so the cases below would pass on the missing
// method rather than on the code under test. The pin at the end of the file is what keeps that out.
const mockRawCommands: any[] = [];
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    $runCommandRaw: jest.fn(async (command: any) => {
      mockRawCommands.push(command);
      // A row carrying the version the write lands on, not an empty object: the empty one is a row
      // with no version, which is the state the write exists to remove, and nothing here reads it.
      if (command?.findAndModify === "orders") return { value: { stateVersion: 1 } };
      throw new Error(`the double does not model the raw command ${JSON.stringify(command)}`);
    }),
    order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    orders: { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn(), updateMany: jest.fn(), count: jest.fn() },
  },
}));
jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn().mockResolvedValue(true) }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/utils/unsubscribe-token", () => ({ unsubscribeUrlFor: jest.fn().mockReturnValue("https://example.test/u") }));
jest.mock("@packages/libs/ratings/standing-reviews", () => ({ refreshRatingsForOrder: jest.fn() }));
// What the sweep logged, so a case can say the refusal it asserts is not the guard's: the guard's
// sentence names the missing method, and a refusal produced by it is a double failing rather than the
// sweep refusing.
const mockLogCalls: string[] = [];
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({
    info: jest.fn(),
    warning: jest.fn(),
    error: jest.fn((...args: any[]) => {
      mockLogCalls.push(JSON.stringify(args));
    }),
    debug: jest.fn(),
  }),
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { paymentIntents: { retrieve: jest.fn(), cancel: jest.fn() } },
}));
jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({
  releaseReservation: jest.fn().mockResolvedValue({ released: 0, stuck: 0 }),
  RESERVATION_MS: 15 * 60 * 1000,
}));

import prisma from "@packages/libs/prisma";
import { stripe } from "../../apps/order-service/src/controllers/order/shared";
import { queueLostWebhookRefund, sweepAbandonedOrders } from "../../apps/order-service/src/jobs/order-lifecycle.job";
import { recordOrderEventIn } from "../../apps/order-service/src/utils/order-events";

const db = prisma as any;
// The transaction the real client opens: the sweep hands the writer the root, and the writer now
// refuses a handle that can neither open a transaction nor be one.
db.$transaction = jest.fn(async (fn: any) => fn(transactionView(db)));

// The subset of the query shape these sweeps use, with Mongo's semantics: a
// bare null matches an explicit null and never an absent column.
const matches = (doc: any, where: any): boolean => {
  for (const [key, value] of Object.entries(where ?? {})) {
    if (key === "AND") {
      const arms = Array.isArray(value) ? value : [value];
      if (!arms.every((arm: any) => matches(doc, arm))) return false;
      continue;
    }
    if (key === "OR") {
      const arms = Array.isArray(value) ? value : [value];
      if (!arms.some((arm: any) => matches(doc, arm))) return false;
      continue;
    }
    const actual = doc[key];
    const absent = actual === undefined;
    if (value === null) {
      if (absent || actual !== null) return false;
      continue;
    }
    if (value instanceof Date) {
      if (!(actual instanceof Date) || actual.getTime() !== value.getTime()) return false;
      continue;
    }
    if (value && typeof value === "object") {
      if ("isSet" in value) {
        if (value.isSet === false ? !absent : absent) return false;
        continue;
      }
      if ("not" in value) {
        const matchesNot = value.not === null ? !(absent || actual === null) : actual === value.not;
        if (!matchesNot) return false;
        continue;
      }
      if ("lt" in value) {
        if (!(actual instanceof Date) || !(actual.getTime() < (value as any).lt.getTime())) return false;
        continue;
      }
      if ("in" in value) {
        if (!(value as any).in.includes(actual)) return false;
        continue;
      }
      if ("notIn" in value) {
        // Prisma does not match a negated list against an absent column (see
        // packages/libs/mongo/unset.ts), so an absent field is not "not in the
        // list" here: the filters that use it carry their own absent arm.
        if (absent) return false;
        if ((value as any).notIn.includes(actual)) return false;
        continue;
      }
      throw new Error(`the matcher does not model ${JSON.stringify(value)}`);
    }
    if (actual !== value) return false;
  }
  return true;
};

const STAMP = new Date("2026-12-06T08:00:00.000Z");
const HOURS_AGO = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000);

// Its intent is already dead and its window is long gone: the feeder's own
// intent check would abandon this order, so the stamp is the only thing keeping
// it pending. That is what makes removing the abandonment arms show up here.
const stampedPending = () => ({
  id: "order-stamped-pending",
  status: "pending_payment",
  paymentIntentId: "pi_stamped_pending",
  sessionId: "session-a",
  checkoutExpiresAt: HOURS_AGO(2),
  items: [],
  needsReconciliationAt: STAMP,
  reconciliationReason: "Payment captured for an order whose stock is no longer held.",
});

const stampedAbandoned = () => ({
  id: "order-stamped-abandoned",
  status: "abandoned",
  paymentIntentId: "pi_stamped_abandoned",
  sessionId: "session-b",
  checkoutExpiresAt: HOURS_AGO(3),
  items: [],
  needsReconciliationAt: STAMP,
  reconciliationReason: "Payment captured for an order whose stock is no longer held.",
  paidIntentSeenAt: HOURS_AGO(2),
});

// The columns the sweep writes onto this row and the cases below read back. Declared rather than
// inferred, because the fixture is written before the sweep runs: without them the cases compile
// only as long as nothing reads what the sweep wrote, and `typecheck-changed-tests` compiles this
// file whenever a diff touches it.
type AbandonedOrderRow = {
  id: string;
  status: string;
  paymentIntentId: string;
  sessionId: string;
  checkoutExpiresAt: Date;
  items: never[];
  paidIntentSeenAt: Date;
  needsReconciliationAt?: Date;
  refundStatus?: string;
  refundNote?: string;
};

// The control: the same state as the stamped abandoned order, without the stamp.
// The sweep has to cancel this one, or the test proves nothing but that the
// sweep did not run.
const unstampedAbandoned = (): AbandonedOrderRow => ({
  id: "order-unstamped",
  status: "abandoned",
  paymentIntentId: "pi_unstamped",
  sessionId: "session-c",
  checkoutExpiresAt: HOURS_AGO(3),
  items: [],
  paidIntentSeenAt: HOURS_AGO(2),
});

let orders: any[] = [];

beforeEach(() => {
  jest.clearAllMocks();
  orders = [stampedPending(), stampedAbandoned(), unstampedAbandoned()];

  db.orders.findMany.mockImplementation(async ({ where, take }: any) =>
    orders.filter((order) => matches(order, where)).slice(0, take ?? 50),
  );
  db.orders.count.mockImplementation(async ({ where }: any) =>
    orders.filter((order) => matches(order, where)).length,
  );
  db.orders.updateMany.mockImplementation(async ({ where, data }: any) => {
    const hit = orders.filter((order) => matches(order, where));
    for (const order of hit) Object.assign(order, data);
    return { count: hit.length };
  });

  // Per intent, because the two halves of the path need different states: the
  // pending order's intent is dead (so the feeder would abandon it), the two
  // abandoned ones are charged (so the refund path would claim them).
  const intentStatus: Record<string, string> = {
    pi_stamped_pending: "canceled",
    pi_stamped_abandoned: "succeeded",
    pi_unstamped: "succeeded",
  };
  (stripe as any).paymentIntents.retrieve.mockImplementation(async (id: string) => ({
    status: intentStatus[id] ?? "succeeded",
  }));
  (stripe as any).paymentIntents.cancel.mockResolvedValue({});
});

describe("a stamped order under the lifecycle sweep", () => {
  it("is neither abandoned nor refunded, while an unstamped one still is", async () => {
    mockRawCommands.length = 0;
    mockLogCalls.length = 0;
    await sweepAbandonedOrders();

    const pending = orders.find((order) => order.id === "order-stamped-pending")!;
    const abandoned = orders.find((order) => order.id === "order-stamped-abandoned")!;
    const control = orders.find((order) => order.id === "order-unstamped")!;

    // The feeder: a stamped order is never abandoned, so it never enters the
    // intent sweep's set in the first place.
    expect(pending.status).toBe("pending_payment");
    expect(pending.paidIntentSeenAt).toBeUndefined();

    // The refund: a stamped order already abandoned is not cancelled or refunded,
    // even with its intent succeeded and its grace period long gone.
    expect(abandoned.status).toBe("abandoned");
    expect(abandoned.refundStatus).toBeUndefined();
    expect(abandoned.refundNote).toBeUndefined();

    // And the sweep did run: the unstamped order in the same state was cancelled
    // and its refund queued.
    expect(control.status).toBe("Cancelled");
    expect(control.refundStatus).toBe("pending");
    expect((stripe as any).paymentIntents.retrieve).toHaveBeenCalled();

    // And the version moved, which is a side effect the guard cannot produce: it returns before
    // issuing any command, so a client that cannot answer the write leaves this empty while the
    // store above still reads the same - the store alone cannot tell a completed write from a
    // refused one.
    expect(mockRawCommands.filter((command) => command?.findAndModify === "orders").length).toBeGreaterThan(0);
    // And the refusal this case asserts is not the guard's: the guard's sentence names the missing
    // method, so if it was logged the sweep failed on the double rather than refusing the stamped
    // order.
    expect(JSON.stringify(mockLogCalls)).not.toContain("$runCommandRaw");
  });

  // A second run must not change that, because the sweep runs every 15 minutes.
  it("still leaves it alone on the next run", async () => {
    await sweepAbandonedOrders();
    await sweepAbandonedOrders();

    const pending = orders.find((order) => order.id === "order-stamped-pending")!;
    const abandoned = orders.find((order) => order.id === "order-stamped-abandoned")!;
    expect(pending.status).toBe("pending_payment");
    expect(abandoned.status).toBe("abandoned");
    expect(abandoned.refundStatus).toBeUndefined();
  });

  // The row's harder half. The page read and the claim are two statements, so a
  // stamp can land between them: an admin saving a decision while the sweep is
  // mid-grace. The page filter cannot see a stamp that did not exist when it
  // read, so the claim has to re-check it - otherwise the order above passes
  // only because the stamp was already there when the page ran.
  it("does not cancel an order stamped between the page read and the claim", async () => {
    // Typed, not inferred: the case writes the stamp onto this row after the page has read it and
    // then reads back what the sweep wrote, and an inferred literal cannot carry either column.
    const late: AbandonedOrderRow = {
      id: "order-stamp-mid-grace",
      status: "abandoned",
      paymentIntentId: "pi_stamp_mid_grace",
      sessionId: "session-d",
      checkoutExpiresAt: HOURS_AGO(3),
      items: [],
      paidIntentSeenAt: HOURS_AGO(2),
    };
    orders.push(late);

    // The stamp lands after the sweep has paged the row and before it writes:
    // the page returns it unstamped, the live row carries the stamp from then on.
    db.orders.findMany.mockImplementation(async ({ where, take }: any) => {
      const page = orders.filter((row) => matches(row, where)).slice(0, take ?? 50);
      if (page.some((row) => row.id === late.id) && !late.needsReconciliationAt) {
        late.needsReconciliationAt = STAMP;
      }
      return page;
    });

    await sweepAbandonedOrders();

    expect(late.status).toBe("abandoned");
    expect(late.refundStatus).toBeUndefined();
    expect(late.refundNote).toBeUndefined();
  });
});

// The lost-webhook refund writes the order's columns and its log. The row these cases close said the two
// landed separately; the writer now opens the transaction that holds both, so this drives the claim
// rather than reading it, and pins the refusal that makes the first case safe rather than lucky.
describe("the lost-webhook refund writes the columns and the log together", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn() };

  it("opens one transaction with the column write and the event append inside it", async () => {
    const order = {
      _id: { $oid: "0123456789abcdef01234577" },
      id: "0123456789abcdef01234577",
      status: "abandoned",
      paymentIntentId: "pi_lost",
      // Seen charged more than the grace period ago: the first sighting only stamps, and this is the
      // arm that cancels.
      paidIntentSeenAt: new Date(Date.now() - 5 * 60 * 60 * 1000),
    };
    orders = [order];

    // The two writes and the transaction that holds them, in the order they were made. The double's
    // `$transaction` runs the callback against the same collections, so a write issued outside it
    // would be recorded with no open around it.
    const trace: string[] = [];
    const openTransaction = db.$transaction;
    db.$transaction = jest.fn(async (fn: any) => {
      trace.push("open");
      const answer = await fn(transactionView(db));
      trace.push("close");
      return answer;
    });
    const columnWrite = db.orders.updateMany;
    db.orders.updateMany = jest.fn(async (args: any) => {
      trace.push("orders.updateMany");
      return columnWrite(args);
    });
    const append = db.order_events.create;
    db.order_events.create = jest.fn(async (args: any) => {
      trace.push("order_events.create");
      return append(args);
    });

    try {
      const queued = await queueLostWebhookRefund(
        db,
        { id: order.id, paymentIntentId: "pi_lost", paidIntentSeenAt: order.paidIntentSeenAt },
        logger,
      );

      expect(queued).toBe(true);
      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect(trace).toEqual(["open", "orders.updateMany", "order_events.create", "close"]);
      // And the columns it wrote are the cancel, not a stamp: the write and the log are the same
      // fact about the same order.
      const written = db.orders.updateMany.mock.calls[0][0].data;
      expect(written.status).toBe("Cancelled");
      expect(written.refundStatus).toBe("pending");
    } finally {
      db.$transaction = openTransaction;
      db.orders.updateMany = columnWrite;
      db.order_events.create = append;
    }
  });

  // The figure this decision proves: the intent succeeded, so the whole order was paid, and what it
  // still owes is its total less what has already settled. Written with the status that queues it,
  // because a row that lands without a figure is one a person has to price afterwards.
  it("queues the refund with the figure its own decision proves", async () => {
    const order = {
      _id: { $oid: "0123456789abcdef01234588" },
      id: "0123456789abcdef01234588",
      status: "abandoned",
      paymentIntentId: "pi_lost_figure",
      paidIntentSeenAt: new Date(Date.now() - 5 * 60 * 60 * 1000),
    };
    orders = [order];

    const queued = await queueLostWebhookRefund(
      db,
      {
        id: order.id,
        paymentIntentId: "pi_lost_figure",
        paidIntentSeenAt: order.paidIntentSeenAt,
        total: 500,
        // Non-zero on purpose: with a settled figure of 0 this case cannot tell a writer that
        // subtracts what settled from one that records the order total. The figure asserted below
        // is the difference, and dropping the subtraction reds this case.
        refundSettledMinor: 20000,
      },
      logger,
    );

    expect(queued).toBe(true);
    const written = db.orders.updateMany.mock.calls[0][0].data;
    expect(written.refundOwedMinor).toBe(30000);
    expect(written.refundOwedSource).toBe("cap");
    expect(written.refundSettledBaseMinor).toBe(20000);
  });

  it("refuses a handle that can write but cannot open a transaction", async () => {
    // The branch that makes the case above safe: without it the writer would take a plain handle and
    // write the row and the log as two commits, which is the shape this row was filed for.
    const plainHandle = { order_events: db.order_events, orders: db.orders };

    await expect(
      recordOrderEventIn(
        plainHandle,
        { orderId: "order-1", kind: "order_closed", actorType: "system", discriminator: "lost-webhook-refund", data: {} },
        { where: { id: "order-1" }, data: {} },
      ),
    ).rejects.toThrow(/neither a Prisma client nor an interactive transaction/);
  });
});

// The client the sweep is handed has to answer the version write, and this is the case that says so.
// Delete the answer and the stamped-order cases go back to passing on the writer's throw: the sweep's
// catch turns it into a refusal, so nothing they assert changes.
describe("the client the writer is handed", () => {
  it("answers the version write with the row it wrote", async () => {
    mockRawCommands.length = 0;
    const answer: any = await (prisma as any).$runCommandRaw({
      findAndModify: "orders",
      query: { _id: { $oid: "0123456789abcdef01234599" } },
      update: [{ $set: { stateVersion: { $add: [{ $ifNull: ["$stateVersion", 0] }, 1] } } }],
      new: true,
    });

    expect(answer.value.stateVersion).toBe(1);
    expect(mockRawCommands).toHaveLength(1);
  });
});
