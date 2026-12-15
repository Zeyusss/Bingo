// The server side of "Received the order": it has to accept the same state the buyer's page offers
// the control for.
//
// The page's gate and this endpoint's gate answered different questions. The page stopped asking
// for the status word "Pending" - a delivered cash order whose column had moved past it is exactly
// the row the control is for - and the endpoint still required it, so the buyer saw the button and
// the POST answered 400 "This order does not need a receipt confirmation." The page's spec could
// not see it: it mocks axios.post, so nothing ever asks the server what it thinks.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn(), eval: jest.fn() },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), warning: jest.fn(), debug: jest.fn() }),
}));
// The raw commands this client was asked to run. The version write is one `findAndModify` with a
// `$ifNull` pipeline, which is the only way to make a row with no `stateVersion` come out holding
// one; a client that does not answer it makes the writer throw inside the transaction and the
// caller turn that into a refusal, so every case below would pass on the missing method rather than
// on the code under test.
const mockRawCommands: any[] = [];
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    $runCommandRaw: jest.fn(async (command: any) => {
      mockRawCommands.push(command);
      // A row carrying the version the write lands on, not an empty object: the empty one is a row
      // with no version, which is the state the write exists to remove.
      if (command?.findAndModify === "orders") return { value: { stateVersion: 1 } };
      throw new Error(`the double does not model the raw command ${JSON.stringify(command)}`);
    }),
    order_events: {
      findMany: jest.fn(async () => []),
      findUnique: jest.fn(async () => null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    $transaction: jest.fn(),
  },
}));

import prisma from "@packages/libs/prisma";
(prisma as any).$transaction.mockImplementation(async (fn: any) => fn(prisma));
import { confirmDeliveryReceived } from "../../apps/order-service/src/controllers/order/orders";
import { receiptConfirmClaimWhere } from "../../apps/order-service/src/utils/order-claim-filters";

const db = prisma as any;
const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

// A delivered cash order, in whatever status the lifecycle has moved it to.
const order = (over: Record<string, any> = {}) => ({
  id: ORDER_ID,
  userId: "buyer-1",
  status: "Confirmed",
  paymentMethod: "Cash on Delivery",
  deliveryStatus: "Delivered",
  deliveryConfirmedAt: null,
  deliveryDisputedAt: null,
  ...over,
});

const confirm = async (row: any) => {
  const res = makeRes();
  const next = jest.fn();
  db.orders.findUnique.mockResolvedValue(row);
  await confirmDeliveryReceived({ params: { orderId: ORDER_ID }, user: { id: "buyer-1" } } as any, res, next);
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.updateMany.mockResolvedValue({ count: 1 });
});

