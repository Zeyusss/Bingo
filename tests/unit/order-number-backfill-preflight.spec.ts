// The refusal in front of the order-number backfill.
//
// The backfill reserves its block from `order_number_counter` and then writes one number per
// row, guarded on the row still having none. That guard makes an overwrite impossible, and it
// does nothing about the other half: a counter BELOW the numbers already on orders hands out a
// block that overlaps them, the `$set` breaks the unique index, and the run stops partway with
// the counter already moved by the whole block and the rows before it numbered. The failure is
// not a refusal, it is a half-migrated collection.
//
// So the cases below are about the refusal and about what it must not cost:
//
// - a counter behind the data stops the run, and NOTHING is written - not the seed insert, not
//   the `$inc`, not a row - because "we noticed but reserved the block anyway" is the incident;
// - the dry run refuses too, so an operator learns this before typing --apply;
// - a counter at the high-water, ahead of it, or absent on a database with no numbered orders
//   all proceed exactly as they did before the refusal existed;
// - a database with nothing missing never reads the counter at all, so a fully numbered
//   collection still exits 0 even if its counter is behind.
//
// The last group pins the numeric high-water itself. Mongo compares strings, so a $max over the
// label answers ORD-9999 on a database that reached ORD-10000 - and a pre-flight that compares
// against 9999 passes a block that collides. That is why the pipeline converts, and why the
// stages are asserted rather than assumed.

const { runBackfill, preflight, highWaterPipeline, instantOf, placedAt } = require("../../scripts/lib/order-number-backfill.js");

const PREFIX = "ORD";
const START = 1001;
const COLLECTION = "order_number_counter";
const ID = "order_number";

const options = (over: any = {}) => ({
  prefix: PREFIX,
  start: START,
  counterCollection: COLLECTION,
  counterId: ID,
  ...over,
});

const at = (day: number) => new Date(Date.UTC(2026, 0, day, 12));

const order = (id: string, orderNumber: string | null | undefined, day: number) => {
  const row: any = { _id: id, createdAt: at(day), total: 100, status: "placed" };
  if (orderNumber !== undefined) row.orderNumber = orderNumber;
  return row;
};

// The read's own filter, applied to the rows rather than ignored.
//
// A fake that answers `find` with whatever it was handed exercises no filter at all, and that is
// how a mutation that widens the selection survives the whole file. It throws on a clause it does
// not understand in full, so a filter that changes shape fails here instead of passing because
// the fake stopped looking.
const missingNumber = (row: any, filter: any): boolean => {
  const arms = filter?.$or;
  if (!Array.isArray(arms)) throw new Error(`the fake does not understand the orders filter: ${JSON.stringify(filter)}`);
  return arms.some((arm: any) => {
    if (arm?.orderNumber?.$exists === false) return !("orderNumber" in row) || row.orderNumber === undefined;
    if (arm?.orderNumber === null) return row.orderNumber === null;
    throw new Error(`the fake does not understand an arm of the orders filter: ${JSON.stringify(arm)}`);
  });
};

// The numeric rule the pipeline carries, mirrored so the fake can answer it. The stages that
// carry it are asserted separately below, and this throws when the pipeline no longer has the
// shape it is mirroring - so a rewrite fails loudly instead of quietly answering from a stale
// reading of what the pipeline does.
const highWaterOf = (rows: any[]) => {
  const shaped = /^ORD-[1-9][0-9]*$/;
  let highest: number | null = null;
  let unreadable = 0;
  let unreadableSample: string | null = null;
  for (const row of rows) {
    const label = row?.orderNumber;
    if (typeof label !== "string" || label === "") continue;
    const digits = label.split("-")[1];
    const value = digits === undefined ? null : Number(digits);
    const canonical = shaped.test(label) && Number.isInteger(value) && (value as number) >= START;
    if (canonical) {
      highest = highest === null ? (value as number) : Math.max(highest, value as number);
    } else {
      unreadable += 1;
      if (unreadableSample === null || String(label) > unreadableSample) unreadableSample = String(label);
    }
  }
  return { highest, unreadable, unreadableSample };
};

