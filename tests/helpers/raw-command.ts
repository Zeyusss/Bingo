// One double for the raw command, so fifty specs do not each model it.
//
// The writer moves an order's version with one raw command, `findAndModify` on `orders` whose
// `$set` is `$add: [{ $ifNull: ["$stateVersion", 0] }, 1]`. That is the only way to give a row
// with no version a number: Prisma's own `{ increment: 1 }` compiles to `$add` alone, and `$add`
// on a missing or null field yields null, so the row would come out of the write still empty.
//
// Every suite that drives an append therefore needs a client that answers that command, and
// before this file each of them carried its own copy of the answer - the same three-arm object,
// spelled out inline, in fifty-odd spec files. A copy of it that drifts is a suite that answers
// something the server never sends, and the failure reads as a bug in the writer.
//
// So the shape lives here once. A suite that needs the command to do something specific (count
// its calls, answer a different version, fail the write) still overrides it with its own
// `mockImplementation`; this is the default answer for the suites that only need it not to throw.
//
// Two doubles, and the difference is the point:
//
//   `rawCommandDouble` DERIVES the version from a store of its own. The first write on an order
//   answers seed + 1, remembers it, and the next answers the next number, which is what the server
//   does. A suite that asks whether the version moved uses this one, and it can express a row that
//   is already ahead of the caller by seeding it.
//
//   `versionlessRawCommandDouble` answers 1 on every write, on purpose, for a suite whose row read
//   models no version at all - see its own comment for why a store would be wrong there.
//
// Neither is the versionless-row shape the writer exists to remove: that is about the row the write
// lands on, and `prisma-double` is what shows it, by answering the command against its own store.
//
// A `jest.mock(...)` factory CANNOT reference this import: the factory is hoisted above it and the
// suite dies with "Cannot access 'raw_command_1' before initialization". Inside a factory use
// `require("../helpers/raw-command").rawCommandDouble()`. Each file uses one form or the other,
// never both - the unused import is a TS6133 and the mixed form reads as two different doubles.
//
// Three answers, because the raw mock is shared with other commands in these suites: the version
// move, the stock release's pipeline update, and the reads that answer a cursor.
const updated = { n: 1, nModified: 1, ok: 1 };
const readAnswer = { cursor: { firstBatch: [] }, ok: 1 };

/**
 * A client's `$runCommandRaw` that answers the version move, an update, and a read.
 *
 * The version answer is derived from a store of its own rather than canned. The writer reads the
 * number out of the reply and treats it as the version the row holds afterwards, so a flat 1 told
 * every suite the row was holding a number it never reached, and kept saying 1 after the second
 * write had moved it again. Here the first write on an order answers `seed + 1` and remembers it,
 * and the next write answers the next number, which is what the server does.
 *
 * An order with no seed starts at 0, so a suite that does not care about the number still sees 1 on
 * its first write - the same answer it got before - and only a suite that writes twice sees a 2.
 * Seed an order to start it further along: `rawCommandDouble({ [orderId]: 7 })` makes its next
 * write land on 8, which is the only way a double can say "this row is ahead of the caller".
 *
 * `store` is the map the double answers from, exposed so a suite can assert what it was asked to do
 * without re-deriving it from the writer's return value.
 */
const stores: Array<{ versions: Map<string, number>; seed: Record<string, number>; ledgerKeys: Set<string> }> = [];

/**
 * Put every store this helper has handed out back where its suite said the row is.
 *
 * The store is a number per order, and it lives as long as the double does - which, in a suite
 * that builds its client once in a `jest.mock` factory, is the whole file. The writer now refuses a
 * reply that is not the number its own read computed, so a store that keeps climbing across tests
 * while each test's row double starts again at the row it models answers a version that row never
 * reached. One call in the suite's own `beforeEach` puts the double back where the row is.
 *
 * Back where the row is, not back to empty: a suite that seeds `{ [orderId]: 3 }` is saying the row
 * it models holds 3, and its own `findUnique` answers 3, so the caller computes 4 and the write has
 * to answer 4. Clearing the map instead made the first write of every case answer 1 against a row
 * the suite had just said was at 3, which the writer refuses as a reply below the number it
 * computed - the reset then cost each of those suites its first case rather than protecting it. The
 * seed is the row, so the seed is what a reset restores.
 */
export const resetRawCommandDoubles = () => {
  for (const store of stores) {
    store.versions.clear();
    store.ledgerKeys.clear();
    for (const [orderId, version] of Object.entries(store.seed)) store.versions.set(orderId, version);
  }
};

