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

const scenario = () => {
  const file = process.env.PRISMA_STUB_SCENARIO;
  if (!file) {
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
  }

  async $runCommandRaw(command) {
    const kind = COMMANDS.find((name) => name in (command ?? {}));
    if (!kind) {
      throw new Error(`prisma stub: ${JSON.stringify(command)} is not a command this stub models`);
    }
    const collection = command[kind];
    const entry = (scenario()[collection] ?? {})[kind];
    if (entry === undefined) {
      throw new Error(`prisma stub: nothing scripted for ${kind} on ${collection}`);
    }
    if (entry && typeof entry === "object" && "error" in entry) throw new Error(String(entry.error));
    return entry;
  }

  async $disconnect() {}
}