describe("the receipt confirmation accepts the state the page offers it for", () => {
  it("confirms a delivered cash order whose status moved past Pending", async () => {
    // The row the cut exists for, and the state that used to answer 400.
    const { res, next } = await confirm(order({ status: "Confirmed" }));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("still confirms the Pending row it always did", async () => {
    const { res, next } = await confirm(order({ status: "Pending" }));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("moves the version through the raw command, so the write is not the double's silence", async () => {
    mockRawCommands.length = 0;
    const { res, next } = await confirm(order({ status: "Confirmed" }));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    // The command itself, not the absence of a throw: this case reds when the client stops
    // answering (nothing is recorded, the writer throws, the buyer gets a refusal) and when the
    // reply carries no row (the command is recorded and the writer still throws).
    const writes = mockRawCommands.filter((command) => command?.findAndModify === "orders");
    expect(writes).toHaveLength(1);
    expect(JSON.stringify(writes[0].update)).toContain("$ifNull");
    expect(writes[0].query).toEqual({ _id: { $oid: ORDER_ID } });
  });

  it("claims the row on the absence of a receipt, not on the status word", async () => {
    await confirm(order({ status: "Confirmed" }));

    const where = db.orders.updateMany.mock.calls[0][0].where;
    // Through `unset`, not a plain null: see the shape case and the store case below.
    expect(where.deliveryConfirmedAt).toBeUndefined();
    expect(JSON.stringify(where.AND)).toContain("deliveryConfirmedAt");
    expect(where.deliveryStatus).toBe("Delivered");
    // The status word is not the claim: a claim on "Pending" is what refused the row above.
    expect(where.status).not.toBe("Pending");
  });

  it.each([
    ["a receipt is already recorded", { deliveryConfirmedAt: new Date("2026-12-02T10:00:00Z") }],
    ["the order is not a cash order", { paymentMethod: "Credit Card" }],
    ["the order is not delivered", { deliveryStatus: "Shipped" }],
    ["a delivery problem is open", { deliveryDisputedAt: new Date("2026-12-02T10:00:00Z") }],
    ["the order is cancelled", { status: "Cancelled" }],
    ["the order is already paid", { status: "Paid" }],
  ])("refuses when %s", async (_name, over) => {
    // Each of these is a state the buyer's page withholds the control for, so the server refusing
    // them is the two gates agreeing rather than a second rule.
    const { res, next } = await confirm(order(over as Record<string, any>));

    expect(res.status).not.toHaveBeenCalledWith(200);
    expect(next).toHaveBeenCalledTimes(1);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });
});

describe("the claim's own shape", () => {
  it("repeats every guard the gate reads, including the dispute", () => {
    // A filter on an optional column that misses the absent form matches no rows and the feature
    // silently does nothing, which is why the where is an exported pure function. The clause this
    // pins hardest is the dispute: `disputeDelivery` writes `deliveryDisputedAt` and moves neither
    // the status nor the stamp, so without it a dispute committed between the read and the claim
    // leaves the where matching and stamps a disputed row Paid.
    const where: any = receiptConfirmClaimWhere(ORDER_ID);

    expect(where.id).toBe(ORDER_ID);
    expect(where.deliveryStatus).toBe("Delivered");
    expect(where.status).toEqual({ notIn: ["Cancelled", "Paid"] });
    // Both optional columns, both in the absent-or-null form. This case used to assert
    // `where.deliveryConfirmedAt === null`, which is the broken shape: a plain null does not match a
    // row written without the field, and checkout never writes it, so the claim matched zero rows
    // on every real order and the confirmation answered 409 every time. The case moved because the
    // shape it pinned was wrong, not because it was inconvenient.
    expect(where.deliveryConfirmedAt).toBeUndefined();
    expect(where.AND).toEqual([
      { OR: [{ deliveryConfirmedAt: null }, { deliveryConfirmedAt: { isSet: false } }] },
      { OR: [{ deliveryDisputedAt: null }, { deliveryDisputedAt: { isSet: false } }] },
    ]);
  });

  it("is the where the handler actually sends", async () => {
    await confirm(order({ status: "Confirmed" }));

    expect(db.orders.updateMany.mock.calls[0][0].where).toEqual(receiptConfirmClaimWhere(ORDER_ID));
  });
});

describe("the two things the buyer can still meet at the claim", () => {
  it("confirms a row whose payment method is spelled COD", async () => {
    // The page asks the shared predicate, which reads "COD" and "Cash-on-Delivery" as cash. A gate
    // comparing the string literally answered 400 for those rows while the page offered the control.
    const { res, next } = await confirm(order({ status: "Confirmed", paymentMethod: "COD" }));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("answers 409 and stamps nothing when the claim loses the row", async () => {
    // The claim is the concurrency guard: another writer (the auto-confirm job, a second tap) can
    // stamp the row between the read and the write, and the count comes back 0. The buyer is told
    // the order changed rather than being shown a success for a write that did not happen.
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    const { res, next } = await confirm(order({ status: "Confirmed" }));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    // One claim, not a retry loop: a second write against a row this one lost would be a second
    // confirmation attempt on a row somebody else already owns.
    expect(db.orders.updateMany).toHaveBeenCalledTimes(1);
  });
});

// A store that answers the way the database does, which is the only way a case can see this class of
// bug: a mocked `updateMany` returns whatever the test tells it, so a where that matches nothing
// still "succeeds". This one is deliberately small and it implements the two semantics that matter -
// a plain `null` does not match a field that was never written, and `unset`'s two-arm OR does.
const storeMatches = (where: any, row: any): boolean => {
  for (const [key, want] of Object.entries(where ?? {})) {
    if (key === "AND") {
      if (!(want as any[]).every((w) => storeMatches(w, row))) return false;
      continue;
    }
    if (key === "OR") {
      if (!(want as any[]).some((w) => storeMatches(w, row))) return false;
      continue;
    }
    const value = row[key];
    if (want && typeof want === "object" && !Array.isArray(want)) {
      if ("isSet" in (want as any)) {
        const set = value !== undefined && value !== null;
        if ((want as any).isSet !== set) return false;
        continue;
      }
      if ("notIn" in (want as any)) {
        // Prisma sends NOT IN, and a null column is not a member of the list.
        if (value === null || value === undefined) return false;
        if ((want as any).notIn.includes(value)) return false;
        continue;
      }
      return false;
    }
    // The one line this whole case exists for: `=== null` is false for an absent field.
    if (value !== want) return false;
  }
  return true;
};

describe("the claim against a row the app actually writes", () => {
  it("matches a row inserted without the optional keys, and stamps it", async () => {
    // Inserted the way checkout inserts one: no deliveryConfirmedAt key, no deliveryDisputedAt key,
    // absent rather than null. This is the case the mocked cases could not be - they answer whatever
    // they are told, so the shipped shape passed 13 of them while matching no real row at all.
    const rows: any[] = [
      {
        id: ORDER_ID,
        userId: "buyer-1",
        status: "Confirmed",
        paymentMethod: "Cash on Delivery",
        deliveryStatus: "Delivered",
      },
    ];
    db.orders.findUnique.mockImplementation(async ({ where }: any) => rows.find((r) => r.id === where.id) ?? null);
    db.orders.updateMany.mockImplementation(async ({ where, data }: any) => {
      const hit = rows.filter((row) => storeMatches(where, row));
      hit.forEach((row) => Object.assign(row, data));
      return { count: hit.length };
    });

    const res = makeRes();
    const next = jest.fn();
    await confirmDeliveryReceived({ params: { orderId: ORDER_ID }, user: { id: "buyer-1" } } as any, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(rows[0].status).toBe("Paid");
    expect(rows[0].deliveryConfirmedAt).toBeInstanceOf(Date);
  });

  it("shows the shape the old claim had matching nothing, which is why this case exists", async () => {
    // The store's own semantics, pinned: this is the Prisma behaviour `unset.ts` documents, and the
    // reason the previous head's claim was dead on every order the app creates.
    const rowWithoutTheKeys = { id: ORDER_ID, deliveryStatus: "Delivered", status: "Confirmed" };

    expect(storeMatches({ deliveryConfirmedAt: null }, rowWithoutTheKeys)).toBe(false);
    expect(
      storeMatches({ AND: [{ OR: [{ deliveryConfirmedAt: null }, { deliveryConfirmedAt: { isSet: false } }] }] }, rowWithoutTheKeys),
    ).toBe(true);
  });
});
