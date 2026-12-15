// The reader's two arms, and the one that must be taken when the client can serve it.
//
// `readOrderLog` reads through `aggregateRaw` because the match it needs - `$in: [{ $oid },
// string]` - is the only way to ask a `@db.ObjectId` column for both types. It has one other
// arm for a test double that carries `findMany` and no `aggregateRaw`. These cases exist so
// that arm can never quietly become the one production takes: the first case below fails if
// someone deletes the raw path, which is the failure mode a green unit suite would otherwise
// hide, because every double would still answer.
import { readOrderLog } from "../../apps/order-service/src/utils/order-log-rows";

const oid = "65f1a2b3c4d5e6f708192a3b";
const at = new Date("2026-12-01T10:00:00Z");

/** One row as `aggregateRaw` returns it: Extended JSON, the id in the type the column holds. */
const rawRow = (seq: number, key: string, asObjectId: boolean) => ({
  _id: { $oid: `65f1a2b3c4d5e6f708192a${String(seq).padStart(2, "0")}` },
  orderId: asObjectId ? { $oid: oid } : oid,
  seq,
  at: { $date: at.toISOString() },
  kind: "order_placed",
  actorType: "system",
  idempotencyKey: key,
  data: {},
});

describe("readOrderLog", () => {
  it("reads through aggregateRaw whenever the model can serve it, and never through findMany", async () => {
    const aggregateRaw = jest.fn(async () => [rawRow(1, "placed:v0", true)]);
    const findMany = jest.fn(async () => []);
    const rows = await readOrderLog({ order_events: { aggregateRaw, findMany } } as any, oid);

    expect(aggregateRaw).toHaveBeenCalledTimes(1);
    expect(findMany).not.toHaveBeenCalled();
    const pipeline = (aggregateRaw.mock.calls[0] as any[])[0].pipeline;
    // The match is the two-typed one, which is the whole reason for the raw path.
    expect(pipeline[0].$match.orderId).toEqual({ $in: [{ $oid: oid }, oid] });
    expect(rows.map((row) => row.seq)).toEqual([1]);
    expect(rows[0].id).toBe("65f1a2b3c4d5e6f708192a01");
  });

  it("falls back to findMany only for a model that has no aggregateRaw", async () => {
    const findMany = jest.fn(async () => [{ orderId: oid, seq: 1, idempotencyKey: "placed:v0" }]);
    const rows = await readOrderLog({ order_events: { findMany } } as any, oid);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(rows.map((row) => row.seq)).toEqual([1]);
  });

  it("collapses the same fact stored under both id types onto the ObjectId copy", async () => {
    const rows = await readOrderLog(
      {
        order_events: {
          aggregateRaw: async () => [rawRow(1, "placed:v0", false), rawRow(1, "placed:v0", true)],
        },
      } as any,
      oid,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe("65f1a2b3c4d5e6f708192a01");
  });

  it("treats a string row at a seq the ObjectId log also holds as that row's shadow", async () => {
    const rows = await readOrderLog(
      {
        order_events: {
          aggregateRaw: async () => [
            rawRow(1, "placed:v0", false),
            rawRow(1, "placed:v0:o", true),
            rawRow(2, "settled:v1", false),
          ],
        },
      } as any,
      oid,
    );
    // Seq 1 is held by both types, so the ObjectId row stands and the string copy is its shadow.
    // Seq 2 is held only by a string row - the fact the typed read cannot see - so it stands.
    expect(rows.map((row) => [row.seq, row.idempotencyKey])).toEqual([
      [1, "placed:v0:o"],
      [2, "settled:v1"],
    ]);
  });

  it("refuses two different facts at one seq under one id type, naming the seq and both keys", async () => {
    await expect(
      readOrderLog(
        {
          order_events: {
            aggregateRaw: async () => [rawRow(2, "settled:v1", true), rawRow(2, "cancelled:v1", true)],
          },
        } as any,
        oid,
      ),
    ).rejects.toThrow(/two different facts at seq 2 - "cancelled:v1" and "settled:v1"/);
  });
});
