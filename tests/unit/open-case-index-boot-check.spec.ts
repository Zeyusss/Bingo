// One order holds one open case: the boot check on the index that says so.
//
// The create in cases.ts is a read-then-create, and the partial unique index is the claim the code
// cannot make on its own - its P2002 arm answers the losing request with the case that won. Without
// it, five reads of "this order's open case" (findFirst) can each land on a different case. So the
// service refuses to start without it, and this pins what that refusal accepts and what it does not.
//
// The shape is not spelled here: it comes from scripts/lib/index-definition.js, the same
// declaration create-open-case-index.mjs builds from. A check comparing against its own copy is how
// an index of the right name with the wrong filter passes as the guard - the fault that module
// exists for, and the one these cases are written against.
import { IndexPrerequisiteError } from "../../apps/order-service/src/utils/boot-index-report";
import { assertOpenCaseIndex } from "../../apps/order-service/src/utils/open-case-index";
import { OPEN_CASE_INDEX } from "../../scripts/lib/index-definition.js";

const WANTED = {
  name: OPEN_CASE_INDEX.name,
  key: { orderId: 1 },
  unique: true,
  partialFilterExpression: { status: { $in: ["open", "awaiting_seller"] } },
};

const client = (indexes: any[] | Error) => ({
  $runCommandRaw: jest.fn(async ({ listIndexes }: any) => {
    if (indexes instanceof Error) throw indexes;
    return { cursor: { firstBatch: indexes } };
  }),
});

describe("assertOpenCaseIndex", () => {
  it("passes on the index the script builds, and names it", async () => {
    await expect(
      assertOpenCaseIndex(client([{ name: "_id_", key: { _id: 1 } }, WANTED])),
    ).resolves.toBe(OPEN_CASE_INDEX.name);
  });

  it("matches by shape, not by the name a hand-written createIndex gives", async () => {
    await expect(
      assertOpenCaseIndex(client([{ ...WANTED, name: "orderId_1_open" }])),
    ).resolves.toBe("orderId_1_open");
  });

  it("marks the refusal when the collection carries no such index", async () => {
    // The marker is what makes the gather report this as a missing prerequisite rather than
    // rethrowing it: a database that answered and has no guard is not a database that failed.
    await expect(
      assertOpenCaseIndex(client([{ name: "_id_", key: { _id: 1 } }])),
    ).rejects.toBeInstanceOf(IndexPrerequisiteError);
  });

  it("refuses a unique index on orderId with no filter, which one order could not have two cases under", async () => {
    // The index that looks right and is not: a plain unique index on orderId would allow one case
    // per order EVER, so a legitimate reopen could not be filed. The filter is the guard.
    await expect(
      assertOpenCaseIndex(client([{ name: "order_cases_one_open_per_order", key: { orderId: 1 }, unique: true }])),
    ).rejects.toBeInstanceOf(IndexPrerequisiteError);
  });

  it("refuses a non-unique index of the right name", async () => {
    await expect(
      assertOpenCaseIndex(
        client([{ name: "order_cases_one_open_per_order", key: { orderId: 1 }, partialFilterExpression: WANTED.partialFilterExpression }]),
      ),
    ).rejects.toBeInstanceOf(IndexPrerequisiteError);
  });

  it("names both scripts in the refusal, in the order they have to run", async () => {
    const message = await assertOpenCaseIndex(client([])).catch((error: Error) => error.message);
    const check = message.indexOf("check-open-cases-per-order.mjs");
    const create = message.indexOf("create-open-case-index.mjs");
    expect(check).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(-1);
    // The check first: the index cannot build over an order that already holds two, so a person
    // sent to the create alone meets an E11000 they were not warned about.
    expect(check).toBeLessThan(create);
  });

  it("does not mark a collection it could not list, so an unreachable database reads as one", async () => {
    const failure = await assertOpenCaseIndex(client(new Error("connect ECONNREFUSED 127.0.0.1:27017"))).catch(
      (error: Error) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(IndexPrerequisiteError);
    expect((failure as Error).message).toContain("ECONNREFUSED");
  });
});
