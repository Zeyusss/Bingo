/**
 * @jest-environment node
 */
// Row 4339. The order service's boot check named seven variables and passed a configuration that
// cannot start: with every one of them supplied the process died at module load, because the
// ImageKit client is constructed at import (`packages/libs/imagekit`) and its dependency throws in
// the constructor when the key, the secret or the endpoint is missing. The person who met the
// refusal was told the list was complete, and the process died three variables later with a stack
// trace instead of a named list.
//
// What this covers, and what it does not. The entry cannot be imported here: `apps/order-service/
// src/main.ts` calls `start()` at import, which connects Prisma and Redis, asserts indexes and
// listens on a port. So the case loads the module in that graph that builds a client at import -
// the one that failed - with exactly the names the check asks for, and pins the list against what
// that module reads. A whole-graph walk was tried first and does not finish: several modules in the
// entry's import list hold the process open or block on a connection when required, so a walk would
// be a hanging suite rather than an instrument. What is not covered is therefore the next module to
// build a client at import, and that gap is stated rather than papered over.
import fs from "node:fs";
import path from "node:path";
import { requireEnv } from "../../packages/libs/validation/requireEnv";

const ROOT = path.join(__dirname, "..", "..");
// One string rather than a segment per argument: the text-reads scanner follows a path built this
// way and not a path built from separate segments, so the three-argument form left this spec's read
// of the entry a blind site - a claim true of the string and false of what the scanner reads, which
// is the same defect this row is about, one layer up.
const ENTRY = path.join(ROOT, "apps/order-service/src/main.ts");
const IMAGEKIT_MODULE = path.join(ROOT, "packages/libs/imagekit/index.ts");

/** The names the entry's boot check asks for, read from the call itself. */
const listedNames = (): string[] => {
  const source = fs.readFileSync(ENTRY, "utf8");
  const call = /requireEnv\(([\s\S]*?)\);/.exec(source);
  if (!call) throw new Error("the entry no longer calls requireEnv, so there is no list to read");
  return [...call[1].matchAll(/"([A-Z0-9_]+)"/g)].map((match) => match[1]);
};

/** Run `run` with exactly `names` set in the environment, then put the environment back. */
const withExactly = <T>(names: string[], run: () => T): T => {
  const saved = new Map(Object.entries(process.env));
  for (const key of Object.keys(process.env)) delete process.env[key];
  for (const name of names) process.env[name] = `value-for-${name}`;
  try {
    return run();
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    for (const [key, value] of saved) process.env[key] = value;
  }
};

describe("the order service's boot check", () => {
  it("refuses by name when a variable the import graph needs is absent", () => {
    // The refusal the row is about: with the ImageKit three missing, the check must name them
    // rather than pass a configuration that dies at module load.
    const names = listedNames();
    const withoutImagekit = names.filter((name) => !name.startsWith("IMAGEKIT_"));

    const refusal = withExactly(withoutImagekit, () => {
      try {
        requireEnv(...names);
        return null;
      } catch (error) {
        return String((error as Error).message);
      }
    });

    expect(refusal).not.toBeNull();
    expect(refusal).toContain("IMAGEKIT_PUBLIC_KEY");
    expect(refusal).toContain("IMAGEKIT_SECRET_KEY");
    expect(refusal).toContain("IMAGEKIT_URL_ENDPOINT");
    // A refusal that lists every variable is a refusal a reader cannot use to fix the deploy, so
    // the names that are supplied are not in the sentence.
    expect(refusal).not.toContain("DATABASE_URL");
  });

  it("loads the module that builds the client at import with exactly the names the check asks for", () => {
    // The durable half, on the module that failed: load it with exactly the check's names and
    // nothing else. This is the property a satisfied check has to hold.
    const names = listedNames();

    const outcome = withExactly(names, () => {
      jest.resetModules();
      try {
        require("../../packages/libs/imagekit");
        return null;
      } catch (error) {
        return String((error as Error).message);
      }
    });
    expect(outcome).toBeNull();

    // And with any one of the three taken out it throws, which is why the check has to name them:
    // the list is what stands between a named refusal and a stack trace at module load.
    for (const name of ["IMAGEKIT_PUBLIC_KEY", "IMAGEKIT_SECRET_KEY", "IMAGEKIT_URL_ENDPOINT"]) {
      const thrown = withExactly(
        names.filter((listed) => listed !== name),
        () => {
          jest.resetModules();
          try {
            require("../../packages/libs/imagekit");
            return null;
          } catch (error) {
            return String((error as Error).message);
          }
        },
      );
      expect(thrown).not.toBeNull();
    }
  });

  it("names every variable that module reads, and no more than it reads", () => {
    // The list and the module cannot drift: the names the ImageKit module reads at import are
    // exactly the names the check asks for, so a fourth read added there reds here rather than in a
    // deploy.
    const moduleSource = fs.readFileSync(IMAGEKIT_MODULE, "utf8");
    const read = [...moduleSource.matchAll(/process\.env\.([A-Z0-9_]+)/g)].map((match) => match[1]);
    const listed = listedNames().filter((name) => name.startsWith("IMAGEKIT_"));
    expect(listed.sort()).toEqual([...new Set(read)].sort());
  });
});
