// The Prisma-shaped double's own proof. Each case below fails if the double goes back to
// answering a call instead of reading its argument, and the two journal cases fail in
// opposite directions, which is what makes "assert your branch" a real assertion.
import { prismaDouble } from "../helpers/prisma-double";

const SCHEMA = {
  orders: ["id", "total", "status", "refundStatus", "refundedMinor", "refundNote", "shopId", "items", "shop"],
  order_events: ["id", "orderId", "seq", "kind"],
  shops: ["id", "sellerId", "name"],
};

const seed = () => ({
  orders: [
    { id: "o1", total: 500, status: "Cancelled", refundStatus: "pending", refundedMinor: 0, refundNote: null, shopId: "s1" },
    { id: "o2", total: 250, status: "Paid", refundStatus: null, refundedMinor: 0, refundNote: null, shopId: "s1" },
  ],
  order_events: [],
});

describe("a double that reads its argument", () => {
  it("throws on a select naming a field the model does not have", () => {
    // The currency-select defect: Prisma refuses this query, and a double that ignores the
    // select is the only reason a suite can be green on it.
    const db = prismaDouble(SCHEMA, seed());
    return expect(db.client.orders.findMany({ select: { id: true, currency: true } })).rejects.toThrow(
      /Unknown field `currency` for select statement on model `orders`/,
    );
  });

  it("throws on a write naming a field the model does not have", () => {
    const db = prismaDouble(SCHEMA, seed());
    return expect(db.client.orders.updateMany({ where: { id: "o1" }, data: { currency: "usd" } })).rejects.toThrow(
      /Unknown field `currency` for data statement/,
    );
  });

  it("throws a queued write failure and leaves the row alone", async () => {
    // Fault injection, the one thing a case may tell the double: a write that fails
    // in production must reach the caller's error path, and the row must not carry
    // the half-write. It still cannot be told what a write returns.
    const db = prismaDouble(SCHEMA, seed());
    db.failNext("orders", "update", new Error("write conflict"));
    await expect(
      db.client.orders.update({ where: { id: "o1" }, data: { refundNote: "changed" } }),
    ).rejects.toThrow("write conflict");
    expect(db.rows.orders[0].refundNote).toBeNull();
    // Once, not always: the next write goes through.
    await db.client.orders.update({ where: { id: "o1" }, data: { refundNote: "changed" } });
    expect(db.rows.orders[0].refundNote).toBe("changed");
  });

  it("returns a seeded date as a date, not a string", async () => {
    // Prisma hands back Date objects. A double that JSON-clones its rows makes
    // `row.deliveredAt.getTime()` throw for a reason production never has, and the
    // case that would have caught a real defect fails on the instrument instead.
    const when = new Date("2026-01-02T03:04:05.000Z");
    const db = prismaDouble({ ...SCHEMA, orders: [...SCHEMA.orders, "deliveredAt"] }, {
      orders: [{ ...seed().orders[0], deliveredAt: when }],
      order_events: [],
    });
    const row = await db.client.orders.findUnique({ where: { id: "o1" } });
    expect(row.deliveredAt).toBeInstanceOf(Date);
    expect(row.deliveredAt.getTime()).toBe(when.getTime());
  });

  it("refuses a relation filter instead of matching every row", () => {
    // `some` is a filter the double cannot evaluate. Matching it would return the
    // row for a condition nothing checked, which is the defect this helper exists to
    // remove, wearing the opposite face.
    const db = prismaDouble(SCHEMA, { orders: [{ ...seed().orders[0], items: [{ id: "i1" }] }] });
    return expect(
      db.client.orders.updateMany({
        where: { id: "o1", items: { some: { id: "no-such-item" } } },
        data: { refundStatus: "refunded" },
      }),
    ).rejects.toThrow(/does not implement the relation filter `some`/);
  });

  it("refuses an operator it does not evaluate instead of matching every row", () => {
    const db = prismaDouble(SCHEMA, seed());
    return expect(
      db.client.orders.count({ where: { status: { contains: "ai" } } }),
    ).rejects.toThrow(/does not implement the `contains` operator/);
  });

  it("honours NOT, so a negated filter excludes the row it names", async () => {
    // NOT was skipped entirely, which made every negated filter match everything.
    const db = prismaDouble(SCHEMA, seed());
    const rows = await db.client.orders.findMany({ where: { NOT: { status: "Cancelled" } } });
    expect(rows.map((row: any) => row.id)).toEqual(["o2"]);
  });

  it("throws on a nested select naming a field that exists in no model", () => {
    // The currency defect one level deeper: the top-level check never looked inside
    // a relation's select, so a field the related model does not have passed.
    const db = prismaDouble(SCHEMA, seed());
    return expect(
      db.client.orders.findUnique({
        where: { id: "o1" },
        select: { id: true, shop: { select: { sellerId: true, notAField: true } } },
      }),
    ).rejects.toThrow(/Unknown field `notAField` in the nested select under `shop`/);
  });

  it("answers an update with the projection the select asked for", async () => {
    const db = prismaDouble(SCHEMA, seed());
    const row = await db.client.orders.update({
      where: { id: "o1" },
      data: { refundNote: "changed" },
      select: { id: true, refundNote: true },
    });
    expect(row).toEqual({ id: "o1", refundNote: "changed" });
  });

  it("clones a Map and a class instance as themselves, not as plain objects", async () => {
    // The JSON round trip this replaced turned a Map into {} and a Prisma Decimal
    // into a string: fixing Date alone fixed the instance, not the class.
    class Money {
      constructor(public minor: number) {}
      get major() {
        return this.minor / 100;
      }
    }
    const db = prismaDouble({ ...SCHEMA, orders: [...SCHEMA.orders, "amount", "tags"] }, {
      orders: [{ ...seed().orders[0], amount: new Money(1250), tags: new Map([["a", 1]]) }],
    });
    const row = await db.client.orders.findUnique({ where: { id: "o1" } });
    expect(row.amount).toBeInstanceOf(Money);
    expect(row.amount.major).toBe(12.5);
    expect(row.tags).toBeInstanceOf(Map);
    expect(row.tags.get("a")).toBe(1);
  });

  it("counts a write whose where is a list of clauses", async () => {
    // A guarded write puts its conditions in an AND list. The list is clauses, not
    // fields: reading its index as a field name refuses every such write, which is
    // how this helper failed the first file that used it for real.
    const db = prismaDouble({ ...SCHEMA, orders: [...SCHEMA.orders, "refundAttempts"] }, {
      orders: [{ ...seed().orders[0], refundAttempts: null }, seed().orders[1]],
      order_events: [],
    });
    const written = await db.client.orders.updateMany({
      where: { id: "o1", AND: [{ refundStatus: "pending" }, { refundAttempts: { equals: null } }] },
      data: { refundStatus: "refunded" },
    });
    expect(written.count).toBe(1);
    expect(db.rows.orders[0].refundStatus).toBe("refunded");
  });

  it("still refuses an unknown field inside a list of clauses", () => {
    const db = prismaDouble(SCHEMA, seed());
    return expect(
      db.client.orders.updateMany({
        where: { id: "o1", AND: [{ refundStauts: "pending" }] },
        data: { refundStatus: "refunded" },
      }),
    ).rejects.toThrow(/Unknown field `refundStauts` for where statement/);
  });

  it("projects, so a field the select did not name is absent rather than present", () => {
    // The projection defect: a fake that returns the row it was given lets a suite read a
    // column the real select never asked for.
    const db = prismaDouble(SCHEMA, seed());
    return db.client.orders
      .findUnique({ where: { id: "o1" }, select: { id: true, status: true } })
      .then((row: any) => {
        expect(row).toEqual({ id: "o1", status: "Cancelled" });
        expect("refundNote" in row).toBe(false);
      });
  });

  it("counts the rows its where matched, and answers zero when it matched none", async () => {
    // The count defect: a guarded write whose where matches nothing must answer { count: 0 }
    // because the data says so, not because the test resolved the mock to 0.
    const db = prismaDouble(SCHEMA, seed());
    const hit = await db.client.orders.updateMany({ where: { id: "o1", refundStatus: "pending" }, data: { refundStatus: "refunded" } });
    expect(hit).toEqual({ count: 1 });
    const miss = await db.client.orders.updateMany({ where: { id: "o1", refundStatus: "pending" }, data: { refundStatus: "refunded" } });
    expect(miss).toEqual({ count: 0 });
    expect(db.rows.orders[0].refundStatus).toBe("refunded");
  });

  it("applies the operators, and only to the rows the where matched", async () => {
    const db = prismaDouble(SCHEMA, seed());
    await db.client.orders.updateMany({ where: { shopId: "s1", status: "Cancelled" }, data: { refundedMinor: { increment: 500 } } });
    expect(db.rows.orders[0].refundedMinor).toBe(500);
    expect(db.rows.orders[1].refundedMinor).toBe(0);
  });

  it("answers the same question twice the same way, so a case cannot pass on its own answer", async () => {
    const db = prismaDouble(SCHEMA, seed());
    const first = await db.client.orders.findMany({ where: { shopId: "s1" }, select: { id: true } });
    const second = await db.client.orders.findMany({ where: { shopId: "s1" }, select: { id: true } });
    expect(first).toEqual(second);
    expect(first).toHaveLength(2);
  });
});

