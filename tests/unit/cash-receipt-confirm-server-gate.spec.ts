// The server side of "Received the order": it has to accept the same state the buyer's page offers
// the control for.
//
// The page's gate and this endpoint's gate answered different questions. The page stopped asking
// for the status word "Pending" - a delivered cash order whose column had moved past it is exactly
// the row the control is for - and the endpoint still required it, so the buyer saw the button and
// the POST answered 400 "This order does not need a receipt confirmation." The page's spec could
// not see it: it mocks axios.post, so nothing ever asks the server what it thinks.
//
// The client is the shared double now (tests/helpers/prisma-double.ts), so the cases assert the row
// the handler left behind rather than what a mock was told to answer. Two cases keep a narrow stub
// and each says why where it stands: the concurrency race the store cannot produce, and the store
// semantics that case is about.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn(), eval: jest.fn() },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), warning: jest.fn(), debug: jest.fn() }),
}));
// The double is built in beforeEach and assigned onto this object: a factory cannot reference an
// import, and the handler holds the module's default export, so the keys are replaced in place.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import prisma from "@packages/libs/prisma";
import { confirmDeliveryReceived } from "../../apps/order-service/src/controllers/order/orders";
import { receiptConfirmClaimWhere } from "../../apps/order-service/src/utils/order-claim-filters";
import { prismaDouble } from "../helpers/prisma-double";

/** The fields this handler names. The double throws on a field it was not told about, which is how
 * a select or a where that reaches for something the schema does not declare shows up here. */
const SCHEMA = {
  orders: [
    "id", "userId", "shopId", "status", "paymentMethod", "deliveryStatus", "deliveryConfirmedAt",
    "deliveryDisputedAt", "stateVersion", "lastEventAt", "stateProjection", "isDeleted", "deletedAt",
    "createdAt", "updatedAt", "total", "sessionId", "paymentIntentId", "refundStatus",
    "refundedMinor", "refundSettledMinor",
  ],
  order_events: ["id", "orderId", "seq", "at", "kind", "actorType", "actorId", "idempotencyKey", "data", "discriminator"],
};

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

let double: ReturnType<typeof prismaDouble>;
/** The claim's own `where`: the handler re-reads the order after the transaction, so the last
 * `orders` call is that read, not the update. Named by operation rather than by position. */
const claimWhere = () =>
  [...double.entries].reverse().find((entry) => entry.model === "orders" && entry.op === "updateMany")?.args?.where;
const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

// A delivered cash order, in whatever status the lifecycle has moved it to. No `deliveryConfirmedAt`
// and no `deliveryDisputedAt` key at all: that is how checkout writes one, and the claim's
// absent-or-null clause is what the store case below is about.
const order = (over: Record<string, any> = {}) => ({
  id: ORDER_ID,
  userId: "buyer-1",
  status: "Confirmed",
  paymentMethod: "Cash on Delivery",
  deliveryStatus: "Delivered",
  isDeleted: false,
  stateVersion: 0,
  ...over,
});

const confirm = async (row: Record<string, any> = order()) => {
  double.setRows("orders", [row]);
  const res = makeRes();
  const next = jest.fn();
  await confirmDeliveryReceived(
    { params: { orderId: ORDER_ID }, user: { id: "buyer-1" } } as any,
    res,
    next,
  );
  return { res, next };
};

/** The row the handler left, read from the store rather than from a mock's answer. */
const storedOrder = () => double.rows.orders[0] as any;

beforeEach(() => {
  double = prismaDouble(SCHEMA, { orders: [], order_events: [] });
  for (const key of Object.keys(db)) delete db[key];
  Object.assign(db, double.client);
  jest.clearAllMocks();
});

