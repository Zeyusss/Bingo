// The ledger's idempotency guard, checked at boot.
//
// `ledger_entries.idempotencyKey` is unique in the schema, and the deploy creates that index
// with `npx prisma db push` - a step a person performs, not something the image does. A
// database never pushed since the line existed boots healthy and serves with the guard
// absent, and what that leaves open is narrow: the crash window between a debit and the
// status update that records it. Paying a withdrawal claims the status first, so an ordinary
// second pay is still stopped; the retry after a lost update inserts a second debit cleanly
// and the shop is paid twice. That is why the check exists and why it is easy to miss.
import { assertLedgerEntryIndex } from "../../apps/order-service/src/utils/withdrawal-index";

const UNIQUE = {
  name: "ledger_entries_idempotencyKey_key",
  unique: true,
  key: { idempotencyKey: 1 },
};

const client = (answer: any[] | Error) => ({
  $runCommandRaw: jest.fn(async ({ listIndexes }: any) => {
    if (answer instanceof Error) throw answer;
    return { cursor: { firstBatch: answer } };
  }),
});

describe("assertLedgerEntryIndex", () => {
  it("passes on the index a push creates, and names it", async () => {
    await expect(
      assertLedgerEntryIndex(client([{ name: "_id_", key: { _id: 1 } }, UNIQUE])),
    ).resolves.toBe("ledger_entries_idempotencyKey_key");
  });

  it("matches by key shape, not by the name a hand-written createIndex gives", async () => {
    const pushed = [
      { name: "_id_", key: { _id: 1 } },
      { name: "idempotencyKey_1", unique: true, key: { idempotencyKey: 1 } },
    ];
    await expect(assertLedgerEntryIndex(client(pushed))).resolves.toBe("idempotencyKey_1");
  });

  it("refuses to start when the key is not unique", async () => {
    const plain = [{ name: "_id_", key: { _id: 1 } }, { name: "idempotencyKey_1", key: { idempotencyKey: 1 } }];
    await expect(assertLedgerEntryIndex(client(plain))).rejects.toThrow(
      /ledger_entries has no unique index on \(idempotencyKey\) - found _id_, idempotencyKey_1/,
    );
  });

  it("does not take a composite key that merely includes it", async () => {
    // Unique on (orderId, idempotencyKey) leaves the same movement insertable once per order,
    // which is not the guard the writers rely on: they key on the movement, not on the order.
    const composite = [
      { name: "_id_", key: { _id: 1 } },
      { name: "orderId_1_idempotencyKey_1", unique: true, key: { orderId: 1, idempotencyKey: 1 } },
    ];
    await expect(assertLedgerEntryIndex(client(composite))).rejects.toThrow(
      /no unique index on \(idempotencyKey\)/,
    );
  });

  it("refuses to start when the collection cannot be listed at all", async () => {
    await expect(
      assertLedgerEntryIndex(client(new Error("ns does not exist"))),
    ).rejects.toThrow(/ledger_entries cannot be listed .*npx prisma db push/);
  });
});
