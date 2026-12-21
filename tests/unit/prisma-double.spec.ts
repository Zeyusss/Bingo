// The Prisma-shaped double's own proof. Each case below fails if the double goes back to
// answering a call instead of reading its argument, and the two journal cases fail in
// opposite directions, which is what makes "assert your branch" a real assertion.
import { prismaDouble } from "../helpers/prisma-double";

const SCHEMA = {
  orders: ["id", "total", "status", "refundStatus", "refundedMinor", "refundNote", "shopId", "items", "shop", "refundSettledIds", "refundSettledMovements", "refundFailedIds"],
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

  it("throws on a write naming an operator the client refuses, and leaves the row alone", async () => {
    // `pull` is not an argument this connector has: the real client rejects it at validation
    // with this sentence, before it sends a query, and the double accepting it is how a pull
    // shipped green once. Absence from the operator list would not be enough - the value would
    // fall through to a plain write - so the case pins the refusal and the untouched row.
    const db = prismaDouble(SCHEMA, seed());
    await expect(
      db.client.orders.updateMany({ where: { id: "o1" }, data: { refundSettledIds: { pull: "m1" } } }),
    ).rejects.toThrow(/Unknown argument `pull`. Did you mean `push`\?/);
    expect(db.rows.orders[0].refundSettledIds).toBeUndefined();
  });

  it("refuses the whole write, so a field before the refused one is not written", async () => {
    // The client validates the argument before it sends anything, so a refused operator on a
    // later field leaves the earlier ones untouched. A check inside the per-field loop would
    // have written refundNote before throwing, which is a half-write production never makes.
    const db = prismaDouble(SCHEMA, seed());
    await expect(
      db.client.orders.updateMany({
        where: { id: "o1" },
        data: { refundNote: "half written", refundSettledIds: { pull: "m1" } },
      }),
    ).rejects.toThrow(/Unknown argument `pull`/);
    expect(db.rows.orders[0].refundNote).toBeNull();
  });

  it("refuses a refused operator in a create, and adds no row", async () => {
    // The shape a pull actually shipped in: a create's data, which never reached applyData, so
    // the value was stored as a plain write and the case went green.
    const db = prismaDouble(SCHEMA, seed());
    await expect(
      db.client.orders.create({ data: { id: "o3", total: 100, status: "Paid", refundSettledIds: { pull: "m1" } } }),
    ).rejects.toThrow(/Unknown argument `pull`/);
    expect(db.rows.orders).toHaveLength(2);
  });

  it("does not read an inherited key on a data value as a refused operator", async () => {
    // The refusal lookup is a key the caller supplies, so on an object it walked the prototype:
    // a data value carrying its own `toString` was read as a refused operator and threw a
    // validation error whose message was the string "undefined". A Map only knows its own keys.
    const db = prismaDouble(SCHEMA, seed());
    await expect(
      db.client.orders.updateMany({ where: { id: "o1" }, data: { refundNote: { toString: "not an operator" } } }),
    ).resolves.toBeDefined();
    expect(db.rows.orders[0].refundNote).not.toBeNull();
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
    // `search` is a full-text filter this double cannot answer: it still throws rather than
    // matching, which is the defect the case is about. The list operators that used to sit
    // here (`has`, `hasSome`) are evaluated now, because a refund id lives in an array column
    // and the claim that a failure was already taken off is a NOT around `has`.
    const db = prismaDouble(SCHEMA, seed());
    return expect(
      db.client.orders.count({ where: { status: { search: "ai" } } }),
    ).rejects.toThrow(/does not implement the `search` operator/);
  });

  it("evaluates the list operators a refund id claim is written with", async () => {
    // Measured: every one of these threw before, so the lowering could not be driven against
    // a where that means anything. A row whose column is absent answers false to `has`, which
    // is what Prisma on Mongo does and the reason the refusals are written as a top-level NOT.
    const db = prismaDouble(SCHEMA, {
      orders: [
        { ...seed().orders[0], id: "o1", refundSettledIds: ["re_1", "re_2"] },
        { ...seed().orders[0], id: "o2", refundSettledIds: null },
      ],
    });
    expect(await db.client.orders.count({ where: { refundSettledIds: { has: "re_1" } } })).toBe(1);
    expect(await db.client.orders.count({ where: { refundSettledIds: { hasSome: ["re_9", "re_2"] } } })).toBe(1);
    expect(await db.client.orders.count({ where: { refundSettledIds: { hasEvery: ["re_1", "re_2"] } } })).toBe(1);
    expect(await db.client.orders.count({ where: { refundSettledIds: { isEmpty: true } } })).toBe(1);
    // The claim's own shape: an id already counted is refused, and the row with no list is not.
    expect(
      await db.client.orders.count({ where: { NOT: [{ refundSettledIds: { has: "re_1" } }] } }),
    ).toBe(1);
  });

  it("evaluates contains, startsWith and endsWith, and folds case only when asked", async () => {
    const db = prismaDouble(SCHEMA, seed());
    // Measured before the string filters existed: every one of these threw, so a route
    // whose search box is `contains` could not be driven through the double at all.
    expect(await db.client.orders.count({ where: { status: { contains: "anc" } } })).toBe(1);
    expect(await db.client.orders.count({ where: { status: { contains: "ANC" } } })).toBe(0);
    expect(
      await db.client.orders.count({ where: { status: { contains: "ANC", mode: "insensitive" } } }),
    ).toBe(1);
    expect(await db.client.orders.count({ where: { status: { startsWith: "Canc" } } })).toBe(1);
    expect(await db.client.orders.count({ where: { status: { endsWith: "led" } } })).toBe(1);
    expect(await db.client.orders.count({ where: { status: { endsWith: "aid" } } })).toBe(1);
    expect(await db.client.orders.count({ where: { status: { endsWith: "AID" } } })).toBe(0);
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

  it("does not match a plain null against a field the row never carried", async () => {
    // Prisma 6 on Mongo does not match `{ field: null }` against an absent field - the rule
    // `packages/libs/mongo/unset.ts` documents, and the reason `unset()` exists. A double that
    // matched the absent field here would be kinder than the database, and every case built on it
    // for an optional column would pass over the defect it was written to catch: the claim that
    // matches nothing still "matches" in the test. So the distinction is pinned here, on the helper
    // itself, rather than trusted from the helper's reading.
    //
    // The `equals: null` arm in "counts a write whose where is a list of clauses" above is not this
    // question and does not make this case redundant: its subject is the list of clauses, its fixture
    // carries the field on one row only, so it reds if `equals: null` stops matching an explicit null
    // and stays green if a plain null starts matching absent rows.
    const db = prismaDouble(SCHEMA, {
      // o1 never carried the column; o2 carries an explicit null. They are not the same row to
      // Prisma, and the two filters below are not the same question.
      orders: [{ id: "o1", total: 100, shopId: "s1" }, { ...seed().orders[0], id: "o2", refundNote: null }],
      order_events: [],
    });

    expect(await db.client.orders.findMany({ where: { refundNote: null } })).toHaveLength(1);
    expect((await db.client.orders.findMany({ where: { refundNote: null } }))[0].id).toBe("o2");
    // The absent row is reachable, but only through the operator that says so.
    expect((await db.client.orders.findMany({ where: { refundNote: { isSet: false } } }))[0].id).toBe("o1");
    // And `equals: null` behaves the same way, so the two spellings cannot drift apart.
    expect((await db.client.orders.findMany({ where: { refundNote: { equals: null } } }))[0].id).toBe("o2");
  });

  it("reads isSet from the row's keys, so an explicit null is set and a missing key is not", async () => {
    // `{ isSet: true }` and `{ isSet: true, not: null }` are different filters on Mongo, and the
    // repo's own clauses depend on the difference: seller-ledger-repair-filters.ts and
    // case-sweep.job.ts both write both halves, and say a sweep reading `isSet` alone would treat a
    // stored null as a date. Reading the value instead of the row made those the same filter here,
    // so no case could pin it. Absence is a fact about the row, so it is read with `in`.
    const db = prismaDouble(SCHEMA, {
      orders: [
        { id: "absent", total: 100, shopId: "s1" },
        { ...seed().orders[0], id: "null", refundNote: null },
        { ...seed().orders[0], id: "set", refundNote: "restocked" },
      ],
      order_events: [],
    });
    const ids = async (where: any) =>
      (await db.client.orders.findMany({ where })).map((row: any) => row.id).sort();

    expect(await ids({ refundNote: { isSet: true } })).toEqual(["null", "set"]);
    expect(await ids({ refundNote: { isSet: false } })).toEqual(["absent"]);
    expect(await ids({ refundNote: { isSet: true, not: null } })).toEqual(["set"]);
  });

  it("treats a key holding undefined as present, which is a state the database cannot store", async () => {
    // Prisma refuses to write undefined, so this is the one question whose answer belongs to the
    // helper rather than to the client. It is pinned so a fixture author can read which way it
    // went: a case that means "the column was never written" omits the key, and a fixture that
    // writes undefined is asserting this double.
    const db = prismaDouble(SCHEMA, {
      orders: [
        { id: "absent", total: 100, shopId: "s1" },
        { id: "undefined", total: 100, shopId: "s1", refundNote: undefined },
      ],
      order_events: [],
    });
    const ids = async (where: any) =>
      (await db.client.orders.findMany({ where })).map((row: any) => row.id).sort();

    expect(await ids({ refundNote: { isSet: false } })).toEqual(["absent"]);
    expect(await ids({ refundNote: { isSet: true } })).toEqual(["undefined"]);
  });

  it("does not match a comparison operator against a field the row never carried", async () => {
    // The same rule, one operator further. Measured on a fresh order carrying no refundStatus,
    // `{ refundStatus: { notIn: [...] } }` and `{ refundStatus: { not: "pending" } }` both matched 0
    // rows - seller-ledger-repair-filters.ts records that run, and packages/libs/mongo/unset.ts the
    // rule. A double that let either match would make `...unset("refundStatus").OR` redundant in
    // every case that asserts a clause built with it: the case would stay green with the arm
    // deleted, which is exactly the regression the arm exists to catch.
    const db = prismaDouble(SCHEMA, {
      orders: [
        { id: "absent", total: 100, shopId: "s1" },
        { ...seed().orders[0], id: "pending", refundStatus: "pending" },
      ],
      order_events: [],
    });
    const ids = async (where: any) =>
      (await db.client.orders.findMany({ where })).map((row: any) => row.id).sort();

    expect(await ids({ refundStatus: { notIn: ["pending"] } })).toEqual([]);
    expect(await ids({ refundStatus: { not: "pending" } })).toEqual([]);
    // The row that carries the column is still selected by both, so neither assertion above can
    // pass by the double matching nothing at all.
    expect(await ids({ refundStatus: { notIn: ["refunded"] } })).toEqual(["pending"]);
    expect(await ids({ refundStatus: { not: "refunded" } })).toEqual(["pending"]);
    // Absence is still reachable, through the one operator that asks about it.
    expect(await ids({ refundStatus: { isSet: false } })).toEqual(["absent"]);
  });

  it("negates a nested comparison, so `{ not: { gt: 0 } }` is not the same filter as no filter", async () => {
    // Prisma's field-level `not` takes a filter as well as a value. The double read it as
    // `value === c.not`, which is object identity: true for a scalar, never true for an operator
    // map, so `{ not: { gt: 0 } }` fell through and matched every row. A case pinning a filter
    // written that way was green whether or not the clause excluded anything.
    const db = prismaDouble(SCHEMA, {
      orders: [
        { ...seed().orders[0], id: "spent", refundedMinor: 5000 },
        { ...seed().orders[0], id: "clean", refundedMinor: 0 },
      ],
      order_events: [],
    });
    const ids = async (where: any) =>
      (await db.client.orders.findMany({ where })).map((row: any) => row.id).sort();

    expect(await ids({ refundedMinor: { gt: 0 } })).toEqual(["spent"]);
    expect(await ids({ refundedMinor: { not: { gt: 0 } } })).toEqual(["clean"]);
    // The negation of a comparison the row cannot answer is the comparison, not its absence.
    expect(await ids({ refundedMinor: { not: { lt: 0 } } })).toEqual(["clean", "spent"]);
  });

  it("answers a `not` over an absent field the way the client does: it matches nothing", async () => {
    // The absence rule sits above the operator block, so a recursive `not` inherits it rather than
    // re-deriving it: a field the row never carried is refused before any operator is read, and a
    // negation of a comparison against it selects nothing - which is what was measured on a fresh
    // order carrying no refundStatus. A naive `not` that evaluated its operand against `undefined`
    // would match that row instead, and every case relying on `unset()` would lose its arm.
    const db = prismaDouble(SCHEMA, {
      orders: [
        { id: "absent", total: 100, shopId: "s1" },
        { ...seed().orders[0], id: "pending", refundStatus: "pending" },
      ],
      order_events: [],
    });
    const ids = async (where: any) =>
      (await db.client.orders.findMany({ where })).map((row: any) => row.id).sort();

    expect(await ids({ refundStatus: { not: { equals: "refunded" } } })).toEqual(["pending"]);
  });

  it("refuses an operator it cannot evaluate inside a `not` operand", async () => {
    // The operand is a filter, so it gets the same refusal a top-level clause gets. Reading only
    // the top-level keys let a `not` wrapping an unimplemented operator through as a negation of
    // nothing, which is the match-everything defect one level down.
    const db = prismaDouble(SCHEMA, seed());
    await expect(
      db.client.orders.findMany({ where: { refundStatus: { not: { near: "pending" } } } }),
    ).rejects.toThrow(/does not implement the `near` operator on `refundStatus`/);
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

  it("pages with skip, offset first and limit second", async () => {
    const db = prismaDouble(schema, seed);
    // Measured on this three-row seed before the offset was implemented: `skip: 2` threw, so
    // the one case in the repo that asks for a page other than the first could only be
    // written against a hand-written fake - and the assertion that the page size is clamped
    // could not see the clamping.
    expect((await db.client.orders.findMany({ skip: 2 })).map((row: any) => row.id)).toEqual(["o3"]);
    expect((await db.client.orders.findMany({ skip: 1, take: 1 })).map((row: any) => row.id)).toEqual(["o2"]);
    expect((await db.client.orders.findMany({ skip: 0, take: 2 })).map((row: any) => row.id)).toEqual(["o1", "o2"]);
    // Past the end is an empty page, not the first page: the defect an ignoring double has.
    expect(await db.client.orders.findMany({ skip: 9 })).toEqual([]);
  });

  it("refuses skip where the answer is one row or one number", async () => {
    const db = prismaDouble(schema, seed);
    // findFirst and count cannot honour an offset without changing what they answer, so they
    // refuse it rather than ignore it - the same rule as the operators above.
    await expect(db.client.orders.findFirst({ skip: 1 })).rejects.toThrow(
      /does not implement `skip` on `findFirst`/,
    );
    await expect(db.client.orders.count({ skip: 1 })).rejects.toThrow(
      /does not implement `skip` on `count`/,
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

describe("relations the row carries", () => {
  // A seller list filters on `user: { name: { contains } }` and selects the buyer down to
  // the fields it may see. Both used to throw: the filter because relations were refused
  // outright, the select because a nested select was passed through whole, which handed
  // the case the buyer's email under a select that never asked for it.
  const schema = { orders: ["id", "shop", "user"], shops: ["id", "name", "sellerId"], users: ["id", "name", "email"] };
  const seed = () => ({
    orders: [
      { id: "o1", shop: { id: "s1", name: "The Shop", sellerId: "seller-1" }, user: { id: "u1", name: "Buyer One", email: "buyer@example.com" } },
      { id: "o2", shop: { id: "s1", name: "Other", sellerId: "seller-2" }, user: { id: "u2", name: "Someone Else", email: "else@example.com" } },
    ],
    shops: [],
    users: [],
  });

  it("answers a filter on a relation the row carries", async () => {
    const db = prismaDouble(schema, seed());
    expect(
      await db.client.orders.count({ where: { user: { name: { contains: "buyer", mode: "insensitive" } } } }),
    ).toBe(1);
    expect(await db.client.orders.count({ where: { shop: { name: "Other" } } })).toBe(1);
    expect(await db.client.orders.count({ where: { shop: { name: "Neither" } } })).toBe(0);
  });

  it("refuses a relation filter on a row that carries no related row", async () => {
    const db = prismaDouble(schema, { orders: [{ id: "o1", user: null }], shops: [], users: [] });
    await expect(
      db.client.orders.count({ where: { user: { name: { contains: "x" } } } }),
    ).rejects.toThrow(/cannot evaluate a filter on `user`/);
  });

  it("projects a nested select instead of passing the relation through whole", async () => {
    const db = prismaDouble(schema, seed());
    const rows = await db.client.orders.findMany({
      select: { id: true, user: { select: { name: true } } },
    });
    // The address is not in the answer because the select did not ask for it, which is the
    // only reason the seller-facing case on top of this is a guard rather than a hope.
    expect(rows).toEqual([
      { id: "o1", user: { name: "Buyer One" } },
      { id: "o2", user: { name: "Someone Else" } },
    ]);
    expect(JSON.stringify(rows)).not.toContain("buyer@example.com");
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

describe("the raw path, which is how a two-typed column is read", () => {
  const rawSchema = {
    order_cases: ["id", "orderId", "status", "decidedAt"],
  };
  const rawSeed = () => ({
    order_cases: [
      // The column holds two types: one row is found by the ObjectId arm, one by the string
      // arm. A double that answered the read without looking at the match would find both for
      // either question, and the reader this exists to test would look correct while missing
      // exactly the rows it was written for.
      { id: "case-hex", orderId: "6512a1b2c3d4e5f60718293a", status: "decided", decidedAt: new Date("2026-12-01T00:00:00Z") },
      { id: "case-str", orderId: "order-as-a-string", status: "decided", decidedAt: new Date("2026-12-05T00:00:00Z") },
    ],
  });

  it("matches the ObjectId arm and the string arm separately", async () => {
    const db = prismaDouble(rawSchema, rawSeed());
    const ids = async (pipeline: any[]) =>
      (await db.client.order_cases.aggregateRaw({ pipeline })).map((row: any) => row.id);
    // Each arm on its own: the ObjectId arm finds the row whose column holds an ObjectId, the
    // string arm finds the row whose column holds a string. A double that answered either
    // question with the whole table would pass a reader that never built the match at all.
    expect(await ids([{ $match: { orderId: { $in: [{ $oid: "6512a1b2c3d4e5f60718293a" }] } } }])).toEqual(["case-hex"]);
    expect(await ids([{ $match: { orderId: { $in: ["order-as-a-string"] } } }])).toEqual(["case-str"]);
    // And the reader's own shape, both forms of one id, finds the row whichever type it holds.
    expect(
      await ids([{ $match: { orderId: { $in: [{ $oid: "6512a1b2c3d4e5f60718293a" }, "6512a1b2c3d4e5f60718293a"] } } }]),
    ).toEqual(["case-hex"]);
  });

  it("sorts by the field it was given, and a missing value last", async () => {
    const db = prismaDouble(rawSchema, rawSeed());
    const sorted = await db.client.order_cases.aggregateRaw({
      pipeline: [{ $sort: { decidedAt: -1 } }],
    });
    expect(sorted.map((row: any) => row.id)).toEqual(["case-str", "case-hex"]);
    db.rows.order_cases[0].decidedAt = null;
    const withNull = await db.client.order_cases.aggregateRaw({ pipeline: [{ $sort: { decidedAt: -1 } }] });
    expect(withNull.map((row: any) => row.id)).toEqual(["case-str", "case-hex"]);
  });

  it("projects `_id` as the row's id, which is the shape the server returns", async () => {
    // `orderIdsWithStringShopId` asks for `{ _id: 1 }` and reads the id back out of it. A double
    // that dropped the stage would answer the whole row, and one that answered `_id` as absent
    // would make the reader look like it found nothing - which is a green case for the wrong
    // reason, since an empty id set is a real answer here.
    const db = prismaDouble(rawSchema, rawSeed());
    const rows = await db.client.order_cases.aggregateRaw({
      pipeline: [{ $match: { status: "decided" } }, { $project: { _id: 1 } }],
    });
    expect(rows).toEqual([{ _id: "case-hex" }, { _id: "case-str" }]);
  });

  it("refuses a projection of a field the model does not have", () => {
    const db = prismaDouble(rawSchema, rawSeed());
    return expect(
      db.client.order_cases.aggregateRaw({ pipeline: [{ $project: { notAColumn: 1 } }] }),
    ).rejects.toThrow(/Unknown field `notAColumn` for project statement/);
  });

  it("refuses a stage it does not implement instead of ignoring it", () => {
    // A stage answered as absent changes which rows come back, and the case that depended on
    // it would pass for the wrong reason.
    const db = prismaDouble(rawSchema, rawSeed());
    return expect(
      db.client.order_cases.aggregateRaw({ pipeline: [{ $group: { _id: "$orderId" } }] }),
    ).rejects.toThrow(/does not implement the aggregate stage \$group/);
  });
});
