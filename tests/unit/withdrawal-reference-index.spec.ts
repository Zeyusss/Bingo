// The rail's reference is a key, and the index that makes it one is created by a script
// rather than by the push. This is the check that stops the service booting over a database
// where that script never ran.
//
// The case that matters is the shape that looks like the guard and is not: a plain unique
// index on the same two fields. MongoDB indexes a missing field as null, so that index would
// let a shop hold one unpaid request and refuse the second (measured on a real server:
// E11000 on the second pending row), and the boot check has to refuse it rather than name it.
import { readFileSync } from "fs";
import { join } from "path";
import {
  assertWithdrawalReferenceIndex,
  WITHDRAWAL_REFERENCE_INDEX,
} from "../../apps/order-service/src/utils/withdrawal-reference-index";
import { WITHDRAWAL_REFERENCE_INDEX_NAME } from "../../scripts/lib/index-definition.js";

const SCRIPTED = {
  name: "withdrawal_requests_one_reference_per_shop",
  unique: true,
  key: { shopId: 1, payoutReference: 1 },
  partialFilterExpression: { payoutReference: { $gt: "" } },
};

const client = (indexes: any[] | Error) => ({
  $runCommandRaw: jest.fn(async () => {
    if (indexes instanceof Error) throw indexes;
    return { cursor: { firstBatch: indexes } };
  }),
});

describe("assertWithdrawalReferenceIndex", () => {
  it("passes on the shape the deploy script creates, and names it", async () => {
    await expect(
      assertWithdrawalReferenceIndex(client([{ name: "_id_", key: { _id: 1 } }, SCRIPTED])),
    ).resolves.toBe("withdrawal_requests_one_reference_per_shop");
  });

  it("matches on the shape, not on the name a hand-written createIndex gives", async () => {
    // The dotted form is what someone typing createIndex produces. A check on the name would
    // refuse a correct database, which is the worse direction to be wrong in.
    await expect(
      assertWithdrawalReferenceIndex(
        client([{ ...SCRIPTED, name: "shopId_1_payoutReference_1" }]),
      ),
    ).resolves.toBe("shopId_1_payoutReference_1");
  });

  it("refuses the plain unique index a @@unique on the pair would produce", async () => {
    // The shape a push creates for `@@unique([shopId, payoutReference])`: unique, no filter.
    // Every unpaid request of a shop carries null, so this index is the bug with a guard's
    // name, and the message has to say what is missing rather than that nothing is there.
    const plain = {
      name: "withdrawal_requests_shopId_payoutReference_key",
      unique: true,
      key: { shopId: 1, payoutReference: 1 },
    };
    await expect(assertWithdrawalReferenceIndex(client([plain]))).rejects.toThrow(
      /no partial unique index on \(shopId, payoutReference\) over the rows that carry a reference - found withdrawal_requests_shopId_payoutReference_key/,
    );
  });

  it("refuses a filter that lets the unpaid rows in", async () => {
    // `$exists: true` reads like the same guard and is not: null exists, so two unpaid
    // requests of one shop collide on one key and the shop can hold a single open request.
    const existsOnly = {
      ...SCRIPTED,
      partialFilterExpression: { payoutReference: { $exists: true } },
    };
    await expect(assertWithdrawalReferenceIndex(client([existsOnly]))).rejects.toThrow(
      /no partial unique index/,
    );
  });

  it("refuses the $type filter that would make the collection unreadable", async () => {
    // The plainer spelling of the same set of rows. It is not the shape the script builds,
    // and it cannot be: Prisma reads a `$`-prefixed key in a raw reply as a tagged value, so
    // `listIndexes` throws on this index before any matcher sees it (the live spec proves
    // that against a real server). Refused here for the same reason it is not created.
    const typed = {
      ...SCRIPTED,
      partialFilterExpression: { payoutReference: { $type: "string" } },
    };
    await expect(assertWithdrawalReferenceIndex(client([typed]))).rejects.toThrow(
      /no partial unique index/,
    );
  });

  it("refuses a sparse unique index on the pair", async () => {
    // Sparse skips the documents that are missing the field, so it would happen to work here
    // and would still be the wrong shape to call a guard: it is not what the script builds,
    // and a database carrying it was not built by anything this repo ships.
    const sparse = { ...SCRIPTED, sparse: true };
    delete (sparse as any).partialFilterExpression;
    await expect(assertWithdrawalReferenceIndex(client([sparse]))).rejects.toThrow(
      /no partial unique index/,
    );
  });

  it("refuses a unique index on one of the two fields", async () => {
    const single = { ...SCRIPTED, key: { payoutReference: 1 } };
    await expect(assertWithdrawalReferenceIndex(client([single]))).rejects.toThrow(
      /no partial unique index/,
    );
  });

  it("names the script to run when the collection cannot be listed", async () => {
    await expect(
      assertWithdrawalReferenceIndex(client(new Error("ns does not exist: withdrawal_requests"))),
    ).rejects.toThrow(/run `node scripts\/create-withdrawal-reference-index.mjs`/);
  });
});

describe("the index name has one home", () => {
  // The name lived in two files: the script that creates the index and the boot check that refuses
  // to serve without it. A copy of a name is a copy that can be edited on one side, and the failure
  // that buys is the one this whole row is about - a service that boots over a database the script
  // never touched, with both files reading correct on their own.
  it("is the same string in the service and in the module the script reads", () => {
    expect(WITHDRAWAL_REFERENCE_INDEX).toBe(WITHDRAWAL_REFERENCE_INDEX_NAME);
    expect(WITHDRAWAL_REFERENCE_INDEX).toBe("withdrawal_requests_one_reference_per_shop");
  });

  it("is not retyped in the create script", () => {
    // A source pin rather than a behaviour: the script runs against a server and cannot be called
    // from here, so what can be checked is that it carries no copy of the name and takes it from
    // the shared module. Re-inlining the literal is the edit this case exists to refuse.
    const source = readFileSync(
      join(__dirname, "../..", "scripts/create-withdrawal-reference-index.mjs"),
      "utf8",
    );
    expect(source).not.toContain('"withdrawal_requests_one_reference_per_shop"');
    expect(source).toContain("WITHDRAWAL_REFERENCE_INDEX_NAME");
  });
});
