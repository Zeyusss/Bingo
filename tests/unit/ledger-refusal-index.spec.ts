// The refusal record's uniqueness, checked at boot.
//
// `ledger_refusals` is unique on `(orderId, movementKey, reason)` in the schema, and the
// deploy creates that index with `npx prisma db push` - a step a person performs, not
// something the image does. `recordRefusal` answers the duplicate-key error by carrying on,
// so the key is the only thing that keeps one refused movement recorded once: without it a
// sync that runs every few minutes appends the same refusal on every pass, and the collection
// stops being a list of what is stuck. The other two ledger-side indexes are already asserted
// at boot; this is the third.
import { assertLedgerRefusalIndex } from "../../apps/order-service/src/utils/withdrawal-index";

const TRIPLE = { orderId: 1, movementKey: 1, reason: 1 };
const PUSHED = {
  name: "ledger_refusals_orderId_movementKey_reason_key",
  unique: true,
  key: TRIPLE,
};

const client = (answer: any[] | Error) => ({
  $runCommandRaw: jest.fn(async ({ listIndexes }: any) => {
    if (answer instanceof Error) throw answer;
    return { cursor: { firstBatch: answer } };
  }),
});

describe("assertLedgerRefusalIndex", () => {
  it("passes on the index a push creates, and names it", async () => {
    await expect(
      assertLedgerRefusalIndex(client([{ name: "_id_", key: { _id: 1 } }, PUSHED])),
    ).resolves.toBe("ledger_refusals_orderId_movementKey_reason_key");
  });

  it("matches by key shape, not by the name a hand-written createIndex gives", async () => {
    const handWritten = [
      { name: "_id_", key: { _id: 1 } },
      { name: "orderId_1_movementKey_1_reason_1", unique: true, key: TRIPLE },
    ];
    await expect(assertLedgerRefusalIndex(client(handWritten))).resolves.toBe(
      "orderId_1_movementKey_1_reason_1",
    );
  });

  it("refuses to start when the triple is not unique", async () => {
    const plain = [
      { name: "_id_", key: { _id: 1 } },
      { name: "orderId_1_movementKey_1_reason_1", key: TRIPLE },
    ];
    await expect(assertLedgerRefusalIndex(client(plain))).rejects.toThrow(
      /ledger_refusals has no unique index on \(orderId, movementKey, reason\) - found _id_, orderId_1_movementKey_1_reason_1/,
    );
  });

  it("does not take a unique key that leaves out reason", async () => {
    // Unique on (orderId, movementKey) makes a movement refusable once for the rest of its
    // life: the second reason it is refused for arrives as a duplicate key and is dropped
    // silently, so the row a person works from names the first reason and nothing else.
    const pair = [
      { name: "_id_", key: { _id: 1 } },
      { name: "orderId_1_movementKey_1", unique: true, key: { orderId: 1, movementKey: 1 } },
    ];
    await expect(assertLedgerRefusalIndex(client(pair))).rejects.toThrow(
      /no unique index on \(orderId, movementKey, reason\)/,
    );
  });

  it("refuses a partial unique index on the same three fields", async () => {
    // Only a hand can create this: `db push` cannot. A partial filter skips the documents it
    // excludes, so the triple can be duplicated inside the covered set's complement and the
    // index will not say so - the shape check has to refuse it rather than match its name.
    const partial = [
      { name: "_id_", key: { _id: 1 } },
      {
        name: "ledger_refusals_triple_partial",
        unique: true,
        key: TRIPLE,
        partialFilterExpression: { reason: { $exists: true } },
      },
    ];
    await expect(assertLedgerRefusalIndex(client(partial))).rejects.toThrow(
      /no unique index on \(orderId, movementKey, reason\) - found _id_, ledger_refusals_triple_partial/,
    );
  });

  it("refuses a sparse unique index on the same three fields", async () => {
    const sparse = [
      { name: "_id_", key: { _id: 1 } },
      { name: "ledger_refusals_triple_sparse", unique: true, key: TRIPLE, sparse: true },
    ];
    await expect(assertLedgerRefusalIndex(client(sparse))).rejects.toThrow(
      /no unique index on \(orderId, movementKey, reason\)/,
    );
  });

  it("takes a descending key as the same three columns", async () => {
    // A hand-written index in the other order is a correct database: the key is the fields,
    // and the direction does not change which documents collide. This helper is shared with
    // the withdrawal cap and the ledger key assertions, so refusing it would stop a service
    // on a database that is right.
    const descending = [
      { name: "_id_", key: { _id: 1 } },
      { name: "orderId_-1_movementKey_-1_reason_-1", unique: true, key: { orderId: -1, movementKey: -1, reason: -1 } },
    ];
    await expect(assertLedgerRefusalIndex(client(descending))).resolves.toBe(
      "orderId_-1_movementKey_-1_reason_-1",
    );
  });

  it("refuses to start when the collection cannot be listed at all", async () => {
    await expect(
      assertLedgerRefusalIndex(client(new Error("ns does not exist"))),
    ).rejects.toThrow(/ledger_refusals cannot be listed .*npx prisma db push/);
  });
});
