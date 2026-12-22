// "I could not read the reply" and "the reply said nothing" are the same output when a read ends in
// `?? []`. The check that matters: the column count, where an unreadable reply became `total === 0`,
// printed "no rows.", and let the run finish on "every column holds ObjectIds" over a database it
// had not read. The row this pins is that green, not the diagnostic beside it.
//
// The reader is a CommonJS module so a case can call it with real replies and assert the answer; the
// scripts that use it are held to using it, since they need a live MongoDB client to run.
import fs from "fs";
import path from "path";
import { firstBatch, singleCount } from "../../scripts/lib/aggregate-reply";

const read = (name: string) => fs.readFileSync(path.join(__dirname, "../../scripts", name), "utf8");

describe("a reply that cannot be read is not an empty result", () => {
  it("reads an empty batch as the empty list, which is the answer 'nothing here'", () => {
    expect(firstBatch({ ok: 1, cursor: { firstBatch: [] } })).toEqual([]);
  });

  it("reads a real batch as it stands", () => {
    expect(firstBatch({ ok: 1, cursor: { firstBatch: [{ n: 3 }] } })).toEqual([{ n: 3 }]);
  });

  it("refuses a reply that carries no cursor at all", () => {
    expect(() => firstBatch({ ok: 1 })).toThrow("without a batch of rows");
  });

  it("refuses a reply whose ok is not 1, even when a batch is there", () => {
    expect(() => firstBatch({ ok: 0, cursor: { firstBatch: [] } })).toThrow("without a batch of rows");
  });

  it("refuses a batch that is not an array", () => {
    expect(() => firstBatch({ ok: 1, cursor: { firstBatch: null } })).toThrow("without a batch of rows");
  });

  it("refuses a count that was never returned, rather than reading it as zero", () => {
    // The same collapse one level down: `?? 0` says "none of them", which is a measurement.
    expect(singleCount({ ok: 1, cursor: { firstBatch: [] } })).toBe(0);
    expect(singleCount({ ok: 1, cursor: { firstBatch: [{ n: 4 }] } })).toBe(4);
    expect(() => singleCount({ ok: 1, cursor: {} })).toThrow("without a batch of rows");
  });
});

describe("the column check reads its replies through it", () => {
  it("has no reader left that turns an unreadable reply into an empty list", () => {
    const body = read("check-objectid-columns.mjs");
    // Every aggregate read goes through the shared reader: the type count, the row listing, the
    // acceptance rows and the unparsable count.
    expect(body.match(/firstBatch\(answer\)/g)?.length).toBe(3);
    expect(body).toContain("singleCount(answer)");
    expect(body).not.toContain("firstBatch ?? []");
    expect(body).not.toContain("firstBatch?.[0]?.n ?? 0");
  });
});
