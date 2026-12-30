// A generated Prisma client is the one thing a service runs with that the repo does not contain, and
// nothing compared it with prisma/schema.prisma. Measured on a live stack on 29 Dec: a client
// generated before a schema change started cleanly, served, and then refused a write with "Unknown
// argument refundProviderState. Available options are marked with ?" - the transaction rolled back
// and a day-old refund hand-over failed. The error names the field rather than the cause.
//
// So the boot compares them and refuses. These cases drive both halves: the stamp writer the two
// generate sites call, and the check every service's boot runs. The failure case is the one that
// matters - generate, change the schema, boot - and the passing case is there so the check cannot be
// satisfied by refusing everything.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SCHEMA_STAMP_FILE,
  assertPrismaClientMatchesSchema,
  schemaSha256,
} from "@packages/libs/prisma/client-schema-stamp";

const ROOT = join(__dirname, "../..");
const STAMP_SCRIPT = join(ROOT, "scripts/prisma-schema-stamp.js");

const SCHEMA = [
  "model Order {",
  "  id        String @id @default(auto()) @map(\"_id\") @db.ObjectId",
  "  status    String",
  "}",
].join("\n");

/** A tree shaped like the repo where a service boots: a schema, and a generated client beside it. */
const makeTree = (options: { schema?: string | null; client?: boolean } = {}): string => {
  const root = mkdtempSync(join(tmpdir(), "prisma-stamp-"));
  mkdirSync(join(root, "prisma"), { recursive: true });
  if (options.schema !== null) writeFileSync(join(root, "prisma/schema.prisma"), options.schema ?? SCHEMA);
  if (options.client !== false) mkdirSync(join(root, "node_modules/.prisma/client"), { recursive: true });
  return root;
};

/** The stamp step, run the way postinstall and the Dockerfile run it. */
const stamp = (root: string): string =>
  execFileSync("node", [STAMP_SCRIPT], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PRISMA_STAMP_ROOT: root },
  });

const stampOf = (root: string): { schema: string; sha256: string; stampedAt: string } =>
  JSON.parse(readFileSync(join(root, "node_modules/.prisma/client", SCHEMA_STAMP_FILE), "utf8"));

