// The duplicate-seq scan, driven without a database.
//
// The scan itself is read-only and runs against the real collection from an operator's shell. What
// can be pinned here is the half that decides what its answer means: the aggregation it sends, the
// difference between "no duplicates" and "could not read" - which a caller checking `.length === 0`
// reports as the first - and the exit code each of those three answers must produce. That last one is
// the gate's whole contract: 0 builds the index, 1 refuses it, 2 means the gate could not tell. A
// case that asserted only the status strings would stay green with the two failure codes swapped.
const {
  seqDuplicatePipeline,
  classifySeqScan,
  run,
  main,
  CAP,
} = require("../../scripts/order-event-seq-duplicates");

const quiet = () => {
  const log = jest.spyOn(console, "log").mockImplementation(() => {});
  const error = jest.spyOn(console, "error").mockImplementation(() => {});
  return { log, error, restore: () => { log.mockRestore(); error.mockRestore(); } };
};

afterEach(() => jest.restoreAllMocks());

it("groups the log by the pair the index would cover, and keeps only the pairs above one row", () => {
  // The script is plain JS, so its array literal types as an empty tuple here; the cast is to the
  // shape the pipeline actually is, not to a looser one the assertions could not read.
  const pipeline = seqDuplicatePipeline() as unknown as Array<Record<string, any>>;
  const group = pipeline[0].$group;
  expect(group._id).toEqual({ orderId: "$orderId", seq: "$seq" });
  expect(group.count).toEqual({ $sum: 1 });
  // The ids travel with the group: a count without them sends the operator back to the collection.
  expect(group.ids).toEqual({ $push: "$_id" });
  const match = pipeline.find((stage: Record<string, any>) => stage.$match);
  expect(match).toEqual({ $match: { count: { $gt: 1 } } });
  // A bounded answer, so one very broken log cannot flood an operator's terminal - and the bound is
  // the same number the classifier reports as a cap.
  expect(pipeline.find((stage: Record<string, any>) => stage.$limit)).toEqual({ $limit: CAP });
});

it("answers clean only when the aggregate answered and found nothing", () => {
  expect(classifySeqScan({ cursor: { firstBatch: [] }, ok: 1 })).toEqual({
    status: "clean",
    duplicates: [],
    capped: false,
  });
});

it("names the pairs it found, with the ids and kinds, so an operator can go and look", () => {
  const result = classifySeqScan({
    ok: 1,
    cursor: {
      firstBatch: [
        { _id: { orderId: "order-1", seq: 1 }, count: 2, ids: ["a", "b"], kinds: ["order_placed", "payment_settled"] },
      ],
    },
  });
  expect(result.status).toBe("duplicates");
  expect(result.duplicates).toEqual([
    { orderId: "order-1", seq: 1, count: 2, ids: ["a", "b"], kinds: ["order_placed", "payment_settled"] },
  ]);
});

it("says when the answer was capped, so a hundred pairs do not read as the whole list", () => {
  const firstBatch = Array.from({ length: CAP }, (_, index) => ({
    _id: { orderId: `order-${index}`, seq: 1 },
    count: 2,
    ids: [`a${index}`, `b${index}`],
    kinds: ["order_placed", "payment_settled"],
  }));
  const result = classifySeqScan({ ok: 1, cursor: { firstBatch } });
  expect(result.status).toBe("duplicates");
  expect(result.capped).toBe(true);
});

it("refuses to call an unreadable answer clean", () => {
  // Each of these is a scan that measured nothing. A caller checking `duplicates.length === 0` would
  // pass all four as "no duplicates found".
  for (const reply of [undefined, {}, { ok: 0 }, { ok: 1, cursor: {} }, { ok: 1, cursor: { firstBatch: "nope" } }]) {
    expect(classifySeqScan(reply).status).toBe("unreadable");
  }
});

it("drops a group it cannot name rather than counting it as a duplicate", () => {
  // A row with no orderId or a non-numeric seq is not a duplicate pair - it is a row this scan
  // cannot describe. Counting it would send someone to repair a log over a malformed answer.
  const result = classifySeqScan({
    ok: 1,
    cursor: { firstBatch: [{ _id: { seq: 2 }, count: 3 }, { _id: { orderId: "order-2", seq: "x" }, count: 2 }] },
  });
  expect(result).toEqual({ status: "clean", duplicates: [], capped: false });
});

it("sends the aggregation to the order_events collection and reads the answer through the classifier", async () => {
  // The parameter is declared so `mock.calls` is a list of argument lists rather than the empty
  // tuple a zero-argument mock infers - indexing that tuple is a compile error, not a runtime one.
  const $runCommandRaw = jest.fn(async (_command: any) => ({ ok: 1, cursor: { firstBatch: [] } }));
  const result = await run({ $runCommandRaw });
  expect($runCommandRaw).toHaveBeenCalledTimes(1);
  expect($runCommandRaw.mock.calls[0][0]).toEqual({
    aggregate: "order_events",
    pipeline: seqDuplicatePipeline(),
    cursor: {},
  });
  expect(result).toEqual({ status: "clean", duplicates: [], capped: false });
});

// The exit codes, driven through the real main() rather than asserted about the strings. This is the
// property the gate exists for: 0 builds the index, 1 refuses it, 2 says the gate could not tell.
describe("the exit code main() answers", () => {
  const clientAnswering = (reply: any) => ({ $runCommandRaw: jest.fn(async () => reply) });

  it("is 0 for a clean scan", async () => {
    const { restore } = quiet();
    await expect(main(clientAnswering({ ok: 1, cursor: { firstBatch: [] } }), [])).resolves.toBe(0);
    restore();
  });

  it("is 1 when it found pairs, and the cap is said out loud", async () => {
    const { log, restore } = quiet();
    const reply = {
      ok: 1,
      cursor: { firstBatch: [{ _id: { orderId: "order-1", seq: 1 }, count: 2, ids: ["a", "b"], kinds: ["x", "y"] }] },
    };
    await expect(main(clientAnswering(reply), [])).resolves.toBe(1);
    const printed = log.mock.calls.map((call: any[]) => String(call[0])).join("\n");
    expect(printed).toContain("Do not build the unique index over this");
    restore();
  });

  it("is 2 for every unreadable answer, and 2 is not 0", async () => {
    for (const reply of [{}, { ok: 0 }, { ok: 1, cursor: {} }]) {
      const { restore } = quiet();
      await expect(main(clientAnswering(reply), [])).resolves.toBe(2);
      restore();
    }
  });

  it("is 2 when the scan could not run at all, which is the no-DATABASE_URL case", async () => {
    const { restore } = quiet();
    const client = { $runCommandRaw: jest.fn(async () => { throw new Error("no connection"); }) };
    await expect(main(client, [])).resolves.toBe(2);
    restore();
  });

  it("says the cap in the machine-readable answer too", async () => {
    const { log, restore } = quiet();
    const firstBatch = Array.from({ length: CAP }, (_, index) => ({
      _id: { orderId: `order-${index}`, seq: 1 },
      count: 2,
      ids: [`a${index}`, `b${index}`],
      kinds: ["order_placed", "payment_settled"],
    }));
    await main(clientAnswering({ ok: 1, cursor: { firstBatch } }), ["--json"]);
    const printed = String(log.mock.calls[0][0]);
    const parsed = JSON.parse(printed);
    expect(parsed.capped).toBe(true);
    expect(parsed.duplicates).toHaveLength(CAP);
    restore();
  });
});