/**
 * A double for a suite whose row read answers no version at all.
 *
 * Some suites model the order with a fixture that carries no `stateVersion`, and their
 * `findUnique` answers that fixture or `null`. The writer reads such a row as one with no version,
 * computes 1, and the pipeline's own answer for a row with no version is 1 - so the reply that
 * agrees with the read is 1 on every write, not a number that climbs. A store here would climb past
 * a read that never moves, and the guard would refuse the second write of any case that appends
 * twice in one transaction.
 *
 * This is not the versionless-row shape the writer exists to remove: that one is about the row the
 * write lands on, and it is covered by `rawCommandDouble`'s own store and by prisma-double. This is
 * only a read that does not model a version, answered by a write that agrees with it.
 */
export const versionlessRawCommandDouble = () => {
  const double: any = jest.fn(async (command: any) => {
    if (command?.findAndModify) return { value: { stateVersion: 1 }, ok: 1 };
    if (command?.updates) return updated;
    return readAnswer;
  });
  return double;
};

export const rawCommandDouble = (seed: Record<string, number> = {}) => {
  const versions = new Map<string, number>(Object.entries(seed));
  // The seller ledger writer inserts with `findAndModify` on `ledger_entries`, upserting on the
  // idempotency key, and reads `lastErrorObject.updatedExisting` to tell "I wrote it" from "it was
  // already there". A suite whose subject is not the ledger still has to be answered honestly on
  // both arms, or every duplicate in it reads as a fresh write.
  const ledgerKeys = new Set<string>();
  stores.push({ versions, seed: { ...seed }, ledgerKeys });
  const orderIdOf = (command: any): string | null => {
    const id = command?.query?._id;
    if (typeof id === "string") return id;
    if (id && typeof id.$oid === "string") return id.$oid;
    return null;
  };
  const double: any = jest.fn(async (command: any) => {
    if (command?.findAndModify === "ledger_entries") {
      const key = command?.query?.idempotencyKey;
      if (typeof key !== "string" || !key) {
        throw new Error("ledger_entries.findAndModify was called without a query on idempotencyKey");
      }
      const seen = ledgerKeys.has(key);
      if (!seen) ledgerKeys.add(key);
      const set = command?.update?.$setOnInsert ?? {};
      // Fail closed on the document: a bare Date where the writer sends `{ $date }` reaches the
      // server as a string, and every later read of that column fails on it. Accepting both shapes
      // would let that regression back in with every unit case green.
      if (set?.availableAt !== null && set?.availableAt !== undefined && typeof set.availableAt?.$date !== "string") {
        throw new Error(
          `ledger_entries.findAndModify sent availableAt as ${JSON.stringify(set.availableAt)}; a real write sends { $date: <iso> }`,
        );
      }
            if (typeof set?.createdAt?.$date !== "string") {
        throw new Error(`ledger_entries.findAndModify sent createdAt as ${JSON.stringify(set?.createdAt)}; the model defaults it, so a raw insert has to write { $date: <iso> }`);
      }
      if (typeof set?.currency !== "string") {
        throw new Error(`ledger_entries.findAndModify sent currency as ${JSON.stringify(set?.currency)}; the model defaults it to "EGP" and a raw insert has to write it`);
      }
if (set?.orderId !== undefined && typeof set.orderId?.$oid !== "string") {
        throw new Error(`ledger_entries.findAndModify sent orderId as ${JSON.stringify(set.orderId)}; a real write sends { $oid: <id> }`);
      }
      // Extended JSON is what the command carries; the row a caller reads back is the document the
      // server would hold, so the ids and dates are unwrapped the way a read would return them.
      const document = {
        ...set,
        orderId: set?.orderId?.$oid ?? set?.orderId,
        shopId: set?.shopId?.$oid ?? set?.shopId,
        availableAt: set?.availableAt?.$date ? new Date(set.availableAt.$date) : set?.availableAt,
        idempotencyKey: key,
      };
      return {
        value: seen ? { idempotencyKey: key } : document,
        lastErrorObject: { updatedExisting: seen, n: 1, ...(seen ? {} : { upserted: `le_${ledgerKeys.size}` }) },
        ok: 1,
      };
    }
    if (command?.findAndModify) {
      const orderId = orderIdOf(command);
      const pre = (orderId !== null ? versions.get(orderId) : undefined) ?? 0;
      const landed = pre + 1;
      if (orderId !== null) versions.set(orderId, landed);
      return { value: { stateVersion: landed }, ok: 1 };
    }
    if (command?.updates) return updated;
    return readAnswer;
  });
  double.versions = versions;
  return double;
};
