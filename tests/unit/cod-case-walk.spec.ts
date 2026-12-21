// One cash-on-delivery order, walked through the buyer's own door.
//
// Row 1460 asked a question that reading could answer and could not settle: does
// anything on the way into a case treat a cash order differently from a card one?
// The reading said no - neither createHelpRequest nor caseEligibility reads
// paymentMethod or a paid flag - but a gate that reads a field a cash order
// happens not to carry would not show up as a payment-method read. So this drives
// the two real handlers, with the real rules, against a row store, and lets the
// answer be a case that opened rather than an argument that it would.
//
// The store is a table per model with a where matcher, because these handlers do
// the things a real one does: a claim is an updateMany whose condition is the
// field it sets, and a transaction that throws has to leave nothing behind. A
// jest.fn double answering {count: 1} would pass the claim whether or not the
// store could refuse it.
jest.mock("@packages/libs/prisma", () => {
  type Row = Record<string, any>;
  const tables: Record<string, Row[]> = {
    orders: [],
    help_requests: [],
    order_cases: [],
    case_events: [],
    users: [],
    shops: [],
    notifications: [],
    // Row 221: the case gate resolves the product's return window for the order it is
    // about, so the store answers those two reads. No items means no product window, which
    // leaves the window on the estimate plus 30 - what these cases were written against.
    order_items: [],
    products: [],
  };

  // A stored value that is a plain string in a column the schema declares as an ObjectId
  // (schema.prisma:1253 declares `orderId String @db.ObjectId`). Prisma coerces the FILTER to an
  // ObjectId, so a typed read can never match one of these, and six live rows hold exactly this.
  // Modelling it is the point of the store: one that compared strings to strings would answer a
  // typed read for a string row and be silent about the defect it exists to reproduce.
  class BsonString {
    constructor(readonly value: string) {}
    toString() {
      return this.value;
    }
  }

  const isCondition = (value: any) =>
    value !== null && typeof value === "object" && !(value instanceof Date) && !Array.isArray(value);

  const matchValue = (rowValue: any, condition: any): boolean => {
    // The cast, in the only place a store can put it: a typed read sends an ObjectId and a row
    // holding a BSON string is not that, so the read misses. The raw pipeline below compares the
    // string form and does match, which is the asymmetry the both-types fallback exists for.
    if (rowValue instanceof BsonString) return false;
    // An optional column that was never written is absent, not null, and the
    // handlers' filters go through unset() to accept both forms. A store that
    // only understood === would refuse the open for a reason no real row has.
    if (condition === null) return rowValue === null || rowValue === undefined;
    if (isCondition(condition)) {
      if ("isSet" in condition) return condition.isSet ? rowValue != null : rowValue == null;
      if ("in" in condition) return condition.in.includes(rowValue);
      if ("notIn" in condition) return !condition.notIn.includes(rowValue);
      if ("not" in condition) return rowValue !== condition.not;
      throw new Error(`row store: unsupported condition ${JSON.stringify(condition)}`);
    }
    return rowValue === condition;
  };

  const matches = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([key, condition]) => {
      if (key === "AND") return ([] as Row[]).concat(condition).every((clause) => matches(row, clause));
      if (key === "OR") return ([] as Row[]).concat(condition).some((clause) => matches(row, clause));
      if (key === "NOT") return !matches(row, condition);
      return matchValue(row[key], condition);
    });

  let sequence = 0;
  const model = (name: string) => {
    const rows = () => tables[name];
    const find = (where: Row) => rows().find((row) => matches(row, where));
    return {
      findUnique: async ({ where }: any) => {
        const row = find(where);
        return row ? { ...row } : null;
      },
      findFirst: async ({ where }: any = {}) => {
        const row = find(where);
        return row ? { ...row } : null;
      },
      findMany: async ({ where }: any = {}) =>
        rows()
          .filter((row) => matches(row, where))
          .map((row) => ({ ...row })),
      // The gates ask the id question in the database's own types before they trust a typed
      // read, because a row whose orderId is a plain string is invisible to that read. The
      // store has to answer the pipeline they send, or it would model a database that cannot
      // hold the rows the real one does.
      aggregateRaw: async ({ pipeline }: any) => {
        let current = rows().slice();
        for (const stage of pipeline) {
          if (stage.$match) {
            current = current.filter((row) =>
              Object.entries(stage.$match).every(([key, condition]: [string, any]) => {
                // The pipeline speaks Mongo, so the membership operator here is `$in` - the
                // store's own `in` is what the typed reads use, and a double that only knew
                // that spelling reported the read as unsupported instead of answering it.
                if (isCondition(condition) && "$in" in condition) {
                  const stored = row[key] instanceof BsonString ? row[key].value : row[key];
                  return (condition.$in as any[]).some((value) =>
                    value && typeof value === "object" && "$oid" in value
                      ? String(stored) === String((value as any).$oid)
                      : stored === value,
                  );
                }
                return matchValue(row[key], condition);
              }),
            );
          } else if (stage.$project) {
            current = current.map((row) => {
              const projected: Row = {};
              for (const key of Object.keys(stage.$project)) {
                projected[key] = key === "_id" ? { $oid: row.id } : row[key];
              }
              return projected;
            });
          }
        }
        return current.map((row) => ({ ...row }));
      },
      create: async ({ data }: any) => {
        const row = { id: data.id ?? `${name}-${++sequence}`, ...data };
        rows().push(row);
        return { ...row };
      },
      update: async ({ where, data }: any) => {
        const row = find(where);
        if (!row) throw new Error(`row store: ${name} update matched no row`);
        Object.assign(row, data);
        return { ...row };
      },
      updateMany: async ({ where, data }: any) => {
        const hit = rows().filter((row) => matches(row, where));
        hit.forEach((row) => Object.assign(row, data));
        return { count: hit.length };
      },
      count: async ({ where }: any = {}) => rows().filter((row) => matches(row, where)).length,
    };
  };

  const client: any = {};
  Object.keys(tables).forEach((name) => {
    client[name] = model(name);
  });
  // A transaction is a snapshot a throw rolls back. The open claims the request
  // and then the order inside one, and the loser of either claim has to leave
  // neither behind - which is the property the second-open case below rests on.
  // The rollback below is this file's own and stays: it restores the row store when a case
  // throws. What changes is whose client the callback receives - the double's tx, so a write
  // that reaches the root client while this transaction is open is recorded and refused
  // instead of looking like a write inside it.
  const double = require("../helpers/transaction-double").transactionDouble(client);
  (globalThis as any).__double = double;
  client.$transaction = async (fn: any) => {
    const snapshot = JSON.parse(JSON.stringify(tables));
    try {
      return await double.$transaction(fn);
    } catch (error) {
      Object.keys(tables).forEach((name) => {
        tables[name] = snapshot[name];
      });
      throw error;
    }
  };
  client.__seed = (rows: Record<string, Row[]>) => {
    Object.keys(tables).forEach((name) => {
      tables[name] = rows[name] ?? [];
    });
  };
  client.__rows = (name: string) => tables[name];
  return {
    __esModule: true,
    default: double.root,
    // For a case that needs a row the real database can hold and a typed read cannot see.
    __plainString: (value: string) => new BsonString(value),
  };
});

