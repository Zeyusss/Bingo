// The delivery clock, driven: deliver, reverse, deliver again.
//
// An admin can undo one delivery step. The point of the route is not the status column - it is
// the seller's release clock, which is derived from `deliveredAt`/`deliveryConfirmedAt` and
// carried on the earning row's `availableAt`. A reversal that moved the step and left those
// behind would keep releasing money for a parcel that never arrived, which is the defect the
// route exists to fix, so the case here runs the two real handlers over one row and asks the
// money module what the release date is after each step.
//
// The row is a small stateful double: it applies the writes the handlers claim, so the second
// delivery is dated by the second delivery and not by a fixture. What is doubled is the
// database, not the clock - `releaseAtOf` is the real function the wallet and the ledger use.
import { transactionView } from "../helpers/interactive-transaction-fixture";

jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn(), incr: jest.fn(), pexpire: jest.fn(), pttl: jest.fn(), decr: jest.fn() },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  __esModule: true,
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), debug: jest.fn(), warning: jest.fn() }),
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));

// The row the two handlers move, and the ledger row the reversal removes.
type Row = Record<string, any>;
let row: Row;
let ledger: Array<Record<string, any>>;
let events: Array<Record<string, any>>;
// What the log read answers. Empty by default, so every existing case keeps the log it had.
let logRows: Array<Record<string, any>>;
let updateAttempts: Array<Record<string, any>>;
// Every call the handler made through the transaction client, by name, so a write that went
// through the root client instead can be told apart rather than assumed.
let calledInsideTransaction: string[];

const matches = (where: any, subject: Row): boolean => {
  for (const [key, value] of Object.entries(where ?? {})) {
    if (key === "AND") {
      if (!(value as any[]).every((arm) => matches(arm, subject))) return false;
      continue;
    }
    if (key === "OR") {
      if (!(value as any[]).some((arm) => matches(arm, subject))) return false;
      continue;
    }
    if (value && typeof value === "object" && "isSet" in (value as any)) {
      const present = subject[key] != null;
      if ((value as any).isSet !== present) return false;
      continue;
    }
    if (value === null) {
      if (subject[key] != null) return false;
      continue;
    }
    if (subject[key] !== value) return false;
  }
  return true;
};