const fakePrisma = ({ orders = [], counter = null }: any = {}) => {
  const rows = orders.map((row: any) => ({ ...row }));
  let counterRow = counter ? { ...counter } : null;
  const commands: any[] = [];

  const writes = () => commands.filter((c: any) => c.insert || c.findAndModify || c.update);

  const prisma = {
    $runCommandRaw: async (command: any) => {
      commands.push(command);
      if (command.find === "orders") {
        const matched = rows.filter((row: any) => missingNumber(row, command.filter));
        // Sorted the way the server sorts, through the same unwrapping the script uses: a raw
        // reply carries `createdAt` as `{ $date }`, and subtracting two of those is NaN.
        matched.sort((a: any, b: any) => instantOf(a.createdAt) - instantOf(b.createdAt));
        return { cursor: { firstBatch: matched } };
      }
      if (command.find === COLLECTION) {
        if (command.filter?._id !== ID) throw new Error(`the fake only knows ${COLLECTION}/${ID}`);
        return { cursor: { firstBatch: counterRow ? [counterRow] : [] } };
      }
      if (command.insert === COLLECTION) {
        if (counterRow) throw new Error("duplicate key: the counter already exists");
        counterRow = { ...command.documents[0] };
        return { n: 1 };
      }
      if (command.findAndModify === COLLECTION) {
        if (!commandRow.understands(command, "$inc", "seq")) throw new Error(`the fake does not understand ${JSON.stringify(command)}`);
        counterRow = { ...(counterRow ?? { _id: ID, seq: START - 1 }) };
        counterRow.seq = Number(counterRow.seq) + Number(command.update.$inc.seq);
        return { value: { ...counterRow } };
      }
      if (command.update === "orders") {
        const one = command.updates?.[0];
        if (!one || command.updates.length !== 1 || one.multi !== false) {
          throw new Error(`the fake expects one single-row update per command: ${JSON.stringify(command)}`);
        }
        if (!missingNumber(one.q ?? {}, one.q)) throw new Error("the write is not guarded on the row still having no number");
        const row = rows.find((candidate: any) => candidate._id === one.q._id);
        if (!row) return { nModified: 0 };
        if (!missingNumber(row, one.q)) return { nModified: 0 };
        row.orderNumber = one.u.$set.orderNumber;
        return { nModified: 1 };
      }
      if (command.aggregate === "orders") {
        const group = (command.pipeline ?? []).find((stage: any) => stage.$group);
        if (!group) throw new Error("the fake does not understand an aggregate with no $group");
        if (group.$group._id === null) {
          const answer = highWaterOf(rows);
          return {
            cursor: {
              firstBatch: [answer.highest === null && answer.unreadable === 0 ? {} : answer],
            },
          };
        }
        if (group.$group._id === "$orderNumber") {
          const counts = new Map<string, number>();
          for (const row of rows) {
            if (typeof row.orderNumber === "string" && row.orderNumber > "") {
              counts.set(row.orderNumber, (counts.get(row.orderNumber) ?? 0) + 1);
            }
          }
          const shared = [...counts.entries()]
            .filter(([, n]) => n > 1)
            .map(([label, n]) => ({ _id: label, n }));
          return { cursor: { firstBatch: shared } };
        }
        throw new Error(`the fake does not understand a $group on ${JSON.stringify(group.$group._id)}`);
      }
      throw new Error(`the fake does not understand ${JSON.stringify(command)}`);
    },
  };

  const commandRow = {
    understands: (command: any, operator: string, field: string) =>
      Boolean(command?.update?.[operator]) && Object.keys(command.update[operator]).length === 1 && field in command.update[operator],
  };

  return { prisma, commands, writes, rows, counter: () => counterRow };
};

const run = async (fake: any, over: any = {}) => {
  const said: string[] = [];
  const failed: string[] = [];
  const code = await runBackfill({
    prisma: fake.prisma,
    log: (text: string) => said.push(text),
    logError: (text: string) => failed.push(text),
    ...options(over),
  });
  return { code, said: said.join("\n"), failed: failed.join("\n") };
};

describe("a counter behind the orders", () => {
  const behind = () =>
    fakePrisma({
      orders: [order("o1", "ORD-1042", 1), order("o2", undefined, 2), order("o3", undefined, 3)],
      counter: { _id: ID, seq: 1000 },
    });

  it("refuses, and writes nothing at all", async () => {
    const fake = behind();
    const result = await run(fake, { apply: true });

    expect(result.code).toBe(1);
    // The whole point: not the seed insert, not the reservation, not one row.
    expect(fake.writes()).toEqual([]);
    expect(fake.rows.map((row: any) => row.orderNumber)).toEqual(["ORD-1042", undefined, undefined]);
    expect(fake.counter().seq).toBe(1000);
  });

  it("names the number it found and the script that raises the counter", async () => {
    const result = await run(behind(), { apply: true });

    // A refusal an operator cannot act on is a support ticket. The high-water is the fact they
    // need, and the create script is the repair the service itself performs at boot.
    expect(result.failed).toContain("ORD-1042");
    expect(result.failed).toContain("create-order-number-index.mjs");
    expect(result.failed).toContain("Nothing was written");
  });

  it("refuses on the dry run too, so nobody learns it from --apply", async () => {
    const fake = behind();
    const result = await run(fake);

    expect(result.code).toBe(1);
    expect(fake.writes()).toEqual([]);
    expect(result.said).not.toContain("would assign");
  });

  it("refuses when the counter is missing and the orders already carry numbers", async () => {
    // The same collision by a different route: the seed writes `start - 1`, and the block from
    // 1001 lands on a number that is already on an order.
    const fake = fakePrisma({
      orders: [order("o1", "ORD-1100", 1), order("o2", undefined, 2)],
      counter: null,
    });
    const result = await run(fake, { apply: true });

    expect(result.code).toBe(1);
    expect(fake.writes()).toEqual([]);
    expect(fake.counter()).toBeNull();
    expect(result.failed).toContain(`${COLLECTION}/${ID}`);
    expect(result.failed).toContain("ORD-1100");
  });
});