const prisma = require("@packages/libs/prisma").default;
const { createHelpRequest, openCase } = require("../../apps/order-service/src/controllers/order/cases");

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY);

// What checkout actually writes for a cash order (checkout.ts:197): the display
// label, a Pending status, and no payment intent, because no provider was ever
// asked for money.
const cashOrder = (over: Record<string, any> = {}) => ({
  id: "order-cod",
  userId: "buyer-1",
  shopId: "shop-1",
  status: "Pending",
  paymentMethod: "Cash on Delivery",
  paymentIntentId: null,
  total: 420,
  refundedMinor: 0,
  isDeleted: false,
  estimatedDeliveryAt: daysAgo(2),
  deliveryStatus: "Delivered",
  ...over,
});

const cardOrder = (over: Record<string, any> = {}) =>
  cashOrder({
    id: "order-card",
    paymentMethod: "Credit Card",
    paymentIntentId: "pi_1",
    status: "Paid",
    ...over,
  });

const ask = (over: Record<string, any> = {}) => ({
  id: "request-1",
  orderId: "order-cod",
  userId: "buyer-1",
  shopId: "shop-1",
  type: "not_as_described",
  message: "The kettle arrived with a cracked lid.",
  createdAt: daysAgo(3),
  caseOpenedAt: null,
  ...over,
});

