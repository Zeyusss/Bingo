// The raw half of a message read, for the specs that fake the message
// collection.
//
// apps/chatting-service/src/message-read.ts reads message rows in two steps: the
// typed read without `content`, then one aggregate that matches the page's ids
// and projects `_id` and `content`. A fake that answers the second step with
// anything but that pipeline is not covering the query, so this one runs the
// pipeline the module actually sends, over the same rows the spec's findMany fake
// answers from - and refuses a pipeline it does not implement rather than
// answering something plausible.
//
// It cannot prove the pipeline is right (a fake agrees with whatever it is
// handed); tests/integration/message-content-read.spec.ts does that against a
// real mongod.
export type FakeMessageRow = { id: string; content?: unknown };

export const storedContentAnswer =
  (rows: FakeMessageRow[]) =>
  async (args: { pipeline?: any[] }): Promise<unknown[]> => {
    const match = args?.pipeline?.[0]?.$match?._id?.$in;
    if (!Array.isArray(match)) {
      throw new Error("message-read sent a pipeline this fake does not implement");
    }
    const ids = new Set(match.map((entry: any) => entry?.$oid));
    return rows
      .filter((row) => ids.has(row.id))
      .map((row) => ({ _id: { $oid: row.id }, content: row.content }));
  };