describe("the two forms, and the branch a case asserts", () => {
  // The writer's real shape: read the last sequence number, then append an event.
  const write = async (client: any) => {
    const last = await client.orders.findUnique({ where: { id: "o1" }, select: { id: true } });
    await client.order_events.create({ data: { id: "e1", orderId: "o1", seq: 1, kind: "status" } });
    return last;
  };

  it("journals the transaction branch: begin, the reads and writes on tx, end", async () => {
    const db = prismaDouble(SCHEMA, seed(), { transaction: true });
    await db.client.$transaction(async (tx: any) => write(tx));
    expect(db.journal).toEqual(["begin", "orders.findUnique@tx", "order_events.create@tx", "end"]);
  });

  it("journals the other branch when the handle has no $transaction", async () => {
    const db = prismaDouble(SCHEMA, seed(), { transaction: false });
    expect(db.client.$transaction).toBeUndefined();
    await write(db.client);
    expect(db.journal).toEqual(["orders.findUnique@root", "order_events.create@root"]);
  });

  it("fails a transaction-branch assertion when the handle loses $transaction", async () => {
    // The bar for a migrated case. The assertion below is the one from the first case in
    // this block, word for word, run against the handle that cannot open a transaction. It
    // must throw, or the branch assertion is decoration and the migration moved code
    // without proving anything.
    const db = prismaDouble(SCHEMA, seed(), { transaction: false });
    await write(db.client);
    expect(() =>
      expect(db.journal).toEqual(["begin", "orders.findUnique@tx", "order_events.create@tx", "end"]),
    ).toThrow();
  });
});