describe("the receipt confirmation accepts the state the page offers it for", () => {
  it("confirms a delivered cash order whose status moved past Pending", async () => {
    // The row the cut exists for, and the state that used to answer 400.
    const { res, next } = await confirm(order({ status: "Confirmed" }));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(storedOrder().status).toBe("Paid");
    expect(storedOrder().deliveryConfirmedAt).toBeInstanceOf(Date);
  });

  it("still confirms the Pending row it always did", async () => {
    const { res, next } = await confirm(order({ status: "Pending" }));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(storedOrder().status).toBe("Paid");
  });

  it("stamps the commitment with the version the write moved, and the row lands on that number", async () => {
    // The property, and it is about the number the write carries rather than about the row's final
    // state: the row arrived with no version, the version write moves it to 1, and the event this
    // call appends is stamped with that same number. A writer that stamped a number it did not read
    // - the version it expected, or a hardcoded one - reds the seq assertion here.
    const { res } = await confirm(order({ stateVersion: 0 }));

    expect(res.status).toHaveBeenCalledWith(200);
    const event = double.rows.order_events?.[0] as any;
    expect(event?.seq).toBe(1);
    expect(storedOrder().stateVersion).toBe(1);
    // And the two are the same number: the commitment is stamped with the version the row holds.
    expect(event?.seq).toBe(storedOrder().stateVersion);
  });

  it("claims the row on the absence of a receipt, not on the status word", async () => {
    await confirm(order({ status: "Confirmed" }));

    const where = claimWhere();
    // Through `unset`, not a plain null: see the shape case and the store case below.
    expect(where.deliveryConfirmedAt).toBeUndefined();
    expect(JSON.stringify(where.AND)).toContain("deliveryConfirmedAt");
    expect(where.deliveryStatus).toBe("Delivered");
    // The status word is not the claim: a claim on "Pending" is what refused the row above.
    expect(where.status).not.toBe("Pending");
  });

  it.each([
    ["a receipt is already recorded", { deliveryConfirmedAt: new Date("2026-12-02T10:00:00Z") }],
    ["the order is not delivered", { deliveryStatus: "Shipped" }],
    ["a delivery problem is open", { deliveryDisputedAt: new Date("2026-12-02T10:00:00Z") }],
    ["the order is cancelled", { status: "Cancelled" }],
  ])("refuses when %s", async (_name, over) => {
    // Each of these is a state the buyer's page withholds the control for, so the server refusing
    // them is the two gates agreeing rather than a second rule.
    const { res, next } = await confirm(order(over as Record<string, any>));

    expect(res.status).not.toHaveBeenCalledWith(200);
    expect(next).toHaveBeenCalledTimes(1);
    // No write reached the row: the store is the witness, not a mock's call count, so the row is
    // exactly as it was seeded - including the receipt-recorded case, whose row already carries one.
    expect(double.journal.filter((entry) => entry.startsWith("orders.updateMany"))).toEqual([]);
    expect(storedOrder().status).toBe((over as any).status ?? "Confirmed");
    expect(storedOrder().deliveryConfirmedAt).toEqual((over as any).deliveryConfirmedAt);
  });
});

describe("a card order, which this gate used to refuse", () => {
  // The gate required a cash order, because a cash order is the one that becomes Paid on the tap.
  // The confirmation is now the anchor the release clock runs from, and on a card order the
  // seller's own delivery stamp was the only signal there was - so the card buyer gets the same
  // control, and the two states that used to be refusals are the ones this pins as accepted.
  it("accepts a card order and records the receipt without moving its status", async () => {
    const { res, next } = await confirm(order({ paymentMethod: "Credit Card", status: "Paid" }));

    expect(res.status).toHaveBeenCalledWith(200);
    expect(next).not.toHaveBeenCalled();
    expect(storedOrder().deliveryConfirmedAt).toBeInstanceOf(Date);
    // Already Paid before the tap, and still Paid after it: the receipt is the fact this writes,
    // not a second transition to the state it was already in.
    expect(storedOrder().status).toBe("Paid");
  });

  it("claims without excluding the status a card order is already in", () => {
    // The claim's status arm is shaped by the method: excluding `Paid` refused every card
    // confirmation with a 409 before this, because a card order is Paid when it is delivered.
    const cash: any = receiptConfirmClaimWhere(ORDER_ID, {
      columnDeliveryStatus: "Delivered",
      stateVersion: 0,
    });
    const card: any = receiptConfirmClaimWhere(ORDER_ID, {
      columnDeliveryStatus: "Delivered",
      stateVersion: 0,
      alreadyPaid: true,
    });
    expect(cash.status).toEqual({ notIn: ["Cancelled", "Paid"] });
    expect(card.status).toEqual({ notIn: ["Cancelled"] });
    // And the pin that stops a second confirmation is the same on both.
    expect(JSON.stringify(card.AND)).toContain("deliveryConfirmedAt");
  });
});