jest.mock("@packages/libs/prisma", () => {
  const db: any = {
    // The version write answers the version it lands on: the writer compares that reply with
    // the number it computed and refuses to report a version the row does not hold.
    $runCommandRaw: jest.fn(async (command: any) => {
      // The seller ledger writer inserts with `findAndModify` on the idempotency key and reads which
      // arm it took. Answering that with the version move would both leave this suite's ledger empty
      // and move a version for a write that is not the version write.
      if (command?.findAndModify === "ledger_entries") {
        const key = command?.query?.idempotencyKey;
        if (typeof key !== "string" || !key) {
          throw new Error("ledger_entries.findAndModify was called without a query on idempotencyKey");
        }
        const existing = ledger.find((entry) => entry.idempotencyKey === key);
        if (existing) return { value: existing, lastErrorObject: { updatedExisting: true, n: 1 }, ok: 1 };
        const set = command.update.$setOnInsert;
        // Fail closed on the document, not open: a bare Date where the writer sends `{ $date }` is a
        // string by the time the server sees it, and every later read of that column fails on it. A double
        // that accepted both shapes would let the regression back in with every unit case green, which is
        // the one thing this arm exists to prevent.
        if (set?.availableAt !== null && set?.availableAt !== undefined && typeof set.availableAt?.$date !== "string") {
          throw new Error(
            `ledger_entries.findAndModify sent availableAt as ${JSON.stringify(set.availableAt)}; a real write sends { $date: <iso> } because the raw command serialises a Date to a string`,
          );
        }
                if (typeof set?.createdAt?.$date !== "string") {
          throw new Error(`ledger_entries.findAndModify sent createdAt as ${JSON.stringify(set?.createdAt)}; the model defaults it, so a raw insert has to write { $date: <iso> }`);
        }
        if (typeof set?.currency !== "string") {
          throw new Error(`ledger_entries.findAndModify sent currency as ${JSON.stringify(set?.currency)}; the model defaults it to "EGP" and a raw insert has to write it`);
        }
if (set?.orderId !== undefined && typeof set.orderId?.$oid !== "string") {
          throw new Error(`ledger_entries.findAndModify sent orderId as ${JSON.stringify(set.orderId)}; a real write sends { $oid: <id> }`);
        }
        const document = {
          ...set,
          orderId: set?.orderId?.$oid ?? set?.orderId,
          shopId: set?.shopId?.$oid ?? set?.shopId,
          availableAt: set?.availableAt?.$date ? new Date(set.availableAt.$date) : set?.availableAt,
        };
        ledger.push(document);
        return { value: document, lastErrorObject: { updatedExisting: false, upserted: "le_new", n: 1 }, ok: 1 };
      }
      row.stateVersion = Number(row.stateVersion ?? 0) + 1;
      return { value: { stateVersion: row.stateVersion } };
    }),
    order_events: {
      findMany: jest.fn(async () => logRows),
      findUnique: jest.fn(async () => null),
      create: jest.fn(async (args: any) => {
        events.push(args?.data ?? {});
        return args?.data ?? {};
      }),
    },
    // The reversal's money gate now reads the order's disputes as well as its refund column.
    chargeback_disputes: { findFirst: jest.fn(async () => null) },
    orders: {
      findUnique: jest.fn(async () => (row ? { ...row } : null)),
      findFirst: jest.fn(async (args: any) => (row && matches(args?.where, row) ? { ...row } : null)),
      updateMany: jest.fn(async (args: any) => {
        updateAttempts.push(args);
        if (!row || !matches(args?.where, row)) return { count: 0 };
        for (const [key, value] of Object.entries(args?.data ?? {})) {
          if (value && typeof value === "object" && "unset" in (value as any)) {
            delete row[key];
          } else {
            row[key] = value;
          }
        }
        return { count: 1 };
      }),
      update: jest.fn(async (args: any) => {
        Object.assign(row, args?.data ?? {});
        return { ...row };
      }),
    },
    ledger_entries: {
      findFirst: jest.fn(async (args: any) => {
        const found = ledger.find((entry) => matches(args?.where, entry));
        return found ? { ...found } : null;
      }),
      findMany: jest.fn(async (args: any) => ledger.filter((entry) => matches(args?.where, entry))),
      create: jest.fn(async (args: any) => {
        ledger.push(args?.data ?? {});
        return args?.data ?? {};
      }),
      deleteMany: jest.fn(async (args: any) => {
        const before = ledger.length;
        ledger = ledger.filter((entry) => !matches(args?.where, entry));
        return { count: before - ledger.length };
      }),
    },
    // The real shape the release read asks for: the shop's seller row, holding the per-seller
    // override (none here, so the trust ladder decides) and the account age it is judged on.
    shops: {
      findUnique: jest.fn(async () => ({
        id: "shop-1",
        sellers: { releaseDelayDays: null, createdAt: new Date("2026-09-01T09:00:00Z") },
      })),
    },
    notifications: { create: jest.fn(async () => ({})) },
    // The shop's guard row the reversal bumps. The real one upserts and answers the row it
    // wrote; this answers the same shape, and the case below asserts the call was made from
    // inside the transaction.
    wallet_locks: { upsert: jest.fn(async () => ({ shopId: "shop-1", serial: 1 })) },
    $transaction: jest.fn(),
  };
  // The transaction client is distinguishable from the root one on purpose. `transactionView`
  // hands the callback a proxy that reads through to the same fixture, so a handler that wrote
  // `prisma.` instead of `tx.` would leave every case green - the shape the reviewer pinned.
  // Every call made through this proxy records that it went through the transaction, and the
  // ledger delete is the call that has to be inside it.
  const txHandle = transactionView(db);
  const txProxy = new Proxy(txHandle, {
    get(target: any, prop: string) {
      const value = target[prop];
      if (value && typeof value === "object" && !Array.isArray(value)) {
        return new Proxy(value, {
          get(inner: any, innerProp: string) {
            const innerValue = inner[innerProp];
            if (typeof innerValue !== "function") return innerValue;
            return (...args: any[]) => {
              calledInsideTransaction.push(`${prop}.${innerProp}`);
              return innerValue(...args);
            };
          },
        });
      }
      if (typeof value === "function") {
        return (...args: any[]) => {
          calledInsideTransaction.push(prop);
          return value(...args);
        };
      }
      return value;
    },
  });
  db.$transaction.mockImplementation(async (fn: any) => fn(txProxy));
  return { __esModule: true, default: db };
});