describe("query arguments the double does not implement", () => {
  // Measured on a three-row seed: `skip: 2` answered all three rows, `skip: 1, take: 1`
  // answered o1, `cursor: { id: "o2" }` answered o1, and `distinct: ["status"]` answered
  // three rows where two statuses exist. Each of those is a read the case never made, and
  // a paging or de-duplicating spec written on top of one would be green on a lie.
  const schema = { orders: ["id", "status"] };
  const seed = {
    orders: [
      { id: "o1", status: "paid" },
      { id: "o2", status: "paid" },
      { id: "o3", status: "refunded" },
    ],
  };

  it("refuses skip rather than answering the rows a real client would have skipped", async () => {
    const db = prismaDouble(schema, seed);
    await expect(db.client.orders.findMany({ skip: 2 })).rejects.toThrow(
      /does not implement the `skip` query argument/,
    );
    // findFirst and count take the same argument, so they refuse it for the same reason.
    await expect(db.client.orders.findFirst({ skip: 1 })).rejects.toThrow(
      /does not implement the `skip` query argument/,
    );
    await expect(db.client.orders.count({ skip: 1 })).rejects.toThrow(
      /does not implement the `skip` query argument/,
    );
  });

  it("refuses cursor, because the answer depends on where the read starts", async () => {
    const db = prismaDouble(schema, seed);
    await expect(
      db.client.orders.findMany({ cursor: { id: "o2" }, take: 1 }),
    ).rejects.toThrow(/does not implement the `cursor` query argument/);
    await expect(db.client.orders.findFirst({ cursor: { id: "o2" } })).rejects.toThrow(
      /does not implement the `cursor` query argument/,
    );
    await expect(db.client.orders.count({ cursor: { id: "o2" } })).rejects.toThrow(
      /does not implement the `cursor` query argument/,
    );
  });

  it("refuses distinct, because it would have to de-duplicate rows it returns whole", async () => {
    const db = prismaDouble(schema, seed);
    await expect(db.client.orders.findMany({ distinct: ["status"] })).rejects.toThrow(
      /does not implement the `distinct` query argument/,
    );
    await expect(db.client.orders.findFirst({ distinct: ["status"] })).rejects.toThrow(
      /does not implement the `distinct` query argument/,
    );
    await expect(db.client.orders.count({ distinct: ["status"] })).rejects.toThrow(
      /does not implement the `distinct` query argument/,
    );
  });
});

describe("a transaction that throws", () => {
  // Measured before this case existed: a write inside a throwing $transaction stayed
  // written, so the retry cases built on this double would have run on top of the failed
  // attempt's rows and been green on a fake.
  const schema = { orders: ["id", "status"] };
  const seed = { orders: [{ id: "o1", status: "paid" }] };

  it("discards the attempt's writes, so a retry starts from the rows the attempt found", async () => {
    const db = prismaDouble(schema, seed);

    await expect(
      db.client.$transaction(async (tx: any) => {
        await tx.orders.updateMany({ where: { id: "o1" }, data: { status: "refunded" } });
        throw Object.assign(new Error("write conflict"), { code: "P2034" });
      }),
    ).rejects.toThrow("write conflict");

    expect(db.rows.orders[0].status).toBe("paid");
    // The attempt is still in the record: what was tried is not rolled back, only the rows.
    expect(db.journal).toContain("orders.updateMany@tx");
  });

  it("keeps a committed transaction's writes, so the rollback is not a blanket undo", async () => {
    const db = prismaDouble(schema, seed);
    await db.client.$transaction(async (tx: any) => {
      await tx.orders.updateMany({ where: { id: "o1" }, data: { status: "refunded" } });
    });
    expect(db.rows.orders[0].status).toBe("refunded");
  });
});
