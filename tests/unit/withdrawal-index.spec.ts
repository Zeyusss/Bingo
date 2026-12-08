// The withdrawal cap is held by two unique indexes, and the deploy creates them by
// hand (`npx prisma db push`). This is the check that stops a service booting over a
// database that does not have them.
//
// The case that matters is not a missing collection - that is the trivial shape - but
// a collection that EXISTS with the wrong index, because that one serves traffic and
// is unserialized: it looks healthy and pays the wrong seller.
import { assertWithdrawalIndexes } from "../../apps/order-service/src/utils/withdrawal-index";

const HOLD_UNIQUE = {
  name: "withdrawal_holds_shopId_key",
  unique: true,
  key: { shopId: 1 },
};
const REQUEST_COMPOSITE = {
  name: "withdrawal_requests_shopId_idempotencyKey_key",
  unique: true,
  key: { shopId: 1, idempotencyKey: 1 },
};

const client = (collections: Record<string, any[] | Error>) => ({
  $runCommandRaw: jest.fn(async ({ listIndexes }: any) => {
    const answer = collections[listIndexes];
    if (answer instanceof Error) throw answer;
    if (!answer) throw new Error(`ns does not exist: ${listIndexes}`);
    return { cursor: { firstBatch: answer } };
  }),
});

const healthy = {
  withdrawal_holds: [{ name: "_id_", key: { _id: 1 } }, HOLD_UNIQUE],
  withdrawal_requests: [{ name: "_id_", key: { _id: 1 } }, REQUEST_COMPOSITE],
};

describe("assertWithdrawalIndexes", () => {
  it("passes on the shape a push produces, and names both indexes", async () => {
    await expect(assertWithdrawalIndexes(client(healthy))).resolves.toEqual({
      holds: "withdrawal_holds_shopId_key",
      requests: "withdrawal_requests_shopId_idempotencyKey_key",
    });
  });

  it("matches on the key shape, not on the name a hand-written createIndex gives", async () => {
    // The dotted form is what someone typing createIndex produces; a pushed
    // database never carries it. A check on the name would refuse a correct database.
    const pushed = {
      ...healthy,
      withdrawal_requests: [
        {
          name: "shopId_1_idempotencyKey_1",
          unique: true,
          key: { shopId: 1, idempotencyKey: 1 },
        },
      ],
    };
    await expect(assertWithdrawalIndexes(client(pushed))).resolves.toMatchObject({
      requests: "shopId_1_idempotencyKey_1",
    });
  });

  it("refuses to start when the requests carry the old global key instead", async () => {
    // The shape this fix replaced: the key unique on its own, so two shops collide
    // and the row a collision returns belongs to the other shop.
    const wrong = {
      ...healthy,
      withdrawal_requests: [
        { name: "withdrawal_requests_idempotencyKey_key", unique: true, key: { idempotencyKey: 1 } },
      ],
    };
    await expect(assertWithdrawalIndexes(client(wrong))).rejects.toThrow(
      /withdrawal_requests has no unique index on \(shopId, idempotencyKey\) - found withdrawal_requests_idempotencyKey_key/,
    );
  });

  it("refuses to start when the composite is there and the old global key was left behind", async () => {
    // The half state this check exists to catch: the push created the composite but the
    // previous global unique index on `idempotencyKey` is still on the collection. The
    // service boots healthy and shop B's key is refused by the leftover - the very bug the
    // composite fixes, wearing a passing assertion.
    const half = {
      ...healthy,
      withdrawal_requests: [
        { name: "_id_", key: { _id: 1 } },
        REQUEST_COMPOSITE,
        {
          name: "withdrawal_requests_idempotencyKey_key",
          unique: true,
          key: { idempotencyKey: 1 },
        },
      ],
    };
    await expect(assertWithdrawalIndexes(client(half))).rejects.toThrow(
      /still carries a unique index on \(idempotencyKey\) alone \(withdrawal_requests_idempotencyKey_key\)/,
    );
  });

  it("keeps booting over a plain index on the key alone", async () => {
    // Only a unique one is the bug. A non-unique index on `idempotencyKey` costs nothing and
    // refusing it would turn a harmless leftover into a service that will not start.
    const plain = {
      ...healthy,
      withdrawal_requests: [
        { name: "_id_", key: { _id: 1 } },
        REQUEST_COMPOSITE,
        { name: "withdrawal_requests_idempotencyKey", key: { idempotencyKey: 1 } },
      ],
    };
    await expect(assertWithdrawalIndexes(client(plain))).resolves.toMatchObject({
      requests: "withdrawal_requests_shopId_idempotencyKey_key",
    });
  });

  it("refuses to start when the hold rows are not unique on the shop", async () => {
    // A collection that exists with only a plain index: every request writes another
    // hold row, the bump matches more than one document, and the shop is refused busy
    // for good.
    const wrong = {
      ...healthy,
      withdrawal_holds: [{ name: "shopId_1", key: { shopId: 1 } }],
    };
    await expect(assertWithdrawalIndexes(client(wrong))).rejects.toThrow(
      /withdrawal_holds has no unique index on \(shopId\) - found shopId_1/,
    );
  });

  it("does not take a composite hold key for a unique shop", async () => {
    // A unique key on (shopId, idempotencyKey) still allows two hold rows for one shop
    // when their keys differ, which is the failure this check exists to catch.
    const wrong = {
      ...healthy,
      withdrawal_holds: [{ name: "shopId_1_serial_1", unique: true, key: { shopId: 1, serial: 1 } }],
    };
    await expect(assertWithdrawalIndexes(client(wrong))).rejects.toThrow(
      /no unique index on \(shopId\)/,
    );
  });

  it("refuses to start when a collection cannot be listed at all", async () => {
    const missing = {
      withdrawal_holds: new Error("ns does not exist"),
      withdrawal_requests: [],
    };
    await expect(assertWithdrawalIndexes(client(missing))).rejects.toThrow(
      /withdrawal_holds cannot be listed .*npx prisma db push/,
    );
  });
});