describe("the claim's own shape", () => {
  it("repeats every guard the gate reads, including the dispute", () => {
    // A filter on an optional column that misses the absent form matches no rows and the feature
    // silently does nothing, which is why the where is an exported pure function. The clause this
    // pins hardest is the dispute: `disputeDelivery` writes `deliveryDisputedAt` and moves neither
    // the status nor the stamp, so without it a dispute committed between the read and the claim
    // leaves the where matching and stamps a disputed row Paid.
    const where: any = receiptConfirmClaimWhere(ORDER_ID, { columnDeliveryStatus: "Delivered", stateVersion: 0 });

    expect(where.id).toBe(ORDER_ID);
    // The step is passed in now rather than baked in: the gate reads the log's head, and a column
    // behind the log would refuse the row the gate accepted. The handler passes it when the column
    // agrees with the head, and the version always.
    expect(where.deliveryStatus).toBe("Delivered");
    expect(where.stateVersion).toBe(0);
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

    // The handler's own call, with the step it read and the version it read. Asserted against the
    // function so the two cannot drift, and the arguments are the ones the handler holds.
    expect(claimWhere()).toEqual(
      receiptConfirmClaimWhere(ORDER_ID, { columnDeliveryStatus: "Delivered", stateVersion: 0 }),
    );
  });
});

