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
// What it answers is canned, not derived: the version it reports is always 1, whatever the row
// holds. That is enough for a suite whose subject is something else, and it is not enough for a
// suite that asks whether the version moved - those go through `prisma-double`, which answers the
// command against its own row store and therefore shows a versionless row coming out holding 1.
//
// A `jest.mock(...)` factory CANNOT reference this import: the factory is hoisted above it and the
// suite dies with "Cannot access 'raw_command_1' before initialization". Inside a factory use
// `require("../helpers/raw-command").rawCommandDouble()`. Each file uses one form or the other,
// never both - the unused import is a TS6133 and the mixed form reads as two different doubles.
//
// Two answers, because the raw mock is shared with other commands in these suites: the version
// move, the stock release's pipeline update, and the reads that answer a cursor.
const versionMove = { value: { stateVersion: 1 }, ok: 1 };
const updated = { n: 1, nModified: 1, ok: 1 };
const readAnswer = { cursor: { firstBatch: [] }, ok: 1 };

/** A client's `$runCommandRaw` that answers the version move, an update, and a read. */
export const rawCommandDouble = () =>
  jest.fn(async (command: any) => {
    if (command?.findAndModify) return versionMove;
    if (command?.updates) return updated;
    return readAnswer;
  });