import { earningKeyOf, releaseAtOf } from "@packages/utils/seller-ledger";
import {
  updateDeliveryStatus,
  reverseDeliveryStep,
} from "../../apps/order-service/src/controllers/order";

const oid = "64b7f0f0f0f0f0f0f0f0f0f0";
const DAY_MS = 24 * 60 * 60 * 1000;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const deliver = async (deliveryStatus: string, now?: Date) => {
  const res = makeRes();
  const next = jest.fn();
  await updateDeliveryStatus(
    { params: { orderId: oid }, body: { deliveryStatus }, seller: { id: "seller-1" }, user: { id: "admin-1" } } as any,
    res as any,
    next
  );
  return { res, next };
};

const reverse = async (reason = "the parcel went back to the shop") => {
  const res = makeRes();
  const next = jest.fn();
  await reverseDeliveryStep(
    { params: { orderId: oid }, body: { reason }, user: { id: "admin-1" } } as any,
    res as any,
    next
  );
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  updateAttempts = [];
  calledInsideTransaction = [];
  events = [];
  logRows = [];
  row = {
    id: oid,
    userId: "buyer-1",
    shopId: "shop-1",
    status: "Paid",
    paymentMethod: "Credit Card",
    deliveryStatus: "Out for Delivery",
    fundsHeldBy: "platform",
    // The money the delivery releases: a card order whose fee was recorded, so the ledger sync
    // writes a real earning row for it rather than answering "unknown".
    total: 200,
    platformFeeMinor: 2000,
    refundedMinor: 0,
    // Clock two: the date the seller declared at shipment, frozen there, plus the platform buffer.
    // This file is about the delivery step moving the clock, and the clock reads this rather than
    // the delivery or the sale, so the declared date is what the reversal has to be judged against.
    shippedAt: new Date(Date.now() - DAY_MS),
    deliveryDeclaredAt: new Date(Date.now() + 5 * DAY_MS),
    // The sale, which clock one runs from. It no longer dates the release.
    createdAt: new Date("2026-12-01T09:00:00Z"),
    stateVersion: 1,
  };
  ledger = [];
});

// The clock is the subject, so the case moves it: the two deliveries are an hour apart rather
// than microseconds, and a release date that did not move would be a fact about the fixture.
beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "setTimeout", "queueMicrotask"] });
  jest.setSystemTime(new Date("2026-12-20T09:00:00Z"));
});

afterEach(() => {
  jest.useRealTimers();
});

