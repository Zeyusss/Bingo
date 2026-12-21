// The double's field list comes from the schema, and this is what says the derivation cannot go quiet.
//
// `prismaDouble(schema, …)` used to accept exactly the fields a spec listed, so a field the schema
// gained threw `Unknown field` in a suite that had done nothing wrong. Two reds in one night were
// that shape: a hand-built client with no `ledger_entries`, and another with `order_cases.findMany`
// and no `aggregateRaw`.
//
// The hazard a derived list introduces is the opposite of the one it fixes: a parse that misses a
// model or a field makes the double answer LESS than the client does, and a case then goes green
// over a real gap. A hand-written list fails loudly on a field it lacks; a derived one can fail
// quietly on a field it never saw. So the cases below pin both directions, and the last one pins the
// property that matters: a schema that grows a field needs no edit here for the double to accept it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { prismaDouble, schemaFields } from "../helpers/prisma-double";

/** A model block as the parser sees it, for a schema written in the test rather than the real file. */
const model = (name: string, fields: string[]) =>
  `model ${name} {\n${fields.map((field) => `  ${field}   String\n`).join("")}}\n`;

describe("the field list the double accepts", () => {
  it("accepts a field the schema declares, whatever the spec's own list said", async () => {
    // The spec names one field and the schema has more: before the derivation, the where below
    // threw `Unknown field` in a suite that had done nothing wrong.
    const db = prismaDouble({ orders: ["id"] }, { orders: [{ id: "o1", fundsFrozenAt: null }] });
    expect(schemaFields().orders).toContain("fundsFrozenAt");
    await expect(db.client.orders.findMany({ where: { fundsFrozenAt: { not: null } } })).resolves.toBeDefined();
  });

  it("still refuses a field that exists nowhere, which is the check it was built for", async () => {
    const db = prismaDouble({ orders: ["id"] }, { orders: [{ id: "o1" }] });
    await expect(db.client.orders.findMany({ where: { notAColumn: 1 } as any })).rejects.toThrow(
      /Unknown field `notAColumn`/,
    );
  });

  it("keeps a spec's own fields when the schema does not declare that model", async () => {
    // A model the schema has never heard of is the spec's business. The union leaves it alone rather
    // than emptying the list and reding every call in that suite.
    const db = prismaDouble({ somethingElse: ["id", "note"] }, { somethingElse: [{ id: "x", note: "n" }] });
    await expect(db.client.somethingElse.findMany({ where: { note: "n" } })).resolves.toBeDefined();
  });

  it("parses every model the schema declares, counted against the file rather than sampled", () => {
    // Counting `^model` lines is the source of truth outside the parser: a case that names four
    // models and calls itself complete is how `chat_dead_letter` went missing from this map, since
    // `model participant` closes with a single-space ` }` and a brace rule expecting the model's
    // own indent ran that block past the next one.
    const schema = readFileSync(join(__dirname, "../../prisma/schema.prisma"), "utf8");
    const declared = [...schema.matchAll(/^model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/gm)].map((m) => m[1]);
    const parsed = schemaFields();
    expect(declared.length).toBeGreaterThan(0);
    expect(Object.keys(parsed).sort()).toEqual([...declared].sort());
    expect(parsed.chat_dead_letter?.length ?? 0).toBeGreaterThan(0);
    // Every model has at least one field, so a block that runs past its own closing brace shows up
    // here rather than as an empty list nobody looks at.
    for (const name of declared) expect(parsed[name]?.length ?? 0).toBeGreaterThan(0);
    // The two fields an indent-sensitive rule dropped, named because they are the difference.
    expect(parsed.users).toContain("blogComments");
    expect(parsed.sellers).toContain("blogs");
    // A parse that answered nothing would make every field unknown and red the whole tree at once,
    // which is a worse failure than saying so here.
    expect(() => schemaFields("// nothing here\n")).toThrow(/declared no models/);
  });

  it("accepts a field the schema gains, with no edit to the double or to the spec", () => {
    // The property the row is about, read through the parser rather than the real file so the case
    // pins the derivation itself: a field added to a model is accepted the day it lands.
    const grown = model("orders", ["id", "total", "aFieldAddedNextWeek"]);
    expect(schemaFields(grown).orders).toContain("aFieldAddedNextWeek");
    expect(schemaFields().orders).toContain("fundsFrozenAt");
  });
});
