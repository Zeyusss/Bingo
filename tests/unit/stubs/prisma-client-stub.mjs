// A PrismaClient that answers `$runCommandRaw` from a scripted scenario instead of a database.
//
// The scenario is a JSON file named by PRISMA_STUB_SCENARIO, keyed by collection and then by the
// command's own name, so a case scripts the arms it means to drive and nothing else:
//
//   { "users":   { "listIndexes":   { "cursor": { "firstBatch": [] } },
//                  "createIndexes": { "error": "E11000 duplicate key error ..." },
//                  "aggregate":     { "ok": 1, "cursor": { "firstBatch": [ { "_id": "a@b", "n": 2, "ids": ["1","2"] } ] } } },
//     "sellers": { "listIndexes":   { "cursor": { "firstBatch": [] } },
//                  "createIndexes": { "ok": 1 } } }
//
// An entry carrying `error` is thrown as that message, which is how a script's refusal arm is
// reached. A command the scenario does not script throws naming the command and the collection:
// a spec that forgets an arm has to see that, rather than a quiet empty answer that reads as a
// database which agreed.
import fs from "node:fs";

export const STUB_MARKER = "prisma-client-stub";

// The three commands the index scripts send. Anything else is a script this stub does not model,
// and saying so is better than answering with a shape it was never told to have.
const COMMANDS = ["listIndexes", "createIndexes", "aggregate"];

// A refusal is a throw, and a throw lands in whatever `catch` the script under test already has - a
// script that catches, reports and exits is the normal shape here, and its run then looks identical
// on stderr to one that never touched the client. So every refusal below writes a line to stderr
// before it throws: the throw exits the frame, so the write has to come first, and stderr is the one
// place that catch cannot reach. The line names what was reached, because "reached the client" is
// not what happened when the command itself was the thing this stub does not model.
const notMeasured = (what) =>
  process.stderr.write(`prisma stub: ${what} - this run is not measuring it\n`);

const scenario = () => {
  const file = process.env.PRISMA_STUB_SCENARIO;
  if (!file) {
    notMeasured("$runCommandRaw reached the client at run time with no scenario scripted");
    throw new Error(
      "prisma stub: PRISMA_STUB_SCENARIO is not set, so this run has no scripted database. Point it at the scenario file the case wrote.",
    );
  }
  return JSON.parse(fs.readFileSync(file, "utf8"));
};

export class PrismaClient {
  constructor() {
    // Read by the case that proves the hook: a real client has no such property.
    this.stub = STUB_MARKER;
    // A model delegate (`prisma.users`) is not modelled. Without this, a property read answers
    // `undefined` and the script dies on a TypeError that names nothing - which reads as a broken
    // script rather than as an arm this harness does not cover. Naming the property is the
    // difference between a stub that states its limit and one that looks like a bug.
    return new Proxy(this, {
      get(target, property, receiver) {
        if (typeof property === "symbol" || property === "then" || property in target) {
          return Reflect.get(target, property, receiver);
        }
        // Before the throw, never after: the throw exits this getter, so a write placed after it
        // never runs. And on stderr rather than in the message, because the message lands in
        // whatever `catch` the script under test already has - a script that catches, reports and
        // exits is the normal shape here, and its run then looks identical to one that never
        // touched the client. stderr is the one place that catch cannot reach.
        notMeasured(`${String(property)} reached the client at run time`);
        throw new Error(
          `prisma stub: ${String(property)} is not modelled. This stub answers $runCommandRaw only, so a script that uses the typed client (prisma.${String(property)}.<operation>) needs its own case and its own scripted replies before it can be driven here.`,
        );
      },
    });
  }

  async $runCommandRaw(command) {
    const kind = COMMANDS.find((name) => name in (command ?? {}));
    if (!kind) {
      notMeasured(`$runCommandRaw reached the client at run time with ${JSON.stringify(command)}, which this stub does not model`);
      throw new Error(`prisma stub: ${JSON.stringify(command)} is not a command this stub models`);
    }
    const collection = command[kind];
    const entry = (scenario()[collection] ?? {})[kind];
    if (entry === undefined) {
      notMeasured(`$runCommandRaw reached the client at run time with no reply scripted for ${kind} on ${collection}`);
      throw new Error(`prisma stub: nothing scripted for ${kind} on ${collection}`);
    }
    if (entry && typeof entry === "object" && "error" in entry) throw new Error(String(entry.error));
    return entry;
  }

  async $disconnect() {}
}