describe("the two things the buyer can still meet at the claim", () => {
  it("confirms a row whose payment method is spelled COD", async () => {
    // The page asks the shared predicate, which reads "COD" and "Cash-on-Delivery" as cash. A gate
    // comparing the string literally answered 400 for those rows while the page offered the control.
    const { res, next } = await confirm(order({ status: "Confirmed", paymentMethod: "COD" }));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(storedOrder().status).toBe("Paid");
  });

  it("answers 409 and stamps nothing when the claim loses the row", async () => {
    // The claim is the concurrency guard: another writer (the auto-confirm job, a second tap) can
    // stamp the row between the read and the write, and the count comes back 0. The buyer is told
    // the order changed rather than being shown a success for a write that did not happen.
    //
    // This is the one shape the row store cannot produce, and it is here rather than dropped: the
    // store only moves when this code moves it, so a row cannot vanish between the read and the
    // claim. The stub is the answer to that one call and nothing else; the store-backed case above
    // is what pins that the claim matches a real row at all.
    double.setRows("orders", [order({ status: "Confirmed" })]);
    // The claim is the write whose where names this order; anything else the handler writes keeps
    // its answer. This is the single place in the file that tells a write what to return, and it is
    // the race the store cannot produce: a row that changes between the read and the claim. The
    // claim runs inside the transaction, so the stub is installed on the client the transaction
    // hands the code rather than on the root one.
    // What the stub was asked, recorded by the stub itself: a call answered here never reaches the
    // double's journal, so a journal assertion would prove nothing about this client.
    const answered: any[] = [];
    const runTransaction = db.$transaction;
    jest.spyOn(db, "$transaction").mockImplementation(async (fn: any) =>
      runTransaction(async (tx: any) => {
        jest.spyOn(tx.orders, "updateMany").mockImplementation(async (args: any) => {
          answered.push(args);
          return args?.where?.id === ORDER_ID ? { count: 0 } : { count: 1 };
        });
        return fn(tx);
      }),
    );

    const res = makeRes();
    const next = jest.fn();
    await confirmDeliveryReceived(
      { params: { orderId: ORDER_ID }, user: { id: "buyer-1" } } as any,
      res,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    // One claim, not a retry loop: a second write against a row this one lost would be a second
    // confirmation attempt on a row somebody else already owns. Asserted on the stub's own record,
    // because every call through this client is answered by the stub and never reaches the journal.
    expect(answered).toHaveLength(1);
    expect(answered[0]?.where).toEqual(
      receiptConfirmClaimWhere(ORDER_ID, { columnDeliveryStatus: "Delivered", stateVersion: 0 }),
    );
    // And nothing was written outside that client: a second write through the root one would not be
    // answered by the stub, so it is the double's journal that has to say so.
    expect(double.journal.filter((entry) => entry === "orders.updateMany@root")).toEqual([]);
    // And nothing was stamped, because the write that would have stamped it is the one that lost.
    expect((double.rows.orders[0] as any).deliveryConfirmedAt).toBeUndefined();
  });
});

describe("the reversal that lands between the read and the claim", () => {
  it("refuses the confirmation and stamps nothing when the column moved under it", async () => {
    // The gate reads the row's column ("Delivered") and accepts. Before the claim runs, a seller
    // steps the delivery back - the reversal path guards and moves `deliveryStatus` itself
    // (`orders.ts:5561`), and on a row whose version is null the column pin is the only thing left
    // between that reversal and a confirmation. The store double applies the where the way the
    // database does, so this is the claim refusing a row that really moved rather than a stub saying
    // no. Drive: pin the step the gate accepted instead of the column, or drop the pin, and this
    // case goes green on a row that was reversed.
    double.setRows("orders", [order({ status: "Confirmed", deliveryStatus: "Delivered" })]);

    const runTransaction = db.$transaction;
    jest.spyOn(db, "$transaction").mockImplementation(async (fn: any) =>
      runTransaction(async (tx: any) => {
        (double.rows.orders[0] as any).deliveryStatus = "Shipped";
        return fn(tx);
      }),
    );

    const res = makeRes();
    const next = jest.fn();
    await confirmDeliveryReceived(
      { params: { orderId: ORDER_ID }, user: { id: "buyer-1" } } as any,
      res,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect((double.rows.orders[0] as any).deliveryConfirmedAt).toBeUndefined();
    expect((double.rows.orders[0] as any).status).toBe("Confirmed");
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
    // absent rather than null. The shared double evaluates the claim's where against that row, so
    // this case is now the store's answer rather than a second store written beside it.
    const { res, next } = await confirm(order({ status: "Confirmed" }));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(storedOrder().status).toBe("Paid");
    expect(storedOrder().deliveryConfirmedAt).toBeInstanceOf(Date);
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

// The gate reads the log's head, the same input the seller's delivery step reads (row: a card order
// whose status column is behind its log refuses every delivery step, and the buyer's two routes read
// the same stale column). The screen prints the fold, so the person whose parcel the log says arrived
// must be able to confirm it even when the column has not caught up.
describe("the receipt confirmation reads the log's head", () => {
  it("confirms a row whose column says Shipped while its log says delivered", async () => {
    double.setRows("order_events", [
      { id: "e1", orderId: ORDER_ID, seq: 1, kind: "cod_placed", actorType: "buyer", at: new Date("2026-12-01T10:00:00Z"), data: {} },
      { id: "e2", orderId: ORDER_ID, seq: 2, kind: "delivered", actorType: "seller", at: new Date("2026-12-03T10:00:00Z"), data: {} },
    ]);

    const { res, next } = await confirm(order({ deliveryStatus: "Shipped", status: "Pending" }));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(storedOrder().deliveryConfirmedAt).toBeInstanceOf(Date);
  });

  it("still refuses a row the log also says has not arrived", async () => {
    // The control: the head is what is read, so a log that stops at shipped refuses exactly as the
    // column did - the change is which input is trusted, not that the gate stopped asking.
    double.setRows("order_events", [
      { id: "e1", orderId: ORDER_ID, seq: 1, kind: "cod_placed", actorType: "buyer", at: new Date("2026-12-01T10:00:00Z"), data: {} },
      { id: "e2", orderId: ORDER_ID, seq: 2, kind: "shipped", actorType: "seller", at: new Date("2026-12-02T10:00:00Z"), data: {} },
    ]);

    const { res, next } = await confirm(order({ deliveryStatus: "Delivered", status: "Pending" }));

    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/has not been delivered/) }));
  });
});
