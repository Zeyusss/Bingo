// A PrismaClient that answers the raw commands an index script sends, and nothing else.
//
// The behaviour is chosen by PRISMA_STUB_MODE so one stub serves every arm a case wants:
//   unset / "present"  - the collection already carries the index (listIndexes answers with it)
//   "create"           - nothing is there; createIndexes succeeds
//   "duplicate"        - nothing is there; createIndexes is refused the way MongoDB refuses it
//                        (E11000), and the aggregate reports the colliding rows
//
// The duplicate arm is the one no case could reach before: with a real client and a refused
// DATABASE_URL the script dies on its read, so its refusal branch - the branch that names the rows a
// person has to decide between - was never executed by any test.
const MODE = process.env.PRISMA_STUB_MODE ?? "present";

const EMPTY = { ok: 1, cursor: { firstBatch: [] } };

const duplicateError = () =>
  new Error(
    "E11000 duplicate key error collection: bingo.users index: emailNormalised_one_account_per_address",
  );

const answer = (command) => {
  if (command.listIndexes) {
    if (MODE === "present") {
      return {
        ok: 1,
        cursor: {
          firstBatch: [
            { name: "emailNormalised_one_account_per_address", key: { emailNormalised: 1 }, unique: true, sparse: true },
          ],
        },
      };
    }
    return EMPTY;
  }
  if (command.createIndexes) {
    if (MODE === "duplicate") throw duplicateError();
    return { ok: 1 };
  }
  if (command.aggregate) {
    if (MODE === "duplicate") {
      return {
        ok: 1,
        cursor: {
          firstBatch: [
            { _id: "zeyad@example.com", n: 2, ids: ["6612aa000000000000000001", "6612aa000000000000000002"] },
          ],
        },
      };
    }
    return EMPTY;
  }
  throw new Error(`prisma stub: no answer for ${Object.keys(command).join(", ")}`);
};

export class PrismaClient {
  constructor() {
    this.calls = [];
  }
  async $runCommandRaw(command) {
    this.calls.push(command);
    return answer(command);
  }
  async $connect() {}
  async $disconnect() {}
  async $queryRaw() {
    throw new Error("prisma stub: $queryRaw is not answered - a script under this harness must use $runCommandRaw");
  }
}

export default { PrismaClient };