describe("a service refuses to start on a Prisma client older than its schema", () => {
  let tree: string;
  afterEach(() => {
    if (tree) rmSync(tree, { recursive: true, force: true });
  });

  it("stamps the hash of the schema it was generated from, beside the client", () => {
    tree = makeTree();
    expect(stamp(tree)).toContain("prisma-schema-stamp:");
    const written = stampOf(tree);
    expect(written.schema).toBe("prisma/schema.prisma");
    expect(written.sha256).toBe(schemaSha256(join(tree, "prisma/schema.prisma")));
    // A hash of the bytes, not of the path: the same schema in two trees hashes the same.
    const other = makeTree();
    try {
      expect(schemaSha256(join(other, "prisma/schema.prisma"))).toBe(written.sha256);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("boots on a client generated from the schema it is running against", () => {
    tree = makeTree();
    stamp(tree);
    const checked = assertPrismaClientMatchesSchema(tree);
    expect(checked.sha256).toBe(stampOf(tree).sha256);
    expect(checked.schemaPath).toBe(join(tree, "prisma/schema.prisma"));
  });

  it("refuses when the schema changed after the client was generated, and names the command", () => {
    tree = makeTree();
    stamp(tree);
    // The change that produced the live failure: a field the client has never heard of.
    writeFileSync(join(tree, "prisma/schema.prisma"), `${SCHEMA}\nmodel Refund { id String @id }\n`);
    expect(() => assertPrismaClientMatchesSchema(tree)).toThrow(/older than the schema/);
    expect(() => assertPrismaClientMatchesSchema(tree)).toThrow(/npx prisma generate/);
    // Both hashes are in the message, because "stale" alone does not say how far behind it is.
    const message = (() => {
      try {
        assertPrismaClientMatchesSchema(tree);
        return "";
      } catch (error) {
        return (error as Error).message;
      }
    })();
    expect(message).toContain(stampOf(tree).sha256);
    expect(message).toContain(schemaSha256(join(tree, "prisma/schema.prisma")));
  });

  it("refuses a client that carries no stamp, because that is a client nobody recorded", () => {
    tree = makeTree();
    expect(() => assertPrismaClientMatchesSchema(tree)).toThrow(/no schema stamp/);
    expect(() => assertPrismaClientMatchesSchema(tree)).toThrow(/npx prisma generate/);
  });

  it("refuses when there is no generated client at all", () => {
    tree = makeTree({ client: false });
    expect(() => assertPrismaClientMatchesSchema(tree)).toThrow(/no generated Prisma client/);
  });

  it("refuses when it cannot see the schema to compare against", () => {
    tree = makeTree({ schema: null });
    expect(() => assertPrismaClientMatchesSchema(tree)).toThrow(/no prisma\/schema\.prisma/);
  });

  it("stamps nothing, and passes, in a tree where the client has not been generated yet", () => {
    // `npm ci` in the image build runs before the source is copied, so there is no schema and no
    // client yet. A stamp step that failed there would stop every image build.
    tree = makeTree({ schema: null, client: false });
    expect(stamp(tree)).toContain("nothing to stamp");
    expect(existsSync(join(tree, "node_modules/.prisma/client", SCHEMA_STAMP_FILE))).toBe(false);
  });
});

describe("every process that can reach the database asks the question at boot", () => {
  // The literal has to sit inside the `readFileSync` call: `scripts/spec-text-reads.js` reads that
  // call's own argument for string literals, so a path assembled into a variable is a file no
  // selector reaches - and the map exists so a change to a file a spec reads selects that spec. The
  // tree's own shape for this is `tests/unit/email-normalised-index-boot-check.spec.ts:96`.
  const bootSourceOf = (): Record<string, string> => ({
    "admin-service": readFileSync(join(ROOT, "apps/admin-service/src/main.ts"), "utf8"),
    "api-gateway": readFileSync(join(ROOT, "apps/api-gateway/src/main.ts"), "utf8"),
    "auth-service": readFileSync(join(ROOT, "apps/auth-service/src/main.ts"), "utf8"),
    "blog-service": readFileSync(join(ROOT, "apps/blog-service/src/main.ts"), "utf8"),
    "chatting-service": readFileSync(join(ROOT, "apps/chatting-service/src/main.ts"), "utf8"),
    "kafka-service": readFileSync(join(ROOT, "apps/kafka-service/src/main.ts"), "utf8"),
    "logger-service": readFileSync(join(ROOT, "apps/logger-service/src/main.ts"), "utf8"),
    "order-service": readFileSync(join(ROOT, "apps/order-service/src/main.ts"), "utf8"),
    "product-service": readFileSync(join(ROOT, "apps/product-service/src/main.ts"), "utf8"),
    "recommendation-service": readFileSync(join(ROOT, "apps/recommendation-service/src/main.ts"), "utf8"),
    "seller-service": readFileSync(join(ROOT, "apps/seller-service/src/main.ts"), "utf8"),
  });

  it("has a boot check in every service, not in the ones someone remembered", () => {
    const boots = bootSourceOf();
    const missing = Object.entries(boots)
      .filter(([, source]) => !/^assertPrismaClientMatchesSchema\(\);$/m.test(source))
      .map(([service]) => service);
    expect(missing).toEqual([]);
    // The list is the eleven, so a service added without a line here is a service this case does not
    // judge - and the map entry below is what makes a change to any of them select this spec.
    expect(Object.keys(boots)).toHaveLength(11);
  });

  it("stamps at both places a client is generated, since a stamp written by one path is not a stamp", () => {
    // postinstall after `npm ci`, and the image's own `prisma generate`: a client generated by the
    // path that forgot to stamp it is exactly the case this check exists for.
    // The read is split from the assertion on purpose: a guard that reads every literal on a line
    // containing a `join(` would otherwise take the assertion's own argument for a path segment and
    // claim `scripts/postinstall.js/utf8/prisma-schema-stamp.js`. Keeping the literal inside the
    // `readFileSync` call is what keeps this read visible to `scripts/spec-text-reads.js`.
    const postinstall = readFileSync(join(ROOT, "scripts/postinstall.js"), "utf8");
    expect(postinstall).toContain("prisma-schema-stamp.js");
    expect(readFileSync(join(ROOT, "Dockerfile.service"), "utf8")).toMatch(
      /npx prisma generate && node scripts\/prisma-schema-stamp\.js/,
    );
  });
});