describe("a counter at or above the high-water", () => {
  const atTheHighWater = () =>
    fakePrisma({
      orders: [order("o1", "ORD-1042", 1), order("o2", undefined, 2), order("o3", undefined, 3)],
      counter: { _id: ID, seq: 1042 },
    });

  it("proceeds on the dry run, and still writes nothing", async () => {
    const fake = atTheHighWater();
    const result = await run(fake);

    expect(result.code).toBe(0);
    expect(fake.writes()).toEqual([]);
    expect(result.said).toContain("would assign ORD-1043 to ORD-1044");
  });

  it("assigns the block from above the high-water when applying", async () => {
    const fake = atTheHighWater();
    const result = await run(fake, { apply: true });

    expect(result.code).toBe(0);
    expect(fake.rows.map((row: any) => row.orderNumber)).toEqual(["ORD-1042", "ORD-1043", "ORD-1044"]);
    // The reservation moved the counter by exactly the block it wrote, and every write carried
    // the guard: one number per row, no overwrite of ORD-1042.
    expect(fake.counter().seq).toBe(1044);
    for (const command of fake.writes().filter((c: any) => Array.isArray(c.updates))) {
      expect(command.updates[0].q.$or).toEqual([{ orderNumber: { $exists: false } }, { orderNumber: null }]);
    }
    expect(result.said).toContain("Every order carries a number and no two share one.");
  });

  it("reads the high-water before it reserves anything", async () => {
    const fake = atTheHighWater();
    await run(fake, { apply: true });

    const highWater = fake.commands.findIndex(
      (c: any) => c.aggregate === "orders" && (c.pipeline ?? []).some((s: any) => s.$group?._id === null),
    );
    const reservation = fake.commands.findIndex((c: any) => c.findAndModify);
    expect(highWater).toBeGreaterThanOrEqual(0);
    expect(reservation).toBeGreaterThan(highWater);
  });

  it("proceeds from a counter that is ahead of the data", async () => {
    // A gap in the sequence is cosmetic. Moving a counter backwards is how numbers get handed
    // out twice, so a counter above the data is never a refusal.
    const fake = fakePrisma({
      orders: [order("o1", "ORD-1042", 1), order("o2", undefined, 2)],
      counter: { _id: ID, seq: 5000 },
    });
    const result = await run(fake, { apply: true });

    expect(result.code).toBe(0);
    expect(fake.rows[1].orderNumber).toBe("ORD-5001");
  });

  it("seeds the counter and numbers from the start when no order carries a number", async () => {
    const fake = fakePrisma({ orders: [order("o1", undefined, 1), order("o2", undefined, 2)], counter: null });
    const result = await run(fake, { apply: true });

    expect(result.code).toBe(0);
    expect(fake.rows.map((row: any) => row.orderNumber)).toEqual(["ORD-1001", "ORD-1002"]);
    expect(fake.counter().seq).toBe(1002);
  });

  it("does not read the counter when every order already has a number", async () => {
    // Running it twice is safe, and stays safe on a database whose counter is behind: there is
    // nothing to write, so there is nothing to collide with.
    const fake = fakePrisma({
      orders: [order("o1", "ORD-1042", 1)],
      counter: { _id: ID, seq: 10 },
    });
    const result = await run(fake, { apply: true });

    expect(result.code).toBe(0);
    expect(fake.commands.some((c: any) => c.find === COLLECTION)).toBe(false);
    expect(fake.writes()).toEqual([]);
  });
});