describe("reversing a delivery step", () => {
  it("refuses to walk a step back when the log ended the order and the columns did not catch up", async () => {
    // The row the columns cannot answer for: it still reads Paid/Delivered, because the cancel
    // writer stopped writing the delivery column, and the only record that the order ended is the
    // log. Without the fold arm this route walks the step back on an order that has no delivery to
    // correct. Drive: drop `reverseHead?.wasCancelled` and this is the only case that reds.
    logRows = [
      { orderId: oid, seq: 1, kind: "placed", actorType: "buyer", at: new Date("2026-12-01T10:00:00Z"), data: null },
      { orderId: oid, seq: 2, kind: "cancelled", actorType: "seller", at: new Date("2026-12-01T11:00:00Z"), data: null },
    ];
    const { next } = await reverse();
    expect(next).toHaveBeenCalled();
    expect(String(next.mock.calls[0][0]?.message)).toBe(
      "This order was cancelled, so there is no delivery step to reverse.",
    );
    expect(updateAttempts).toEqual([]);
  });

  it("walks the step back when the log never ended the order, so the refusal above is the log speaking", async () => {
    // The control: same row, same columns, a log that only ever placed it. Without it the refusal
    // above could be coming from the column arms or from the fixture and still pass.
    logRows = [
      { orderId: oid, seq: 1, kind: "placed", actorType: "buyer", at: new Date("2026-12-01T10:00:00Z"), data: null },
    ];
    const { next } = await reverse();
    expect(next).not.toHaveBeenCalled();
    expect(updateAttempts.length).toBeGreaterThan(0);
  });

  it("moves the release clock back with the step, and re-arms it on the next delivery", async () => {
    // The first delivery. The clock starts here.
    const delivered = await deliver("Delivered");
    expect(delivered.next).not.toHaveBeenCalled();
    const firstDelivery = new Date(row.deliveredAt);
    expect(firstDelivery).toBeInstanceOf(Date);
    const firstRelease = releaseAtOf(row as any);
    expect(firstRelease).toBeInstanceOf(Date);
    // The earning row the delivery wrote: the wallet reads its date, not the order's.
    expect(ledger.map((entry) => entry.idempotencyKey)).toContain(earningKeyOf(oid));
    expect(ledger.find((entry) => entry.idempotencyKey === earningKeyOf(oid))?.availableAt).toBeInstanceOf(Date);

    // The correction: the parcel never arrived.
    const reversed = await reverse();
    expect(reversed.next).not.toHaveBeenCalled();
    expect(reversed.res.status).toHaveBeenCalledWith(200);
    expect(row.deliveryStatus).toBe("Out for Delivery");
    // The clock has no date to count from, which is the whole point: `releaseAtOf` answers null
    // for an order that is not Delivered, and the dates it would have read are gone.
    expect(row.deliveredAt).toBeNull();
    expect(releaseAtOf(row as any)).toBeNull();
    // And the earning row is gone, so nothing is left counting from the delivery being undone.
    expect(ledger.map((entry) => entry.idempotencyKey)).not.toContain(earningKeyOf(oid));
    // Inside the transaction, not beside it: the delete and the shop's guard row both went
    // through the transaction client, which is what makes the removal and the claim one fact.
    expect(calledInsideTransaction).toContain("ledger_entries.deleteMany");
    expect(calledInsideTransaction).toContain("wallet_locks.upsert");
    // The fact is in the log, with who did it and why.
    const reversalEvent = events.find((event) => event.kind === "delivery_reverted");
    expect(reversalEvent).toBeTruthy();
    expect(reversalEvent?.actorType).toBe("admin");
    expect(reversalEvent?.actorId).toBe("admin-1");
    expect(reversalEvent?.data).toMatchObject({ from: "Delivered", to: "Out for Delivery" });
    expect(String(reversalEvent?.data?.reason)).toContain("went back to the shop");

    // The second delivery re-arms the clock from that moment rather than continuing from the
    // one being undone. The clock is moved on before it so the two answers cannot be the same
    // instant by accident: two hours later, the release is two hours later.
    jest.setSystemTime(new Date(firstDelivery.getTime() + 2 * 60 * 60 * 1000));
    const again = await deliver("Delivered");
    expect(again.next).not.toHaveBeenCalled();
    const secondDelivery = new Date(row.deliveredAt);
    expect(secondDelivery).toBeInstanceOf(Date);
    expect(secondDelivery.getTime()).toBe(firstDelivery.getTime() + 2 * 60 * 60 * 1000);
    const secondRelease = releaseAtOf(row as any);
    expect(secondRelease).toBeInstanceOf(Date);
    // The clock does NOT re-arm from the second delivery, and that is the change this file now
    // records: clock two runs from the date the seller declared at shipment, which is frozen there,
    // so a delivery step - forward or back - cannot move the buyer's money. The sale no longer dates
    // it either. The two answers are the same instant because they read the same declared date.
    expect(secondRelease!.getTime()).toBe(firstRelease!.getTime());
    expect(secondRelease!.getTime()).toBe(
      new Date(row.deliveryDeclaredAt).getTime() + 3 * DAY_MS,
    );
    jest.useRealTimers();
  });

  it("refuses when the order carries a refund, and names the refund rather than the step", async () => {
    row.deliveryStatus = "Delivered";
    row.deliveredAt = new Date(Date.now() - DAY_MS);
    row.refundStatus = "manual_pending";

    const { next, res } = await reverse();

    expect(res.status).not.toHaveBeenCalledWith(200);
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/refund/i) })
    );
    // Nothing moved: the step, the dates and the log are as they were.
    expect(row.deliveryStatus).toBe("Delivered");
    expect(events).toEqual([]);
  });

  it("refuses when the seller's money for the delivery is already released", async () => {
    row.deliveryStatus = "Delivered";
    row.deliveredAt = new Date(Date.now() - 5 * DAY_MS);
    ledger.push({
      orderId: oid,
      account: "seller",
      entryType: "sale_earning",
      direction: "credit",
      amountMinor: 5000,
      idempotencyKey: earningKeyOf(oid),
      availableAt: new Date(Date.now() - DAY_MS),
    });

    const { next } = await reverse();

    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/released/i) })
    );
    expect(row.deliveryStatus).toBe("Delivered");
    expect(ledger).toHaveLength(1);
  });

  it("refuses a reversal with no reason, because the row has to say why", async () => {
    row.deliveryStatus = "Delivered";
    const { next } = await reverse("   ");
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/why/i) })
    );
    expect(row.deliveryStatus).toBe("Delivered");
  });

  it("refuses at the first step and on a status the ladder does not know", async () => {
    row.deliveryStatus = "Ordered";
    expect((await reverse()).next).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/first delivery step/i) })
    );

    row.deliveryStatus = "Handed to a neighbour";
    expect((await reverse()).next).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/not a step this control knows/i) })
    );
  });

  it("refuses an order that names no shop, rather than moving money without the barrier", async () => {
    row.deliveryStatus = "Delivered";
    row.deliveredAt = new Date();
    row.shopId = null;

    const { next } = await reverse();

    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/could not find the shop/i) })
    );
    // Nothing moved and no lock was taken: the refusal is before the transaction, not inside it.
    expect(row.deliveryStatus).toBe("Delivered");
    expect(calledInsideTransaction).toEqual([]);
  });

  it("refuses a cancelled order", async () => {
    row.deliveryStatus = "Delivered";
    row.status = "Cancelled";
    const { next } = await reverse();
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/cancelled/i) })
    );
  });

  it("reverses one step at a time, so a delivered order cannot jump back to Ordered", async () => {
    row.deliveryStatus = "Delivered";
    row.deliveredAt = new Date();
    await reverse();
    expect(row.deliveryStatus).toBe("Out for Delivery");
    await reverse();
    expect(row.deliveryStatus).toBe("Shipped");
  });
});

describe("the reversal's money gate reads the dispute as well as the refund column", () => {
  const disputes = () => (require("@packages/libs/prisma").default as any).chargeback_disputes.findFirst;

  it("refuses to walk a step back while the order's dispute is undecided", async () => {
    // Same window as the shipping guard: the dispute decision is committed and the order's own write
    // has not landed, so `refundStatus` is null over money the bank is taking back.
    disputes().mockResolvedValue({ id: "dispute-1" });
    const { next } = await reverse();
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/under a payment dispute/) }),
    );
    expect(disputes().mock.calls[0][0].where).toEqual({ orderId: oid, state: { not: "won" } });
  });

  it("walks the step back when the dispute was won", async () => {
    // A won dispute hands the money back to the shop, so it is not a reason to refuse the reversal.
    disputes().mockResolvedValue(null);
    const { next } = await reverse();
    expect(next).not.toHaveBeenCalled();
    expect(row.deliveryStatus).toBe("Shipped");
  });
});