const seed = (rows: Record<string, any[]>) =>
  prisma.__seed({
    users: [{ id: "admin-1", role: "admin", isDeleted: false, isBlocked: false }],
    shops: [{ id: "shop-1", sellerId: "seller-1" }],
    ...rows,
  });

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const makeReq = (body: Record<string, any>, user: Record<string, any> = { id: "buyer-1" }) =>
  ({ user, body, params: {} } as any);

const answer = (res: any) => ({
  status: res.status.mock.calls[0]?.[0],
  body: res.json.mock.calls[0]?.[0],
});

describe("a cash on delivery order at the buyer's door", () => {
  it("can ask the seller for help, which is the only thing createHelpRequest asks for", async () => {
    seed({ orders: [cashOrder()] });
    const res = makeRes();

    await createHelpRequest(
      makeReq({ orderId: "order-cod", type: "not_as_described", message: "The kettle arrived with a cracked lid." }),
      res,
      jest.fn(),
    );

    const { status, body } = answer(res);
    expect(status).toBe(201);
    expect(body.helpRequest).toBeTruthy();

    const requests = prisma.__rows("help_requests");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ orderId: "order-cod", userId: "buyer-1", type: "not_as_described" });
    // The 48 hours start at the ask, and the seller heard about it in the same
    // breath: the notice is what the buyer's window is waiting on.
    expect(requests[0].caseUnlockedAt.getTime()).toBe(
      requests[0].createdAt.getTime() + 48 * 60 * 60 * 1000,
    );
    expect(requests[0].sellerNotifiedAt).toBeInstanceOf(Date);
    expect(prisma.__rows("notifications")).toHaveLength(1);
  });

  it("opens a case on that request once the seller's window is up, and freezes the order", async () => {
    seed({ orders: [cashOrder()], help_requests: [ask()] });
    const res = makeRes();

    await openCase(makeReq({ orderId: "order-cod", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }), res, jest.fn());

    const { status, body } = answer(res);
    expect(status).toBe(201);
    expect(body.case).toMatchObject({ orderId: "order-cod", type: "not_as_described", status: "awaiting_seller" });

    const cases = prisma.__rows("order_cases");
    expect(cases).toHaveLength(1);
    // The freeze is the order's mark, and it is the same field the open claimed.
    const order = prisma.__rows("orders")[0];
    expect(order.fundsFrozenAt).toBeInstanceOf(Date);
    expect(order.openCaseId).toBe(cases[0].id);
    expect(prisma.__rows("help_requests")[0].caseOpenedAt).toBeInstanceOf(Date);
    expect(prisma.__rows("case_events").map((event: any) => event.kind)).toEqual(["opened"]);
  });

  it("takes the same path as a card order: nothing on the way in reads how the order was paid", async () => {
    seed({ orders: [cardOrder()], help_requests: [ask({ orderId: "order-card" })] });
    const res = makeRes();

    await openCase(makeReq({ orderId: "order-card", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }), res, jest.fn());

    expect(answer(res).status).toBe(201);
    expect(prisma.__rows("order_cases")).toHaveLength(1);
    expect(prisma.__rows("orders")[0].fundsFrozenAt).toBeInstanceOf(Date);
  });

  it("refuses a second case on the same order, because the order's mark is taken", async () => {
    // Two asks on one order, the second one fresh. The first open takes the
    // order's frozen mark; the second is refused for the order, not for the ask,
    // and the rollback leaves the second request unclaimed.
    seed({
      orders: [cashOrder()],
      help_requests: [ask(), ask({ id: "request-2" })],
    });
    const first = makeRes();
    await openCase(makeReq({ orderId: "order-cod", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }), first, jest.fn());
    expect(answer(first).status).toBe(201);

    const second = makeRes();
    await openCase(makeReq({ orderId: "order-cod", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }), second, jest.fn());

    expect(answer(second).status).toBe(409);
    expect(prisma.__rows("order_cases")).toHaveLength(1);
    const untouched = prisma.__rows("help_requests").filter((request: any) => !request.caseOpenedAt);
    expect(untouched.map((request: any) => request.id)).toEqual(["request-2"]);
  });

  it("finds a case whose orderId is a plain string, which a typed read cannot see", async () => {
    // Six live order_cases rows hold orderId as a plain string while schema.prisma:1253 declares
    // it String @db.ObjectId. Prisma casts the filter to an ObjectId, so the typed read misses
    // them and a buyer with a live case could open a second one. This is the case that was
    // missing: it seeds that exact row, proves the typed read misses it, and proves the
    // both-types fallback still refuses the second open.
    const plainString = require("@packages/libs/prisma").__plainString;
    seed({
      orders: [cashOrder()],
      help_requests: [ask(), ask({ id: "request-2" })],
      order_cases: [
        {
          id: "case-string",
          orderId: plainString("order-cod"),
          helpRequestId: "request-old",
          userId: "buyer-1",
          status: "open",
          openedAt: daysAgo(1),
        },
      ],
    });

    // The defect itself, measured: the typed read the gates make answers nothing for that row.
    const typed = await prisma.order_cases.findFirst({
      where: { orderId: "order-cod", status: { in: ["open", "awaiting_seller"] } },
    });
    expect(typed).toBeNull();

    // And the row is there: the store holds what the database holds.
    expect(prisma.__rows("order_cases")).toHaveLength(1);

    // So the door has to be closed by the both-types fallback, not by the typed read. Measured,
    // and the two halves are not the same: dropping the READ-path fallback reds this case (11 of
    // 12), and dropping the WRITE-path one leaves it green (12 of 12), because the read answers
    // first and the write never has to. So the fallback is load-bearing on the read path and
    // defence in depth on the write path - neither is dead code, and this case pins the read.
    const second = makeRes();
    await openCase(
      makeReq({ orderId: "order-cod", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }),
      second,
      jest.fn(),
    );

    expect(answer(second).status).toBe(409);
    // The sentence matters as much as the status: another gate can refuse this open (the claim
    // inside the transaction), and a case that only asserts 409 would pass with the fallback
    // deleted and prove nothing about the row it exists for.
    expect(JSON.stringify(answer(second).body)).toContain("already has a case open");
    expect(prisma.__rows("order_cases")).toHaveLength(1);
  });

  it("refuses a not-received claim while the carrier still has the parcel, and that is the gate a cash order can meet", async () => {
    // The two gates that can stop a cash order are about the delivery, not the
    // money. This is the one a delivered-looking date can hide behind.
    seed({
      orders: [cashOrder({ deliveryStatus: "Shipped" })],
      help_requests: [ask({ type: "not_received" })],
    });
    const res = makeRes();

    await openCase(makeReq({ orderId: "order-cod", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }), res, jest.fn());

    const { status, body } = answer(res);
    expect(status).toBe(409);
    expect(body.message).toMatch(/carrier still has this parcel/);
    // And the sentence names the one thing that ends it. It used to add "or stops updating
    // it", which nothing implements: no sweep watches a shipment for a carrier that went
    // quiet, so on the state the sentence describes - shipped and never arriving - it told
    // the buyer to wait for a transition no code produces.
    expect(body.message).toMatch(/once the parcel is marked delivered you can open a case/i);
    expect(body.message).not.toMatch(/stops updating/);
    // And the exit is named, because on a parcel that is already late this refusal is the
    // end of both routes: the case is refused here and the ask runs into the same wall. The
    // no_estimate arm above ends with a person to reach; this one named nobody, which is why
    // the false clause read as a door. A later simplification cannot drop the exit while
    // this case stays green.
    //
    // The exit is the contact page. The sentence used to also say "message the seller", and
    // that half is gone: this refusal is read on the case page, which has no message control
    // in any state (row 3019). The second assertion is the one that keeps it gone.
    expect(body.message).toMatch(/use the contact page/i);
    expect(body.message).not.toMatch(/message the seller/i);
    expect(prisma.__rows("order_cases")).toHaveLength(0);
  });

  it("refuses a not-received claim with no delivery date, which is a data fault and not a cash one", async () => {
    seed({
      orders: [cashOrder({ estimatedDeliveryAt: undefined })],
      help_requests: [ask({ type: "not_received" })],
    });
    const res = makeRes();

    await openCase(makeReq({ orderId: "order-cod", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }), res, jest.fn());

    const { status, body } = answer(res);
    expect(status).toBe(409);
    expect(body.message).toMatch(/no delivery date/);
    expect(prisma.__rows("order_cases")).toHaveLength(0);
  });

  it("cannot open a second case while its first refund is still owed, and is told the payout is owed rather than sent", async () => {
    // A cash decision writes manual_pending on the order, and that is what closes
    // the door afterwards - the same refusal a card order gets. The gate is right
    // and the words were not: "already refunded" over a hand payout that has not
    // been sent tells a cash buyer their money came back.
    seed({
      orders: [cashOrder({ refundStatus: "manual_pending" })],
      help_requests: [ask()],
    });
    const res = makeRes();

    await openCase(makeReq({ orderId: "order-cod", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }), res, jest.fn());

    const { status, body } = answer(res);
    expect(status).toBe(409);
    expect(body.message).toBe(
      "This order already has a refund approved and it is being paid out by hand, so you cannot open another case.",
    );
    expect(prisma.__rows("order_cases")).toHaveLength(0);
  });

  it("says the same thing at the ask, which is the earlier door on the same order", async () => {
    // createHelpRequest carries its own copy of the refund refusal, so the sentence
    // has to be right in both places or a buyer who asks first reads the old one.
    seed({ orders: [cashOrder({ refundStatus: "manual_pending" })] });
    const res = makeRes();

    await createHelpRequest(
      makeReq({ orderId: "order-cod", type: "not_as_described", message: "The kettle arrived with a cracked lid." }),
      res,
      jest.fn(),
    );

    const { status, body } = answer(res);
    expect(status).toBe(409);
    expect(body.message).toBe(
      "This order already has a refund approved and it is being paid out by hand, so you cannot open another case.",
    );
    expect(prisma.__rows("help_requests")).toHaveLength(0);
  });

  it.each([
    ["refunded", "This order was already refunded."],
    ["manual_settled", "This order was already refunded."],
    // `pending` used to sit in this table, which is how the false sentence survived: a case
    // asserting it is a case enforcing it. A refund the job is retrying has not paid anyone.
    [
      "pending",
      "A refund on this order is on its way back to you and has not arrived yet, so a case cannot be opened for it while it is being sent.",
    ],
  ])("answers a %s order with the sentence that is true of it", async (state, sentence) => {
    // The owed words are for the states that mean "approved, not sent", the refunded words for
    // the one that means it was paid, and the in-flight words for the one still being retried.
    // Naming the states rather than branching on "not refunded" is what keeps each sentence
    // answerable for the state it is printed over.
    seed({ orders: [cashOrder({ refundStatus: state })], help_requests: [ask()] });
    const res = makeRes();

    await openCase(makeReq({ orderId: "order-cod", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }), res, jest.fn());

    expect(answer(res).body.message).toBe(sentence);
  });
});

// The class this file was migrated for, made self-detecting: a file whose transactions never
// reach the double, or whose writes escape it, fails here rather than passing on a callback
// that ran somewhere else. afterAll, not afterEach: a refusal case that answers before any
// transaction is opened is legitimate, a file where none of them reaches the double is not.
afterAll(() => {
  const double = (globalThis as any).__double;
  double.assertTransactionRan();
  double.assertNoEscapes();
});
