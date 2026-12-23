// One account per address: the auth-service boot check on the index that says so.
//
// Registration is a read-then-create in both halves and neither create has a P2002 arm, so the
// sparse unique index on emailNormalised is the only thing that refuses a second account for one
// address. A database holding two answers "many" to every lookup and `findByAddress` refuses to
// pick, so the person cannot sign in on either account. That is why this refuses the boot rather
// than warning - and why it lives in the service that writes those rows, since `prisma db push`
// removes the index and a deploy that restarts only this service would otherwise say nothing.
//
// The shape comes from scripts/lib/index-definition.js, the same declaration
// create-email-normalised-index.mjs builds from - so what this accepts and what that script creates
// cannot drift apart. Sparse is part of it: a unique index that is not sparse permits exactly one
// document without the field, which is the shape that cannot be built over the rows written before
// the column existed.
import { readFileSync } from "fs";
import { join } from "path";
import { assertEmailNormalisedIndex } from "../../apps/auth-service/src/utils/email-normalised-index";
import { EMAIL_NORMALISED_INDEX } from "../../scripts/lib/index-definition.js";

const WANTED = { name: EMAIL_NORMALISED_INDEX.name, key: { emailNormalised: 1 }, unique: true, sparse: true };

const client = (byCollection: Record<string, any[] | Error>) => ({
  $runCommandRaw: jest.fn(async ({ listIndexes }: any) => {
    const answer = byCollection[listIndexes];
    if (answer instanceof Error) throw answer;
    return { cursor: { firstBatch: answer ?? [] } };
  }),
});

const both = (index: any) => ({ users: [{ name: "_id_", key: { _id: 1 } }, index], sellers: [{ name: "_id_", key: { _id: 1 } }, index] });

describe("assertEmailNormalisedIndex", () => {
  it("passes when both collections carry the sparse unique index, and names them", async () => {
    await expect(assertEmailNormalisedIndex(client(both(WANTED)))).resolves.toEqual([
      `users: ${EMAIL_NORMALISED_INDEX.name}`,
      `sellers: ${EMAIL_NORMALISED_INDEX.name}`,
    ]);
  });

  it("matches by shape, not by the name a hand-written createIndex gives", async () => {
    await expect(
      assertEmailNormalisedIndex(client(both({ ...WANTED, name: "emailNormalised_1" }))),
    ).resolves.toEqual(["users: emailNormalised_1", "sellers: emailNormalised_1"]);
  });

  it("refuses when only one collection carries it, and names the one that does not", async () => {
    const message = await assertEmailNormalisedIndex(
      client({ users: [{ name: "_id_", key: { _id: 1 } }, WANTED], sellers: [{ name: "_id_", key: { _id: 1 } }] }),
    ).catch((error: Error) => error.message);

    expect(message).toContain("auth-service refuses to start");
    expect(message).toContain("sellers");
    // The half-applied state is the one a deploy meets when a create refused on a collision in one
    // collection and succeeded in the other, so the message has to say which.
    expect(message).not.toContain("in users (found");
  });

  it("refuses a unique index that is not sparse, which cannot be built over the rows that predate the column", async () => {
    const notSparse = { name: EMAIL_NORMALISED_INDEX.name, key: { emailNormalised: 1 }, unique: true };
    await expect(assertEmailNormalisedIndex(client(both(notSparse)))).rejects.toThrow(
      /auth-service refuses to start/,
    );
  });

  it("refuses a sparse index that is not unique, which refuses no second account at all", async () => {
    const notUnique = { name: EMAIL_NORMALISED_INDEX.name, key: { emailNormalised: 1 }, sparse: true };
    await expect(assertEmailNormalisedIndex(client(both(notUnique)))).rejects.toThrow(
      /auth-service refuses to start/,
    );
  });

  it("names the script, the verify, and the reason the index can go missing", async () => {
    const message = await assertEmailNormalisedIndex(client({ users: [], sellers: [] })).catch(
      (error: Error) => error.message,
    );
    expect(message).toContain("node scripts/create-email-normalised-index.mjs");
    expect(message).toContain("--verify");
    // The fact a person at 2am needs: this is not a one-off step, the push removes it.
    expect(message).toContain("after EVERY `prisma db push`");
    expect(message).toContain("cannot sign in on either account");
  });

  it("does not turn an unreachable database into a missing index", async () => {
    const failure = await assertEmailNormalisedIndex(
      client({ users: new Error("connect ECONNREFUSED 127.0.0.1:27017"), sellers: [] }),
    ).catch((error: Error) => error);

    expect((failure as Error).message).toContain("ECONNREFUSED");
    expect((failure as Error).message).not.toContain("refuses to start");
  });
});

describe("the boot wiring", () => {
  // The function is covered above; nothing covered that the service calls it, which is the shape
  // this repo pins everywhere an entrypoint line is the only thing that makes a guard exist.
  const main = readFileSync(join(__dirname, "../../apps/auth-service/src/main.ts"), "utf8");

  it("refuses before the port opens, not after it", () => {
    const call = main.indexOf("await assertEmailNormalisedIndex(prisma)");
    const listen = main.indexOf("app.listen(port");
    expect(call).toBeGreaterThan(-1);
    expect(listen).toBeGreaterThan(-1);
    expect(call).toBeLessThan(listen);
  });

  it("prints the refusal as its own message and exits, rather than starting and logging", () => {
    expect(main).toContain("start().catch((error) => {");
    expect(main).toContain("process.exit(1)");
  });
});