describe("the dates a raw reply carries", () => {
  // The live positive control died here, on the line below the plan text:
  // `new Date({ $date: "..." }).toISOString()` throws RangeError: Invalid time value, because
  // `$runCommandRaw` returns BSON dates as extended JSON. Only the success path reaches it -
  // every refusal returns above - so a database full of refusals and a green refusal suite said
  // nothing about whether the run that writes could run at all.
  it("reads an extended-JSON date, a Date and an ISO string as the same instant", () => {
    const expected = "2026-12-01T01:00:00.000Z";
    expect(placedAt({ $date: expected })).toBe(expected);
    expect(placedAt(new Date(expected))).toBe(expected);
    expect(placedAt(expected)).toBe(expected);
    expect(placedAt({ $date: { $numberLong: String(Date.parse(expected)) } })).toBe(expected);
  });

  it("says so instead of throwing when the date cannot be read", () => {
    expect(placedAt(undefined)).toBe("at a createdAt this run could not read");
    expect(placedAt({ $date: "not a date" })).toBe("at a createdAt this run could not read");
    expect(instantOf(new Date("nope"))).toBeNull();
  });

  it("prints the plan for rows whose createdAt came back as extended JSON", async () => {
    const fake = fakePrisma({
      orders: [
        { _id: "o1", createdAt: { $date: "2026-12-01T01:00:00Z" }, total: 100, status: "placed" },
        { _id: "o2", createdAt: { $date: "2026-12-02T01:00:00Z" }, total: 100, status: "placed" },
      ],
      counter: { _id: ID, seq: 1042 },
    });
    const result = await run(fake);

    expect(result.code).toBe(0);
    expect(result.said).toContain("would assign ORD-1043 to ORD-1044");
    expect(result.said).toContain("oldest: o1 placed 2026-12-01T01:00:00.000Z");
    expect(result.said).toContain("newest: o2 placed 2026-12-02T01:00:00.000Z");
  });

  it("writes the block for those rows too, rather than dying on the log line", async () => {
    const fake = fakePrisma({
      orders: [
        { _id: "o1", createdAt: { $date: "2026-12-01T01:00:00Z" }, total: 100, status: "placed" },
        { _id: "o2", createdAt: { $date: "2026-12-02T01:00:00Z" }, total: 100, status: "placed" },
      ],
      counter: { _id: ID, seq: 1042 },
    });
    const result = await run(fake, { apply: true });

    expect(result.code).toBe(0);
    expect(fake.rows.map((row: any) => row.orderNumber)).toEqual(["ORD-1043", "ORD-1044"]);
  });
});

describe("the high-water it compares against", () => {
  const group = () => {
    const pipeline = highWaterPipeline({ prefix: PREFIX, start: START });
    return pipeline.find((stage: any) => stage.$group).$group;
  };

  it("takes the maximum NUMERICALLY, not over the label", () => {
    // "ORD-9999" sorts above "ORD-10000" as a string, so a $max over the label answers 9999 on a
    // database that has reached 10000 - and a pre-flight that compared against 9999 would wave
    // through a block that collides.
    const pipeline = highWaterPipeline({ prefix: PREFIX, start: START });
    expect(JSON.stringify(pipeline)).not.toContain('"$max":"$orderNumber"');
    expect(JSON.stringify(pipeline)).toContain("$convert");
    expect(group().highest).toEqual({ $max: { $cond: ["$shaped", "$seq", null] } });
  });

  it("only lets a canonical, in-range label set the maximum", () => {
    // ORD-1001-extra and ORD-0001 are labels this platform never writes. Counting them as the
    // high-water would seed a counter from a hand-written value; ignoring them entirely would
    // hide that somebody has been in the collection.
    const pipeline = highWaterPipeline({ prefix: PREFIX, start: START });
    const shaped = pipeline.flatMap((stage: any) => Object.values(stage.$project ?? {})).find((field: any) => field?.$regexMatch);
    expect(shaped.$regexMatch.regex).toBe("^ORD-[1-9][0-9]*$");
    expect(shaped.$regexMatch.input).toBe("$label");
    expect(group().unreadable).toEqual({ $sum: { $cond: [{ $and: ["$shaped", { $ne: ["$seq", null] }] }, 0, 1] } });
  });

  it("says nothing about a block that is free", () => {
    expect(
      preflight({ counterSeq: 1042, highWater: 1042, prefix: PREFIX, start: START, counterCollection: COLLECTION, counterId: ID })
        .proceed,
    ).toBe(true);
    expect(
      preflight({ counterSeq: 5000, highWater: 1042, prefix: PREFIX, start: START, counterCollection: COLLECTION, counterId: ID })
        .proceed,
    ).toBe(true);
  });
});
