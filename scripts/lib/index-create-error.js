// Which sentence a failed index create owes the operator.
//
// The create can fail for reasons that need opposite answers: rows already share a reference, where
// a person decides which request the rail paid, or a server that would not build the index at all.
// This module is about one of the second kind - a stale name. A rename leaves the old index on the
// collection, and Mongo refuses to create a second index on the same key under a new name: error
// code 85, IndexOptionsConflict, which Prisma wraps as P2010 with the server's own sentence inside
// it. That used to fall through to the read-failure sentence, so an operator reading the deploy log
// checked connectivity and credentials while the cause was the old index sitting there.
//
// The script's own catch asks the duplicate-key refusal (`E11000`, or a message that says
// "duplicate") before it calls this, so a reply carrying both markers - which no real P2010 does,
// since one server reply carries one sentence - takes the duplicate sentence. That order is the
// script's, not this module's, and it is the safe one: a refusal still exits 1 and writes nothing.
//
// Pure, and outside the script on purpose: the script builds a Prisma client at load and calls
// main() at import, so nothing can import it to drive a branch. The classification lives where a
// case can reach it with no database at all.
const CONFLICT = /IndexOptionsConflict|Index already exists with a different name|Error code 85/;
const OLD_NAME = /Index already exists with a different name:\s*([A-Za-z0-9_.$-]+)/;

/**
 * Which sentence this failure is: `stale-index` when the server refused the name, carrying the old
 * index's own name when the reply named it, and `other` for everything else - a read that failed,
 * a duplicate key, an error with no message at all.
 */
const classifyIndexCreateFailure = (message) => {
  const text = String(message ?? "");
  if (!CONFLICT.test(text)) return { kind: "other", oldName: null };
  return { kind: "stale-index", oldName: text.match(OLD_NAME)?.[1] ?? null };
};

module.exports = { classifyIndexCreateFailure };
