// The guard this helper calls reads the connection string, so the suite names a database whose
// name carries the marker. Nothing connects: the client below is a double.
process.env.MONGO_TEST_URL = "mongodb://127.0.0.1:27017/bingo_test";
// A clear that stops at the first failure leaves every collection after it dirty, and the suite
// then runs its cases against rows from the case before. That is the failure mode the shared clear
// exists to make loud: attempt everything, then say what was not emptied and which model refused.
const { clearCollections } = require("../support/clear-collections");

const clientWith = (failOn: Record<string, unknown>) => {
  const calls: string[] = [];
  const client = new Proxy(
    {},
    {
      get: (_target, model: string) => ({
        deleteMany: async () => {
          calls.push(model);
          if (model in failOn) throw failOn[model];
          return { count: 0 };
        },
      }),
    },
  );
  return { client, calls };
};

describe("the shared collection clear", () => {
  // The suite names a database at the top so the guard has something to check. This case takes it
  // away again and puts it back, so the three below still see one.
  const namedUrl = process.env.MONGO_TEST_URL;
  afterEach(() => {
    process.env.MONGO_TEST_URL = namedUrl;
    delete process.env.DATABASE_URL;
  });

  it("refuses to clear when no database is named, rather than skipping the guard", async () => {
    // The guard is called unconditionally, and this is the case that pins it: with no connection
    // string anywhere the helper throws before it deletes anything, because a guard that is
    // skipped when there is no name to check is a guard that fails open for a caller holding a
    // real client. Restoring an `if (databaseUrl)` around the call makes this case red - nothing
    // throws, and the clear goes ahead over an unnamed database.
    delete process.env.MONGO_TEST_URL;
    delete process.env.DATABASE_URL;
    const { client, calls } = clientWith({});

    await expect(clearCollections(client, ["orders"])).rejects.toThrow(/names no database/);
    expect(calls).toEqual([]);
  });

  it("empties every collection and says nothing when they all answer", async () => {
    const { client, calls } = clientWith({});

    await clearCollections(client, ["orders", "shops", "order_events"]);

    expect(calls).toEqual(["orders", "shops", "order_events"]);
  });

  it("attempts the collections after one that throws, and names it", async () => {
    // The defect this replaces: `for (const model of models) await client[model].deleteMany({})`
    // stops here, so `order_events` is never emptied and the next case measures a database that
    // still holds the previous one's rows.
    const { client, calls } = clientWith({ shops: Object.assign(new Error("write conflict"), { code: "P2034" }) });

    await expect(clearCollections(client, ["orders", "shops", "order_events"])).rejects.toThrow(
      /could not empty 1 of 3 collection\(s\) after \d+ ms: shops \(P2034\)/,
    );
    expect(calls).toEqual(["orders", "shops", "order_events"]);
  });

  it("names every collection it could not empty, not just the first", async () => {
    const { client, calls } = clientWith({
      orders: Object.assign(new Error("timed out fetching a new connection"), { code: "P2024" }),
      wallet_locks: new Error("no such model"),
    });

    await expect(clearCollections(client, ["orders", "shops", "wallet_locks"])).rejects.toThrow(
      /could not empty 2 of 3 collection\(s\) after \d+ ms: orders \(P2024\), wallet_locks \(no such model\)/,
    );
    expect(calls).toEqual(["orders", "shops", "wallet_locks"]);
  });
});
