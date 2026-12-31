/**
 * @jest-environment node
 */
// Row 4348, and the same defect row 4339 fixed for `order-service` alone (#3107), five services wide.
//
// `apps/admin-service`, `apps/auth-service`, `apps/blog-service`, `apps/product-service` and
// `apps/seller-service` each asked `requireEnv` for four or five names and not one ImageKit name among
// them. Each of the five loads `packages/libs/imagekit` at boot through its controllers (admin:
// sliders, seller-retirement, verifications; auth: profile; blog: blog; product: images and the cron
// job; seller: images, verification), and that module builds the client at import: the dependency
// throws in its constructor when the key, the secret or the endpoint is absent. So each service passed
// its own boot check and died at module load, three variables later, with a stack trace instead of a
// named list. `order-service` is the sixth and is row 4339's cut.
//
// One cut for five services, and the reason is that they share nothing to fix once: the helper
// (`requireEnv`) is already shared, and the lists are hand-written in each entry.
//
// The case has to be able to fail for the right reason, which is the lesson from #3107: the third case
// compares the names the check asks for against the `process.env` reads the module itself makes, so a
// padded list (a name nothing reads) and a short list (a read the check forgot) both red here rather
// than in a deploy.
//
// The five entries are read as five literal `readFileSync` calls at their call sites, not through a
// variable. The text-reads scanner follows a literal path and not a path handed to a function, so a
// read through `entry` left the five entries with no reader and a blind site in their place - and a
// diff that removes a name from one of these lists would then not select this spec. That is row 4337's
// map problem, one layer down, and the reviewer of this cut caught it.
//
// What this does not cover, stated rather than papered over: the entries cannot be imported. Each
// calls `start()` at import - Prisma, Redis, index asserts, a listening port - so importing one is a
// boot and not a case. The next module to build a client at import is therefore still uncovered, and
// that is the shape this row is about one level down.
import fs from "node:fs";
import path from "node:path";
import { requireEnv } from "../../packages/libs/validation/requireEnv";

const ROOT = path.join(__dirname, "..", "..");
const IMAGEKIT_MODULE = path.join(ROOT, "packages/libs/imagekit/index.ts");
const IMAGEKIT_NAMES = ["IMAGEKIT_PUBLIC_KEY", "IMAGEKIT_SECRET_KEY", "IMAGEKIT_URL_ENDPOINT"];

// One string per path rather than a segment per argument, and the read at the literal: the text-reads
// scanner follows a path built this way and records the entry as read by this spec.
const SERVICES = [
  { name: "admin", source: fs.readFileSync(path.join(ROOT, "apps/admin-service/src/main.ts"), "utf8") },
  { name: "auth", source: fs.readFileSync(path.join(ROOT, "apps/auth-service/src/main.ts"), "utf8") },
  { name: "blog", source: fs.readFileSync(path.join(ROOT, "apps/blog-service/src/main.ts"), "utf8") },
  { name: "product", source: fs.readFileSync(path.join(ROOT, "apps/product-service/src/main.ts"), "utf8") },
  { name: "seller", source: fs.readFileSync(path.join(ROOT, "apps/seller-service/src/main.ts"), "utf8") },
];

/** The names the entry's boot check asks for, read from the call itself. */
const listedNames = (source: string): string[] => {
  const call = /requireEnv\(([\s\S]*?)\);/.exec(source);
  if (!call) throw new Error("an entry no longer calls requireEnv, so there is no list to read");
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

describe.each(SERVICES)("the $name service's boot check", ({ source }) => {
  it("refuses by name when the ImageKit variables are absent", () => {
    // The refusal the row is about: with the ImageKit three missing, the check must name them rather
    // than pass a configuration that dies at module load.
    const names = listedNames(source);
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
    for (const name of IMAGEKIT_NAMES) expect(refusal).toContain(name);
    // A refusal that lists every variable is a refusal a reader cannot use to fix the deploy, so the
    // names that are supplied are not in the sentence.
    expect(refusal).not.toContain("DATABASE_URL");
  });

  it("loads the module that builds the client at import with exactly the names the check asks for", () => {
    // The durable half, on the module that failed: load it with exactly the check's names and nothing
    // else. This is the property a satisfied check has to hold, and it is the one the old list broke.
    const names = listedNames(source);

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

    // And with any one of the three taken out it throws, which is why the check has to name them: the
    // list is what stands between a named refusal and a stack trace at module load.
    for (const name of IMAGEKIT_NAMES) {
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

  it("names every ImageKit variable that module reads, and no more than it reads", () => {
    // The list and the module cannot drift: the names the ImageKit module reads at import are exactly
    // the names the check asks for, so a fourth read added there - or a name nothing reads, which is
    // what a padded list is - reds here rather than in a deploy.
    const moduleSource = fs.readFileSync(IMAGEKIT_MODULE, "utf8");
    const read = [...moduleSource.matchAll(/process\.env\.([A-Z0-9_]+)/g)].map((match) => match[1]);
    const listed = listedNames(source).filter((name) => name.startsWith("IMAGEKIT_"));
    expect(listed.sort()).toEqual([...new Set(read)].sort());
  });

  it("asks for its variables before the routes that mount ImageKit are imported", () => {
    // The order this cut relies on: the check is written at the top of the entry, and the import that
    // reaches `@packages/libs/imagekit` sits after it. Textual, and that is what it can be from the
    // source - the entries are modules whose imports hoist at runtime, so where the call is written is
    // what a reader can check. The reviewer of this cut traced the source graph for each service and
    // found no import reaching the module before the call: the same fact, a different instrument.
    const requireEnvAt = source.indexOf("requireEnv(");
    const routesAt = source.search(/from\s+['"]\.\/routes/);
    expect(requireEnvAt).toBeGreaterThanOrEqual(0);
    expect(routesAt).toBeGreaterThan(requireEnvAt);
  });
});
