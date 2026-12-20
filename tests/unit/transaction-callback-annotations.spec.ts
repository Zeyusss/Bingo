// The transaction-callback annotation census, both directions.
//
// The guard exists for one shape: a `$transaction` callback whose parameter is annotated `any`, so
// every write inside it is unchecked. #2338 typed fifteen of them in the order service and pinned
// none of them - loosening one back to `any` left the build, every gate and every spec green,
// because `any` is the absence of a type error rather than one. The spec beside that change pins the
// decision's union, not the annotation.
//
// The half that matters as much as the refusals is the passes: a census that reds an unannotated
// callback, which Prisma's own overload types, would be turned off within a day. So every refusing
// case here is a shape a person would actually write, and every passing case is a shape the tree
// already contains.
//
// The script is run rather than imported because its exit code is the contract the CI step depends
// on: 0 clean, 1 on a finding, 2 when the walk read no call sites at all.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.join(__dirname, "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "check-transaction-callback-annotations.js");

/** A tree the walk can read: `apps/probe/src/call.ts` holding the given source, or nothing. */
function tree(source?: string, file = "apps/probe/src/call.ts"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tx-annotations-"));
  if (source !== undefined) {
    const full = path.join(dir, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, source);
  }
  return dir;
}

function scan(source?: string, deferrals?: Array<{ file: string; count: number; deps: string }>): { code: number | null; out: string } {
  const dir = tree(source);
  const args = [SCRIPT, "--root", dir];
  if (deferrals) {
    const list = path.join(dir, "deferrals.json");
    fs.writeFileSync(list, JSON.stringify({ deferred: deferrals }));
    args.push("--deferrals", list);
  }
  const run = spawnSync(process.execPath, args, { encoding: "utf8" });
  return { code: run.status, out: `${run.stdout}${run.stderr}` };
}

const FIELD = `const take = async (tx: any, shopId: string) => {
  await tx.shop_locks.updateMany({ where: { shopId }, data: { bumped: true } });
};
`;

const CALL = (annotation: string) => `const run = async () =>
  prisma.$transaction(async (tx${annotation}) => {
    await tx.orders.updateMany({ where: { id: "1" }, data: { status: "x" } });
  });
`;

describe("the tree it is run on", () => {
  it("passes, and reads the call sites rather than an empty walk", () => {
    const run = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8", cwd: ROOT });
    expect(run.status).toBe(0);
    // A walk that matched nothing would also exit 0 only because no problem was found in nothing.
    expect(run.stdout).toMatch(/\d+ \$transaction call sites/);
    const sites = Number(/(\d+) \$transaction call sites/.exec(run.stdout)?.[1] ?? 0);
    expect(sites).toBeGreaterThanOrEqual(55);
    expect(run.stdout).toContain("0 other `tx: any` sites");
  });
});

describe("it refuses a callback parameter that opts out of checking", () => {
  it("a helper's parameter, which is the same defect one level down", () => {
    const { code, out } = scan(FIELD);
    expect(code).toBe(1);
    expect(out).toContain("apps/probe/src/call.ts:1");
    expect(out).toContain("`tx`");
    expect(out).toContain("`Prisma.TransactionClient`");
    // Named as a site of its own rather than folded into the callback arm's count.
    expect(out).toContain("1 other `tx: any` site");
  });

  it("an annotation of any", () => {
    const { code, out } = scan(CALL(": any"));
    expect(code).toBe(1);
    // The message has to name the site, the parameter and the annotation it should carry, or it
    // teaches nobody what to change.
    expect(out).toContain("apps/probe/src/call.ts:2");
    expect(out).toContain("`tx`");
    expect(out).toContain("`any`");
    expect(out).toContain("`Prisma.TransactionClient`");
  });

  it("an annotation the walk cannot prove is a transaction client", () => {
    const { code, out } = scan(CALL(": DbClient"));
    expect(code).toBe(1);
    expect(out).toContain("`DbClient`");
    expect(out).toContain("`Prisma.TransactionClient`");
  });

  it("a callback whose argument list the walk cannot read", () => {
    // An unbalanced call is not a pass: a site the walk cannot read is one it cannot clear.
    const { code } = scan("const run = async () => prisma.$transaction(async (tx: any) => {\n");
    expect(code).toBe(1);
  });
});

describe("it passes the shapes the tree already contains", () => {
  it("the annotation it asks for", () => {
    const { code, out } = scan(CALL(": Prisma.TransactionClient"));
    expect(code).toBe(0);
    expect(out).toContain("1 typed");
  });

  it("no annotation, which the overload types, and it counts that surface", () => {
    const { code, out } = scan(CALL(""));
    expect(code).toBe(0);
    expect(out).toContain("1 contextual");
    expect(out).toContain("0 problems");
  });

  it("counts what it skips instead of dropping it", () => {
    const { code, out } = scan(`const batch = prisma.$transaction([
  prisma.orders.updateMany({ where: { id: "1" }, data: { status: "x" } }),
]);
const byReference = prisma.$transaction(work);
`);
    expect(code).toBe(0);
    expect(out).toContain("1 array-batch form");
    expect(out).toContain("1 callback passed by reference");
  });

  it("does not read a call that is only quoted in a comment or a string", () => {
    const { code, out } = scan(`// prisma.$transaction(async (tx: any) => { await tx.orders.findMany(); })
const sentence = "prisma.$transaction(async (tx: any) => {})";
${CALL(": Prisma.TransactionClient")}`);
    expect(code).toBe(0);
    expect(out).toContain("1 typed");
    expect(out).toContain("0 problems");
  });
});

describe("the prisma arm, and the five deferrals", () => {
  const FIELD_PRISMA = `const take = async (prisma: any, shopId: string) => {
  await prisma.shop_locks.updateMany({ where: { shopId }, data: { bumped: true } });
};
`;

  it("reds on a handle named prisma annotated any that is not deferred", () => {
    const { code, out } = scan(FIELD_PRISMA);
    expect(code).toBe(1);
    expect(out).toContain("apps/probe/src/call.ts:1");
    expect(out).toContain("`Prisma.TransactionClient`");
    expect(out).toContain("`PrismaClient`");
  });

  it("passes a deferred deps field at its declared count", () => {
    const { code, out } = scan(FIELD_PRISMA, [{ file: "apps/probe/src/call.ts", count: 1, deps: "ProbeDeps" }]);
    expect(code).toBe(0);
    expect(out).toContain("1 `prisma: any` site deferred");
    expect(out).toContain("ProbeDeps");
  });

  it("reds when a deferred file gains a site, because the deferral was not re-read", () => {
    const { code, out } = scan(`${FIELD_PRISMA}${FIELD_PRISMA}`, [
      { file: "apps/probe/src/call.ts", count: 1, deps: "ProbeDeps" },
    ]);
    expect(code).toBe(1);
    expect(out).toContain("deferred for 1");
  });

  it("reds when a deferred file has no site left, because the deferral is stale", () => {
    // A tree with no call sites at all is exit 2, so the fixture carries one: the walk read
    // something, and the deferral is stale against a file that is there and has no site.
    const { code, out } = scan(CALL(": Prisma.TransactionClient"), [
      { file: "apps/probe/src/call.ts", count: 1, deps: "ProbeDeps" },
    ]);
    expect(code).toBe(1);
    expect(out).toContain("stale");
  });

  it("reads the four deferrals in the tree and finds nothing else", () => {
    // The count is deliberately literal. The census already reads the deferral file, so an
    // assertion derived from that file would only prove the census agrees with itself; a literal
    // forces the next person who retires a deferral to open this case and acknowledge that the
    // count moved, which is the review this case exists to force.
    const run = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8", cwd: ROOT });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("4 `prisma: any` sites deferred");
  });

  it.each([
    ["apps/order-service/src/utils/order-expiry-decision.ts", "(tx: Prisma.TransactionClient)"],
    [
      "apps/order-service/src/jobs/order-notifications.job.ts",
      'prisma: Pick<PrismaClient, "orders" | "notifications" | "products" | "shops" | "users">',
    ],
  ])("watches %s for its own annotation, not by the deferral that used to excuse it", (file, annotation) => {
    // Once a file's deferral entry is gone, the census alone does not hold it: the census accepts a
    // `prisma: any` field back silently whenever the entry is re-added beside it, and reds only when
    // the field comes back without the entry. So the annotation is asserted on the file itself, and
    // the deferral list is asserted not to name it - the spec is what refuses the re-add route.
    const source = fs.readFileSync(path.join(ROOT, file), "utf8");
    expect(source).toContain(annotation);
    expect(source).not.toContain("prisma: any");
    expect(source).not.toContain("(tx: any)");
    const list = JSON.parse(
      fs.readFileSync(path.join(ROOT, "scripts", "transaction-callback-deferrals.json"), "utf8"),
    ) as { deferred: Array<{ file: string }> };
    expect(list.deferred.map((entry) => entry.file)).not.toContain(file);
  });
});

describe("the masking, one case per construct", () => {
  // The first version of the walk dropped four files because an apostrophe in a comment opened a
  // string that never closed, and it reported a clean surface it had never read. Each construct
  // below is either seen or deliberately excluded, and what is excluded is counted.

  it("sees a site that follows a comment holding an apostrophe", () => {
    const { code, out } = scan(`// don't lose this one: the buyer's money moves here
${CALL(": any")}`);
    expect(code).toBe(1);
    expect(out).toContain("apps/probe/src/call.ts:3");
  });

  it("excludes a call and a field quoted inside a string", () => {
    const { code, out } = scan(`const quoted = "prisma.$transaction(async (tx: any) => {})";
const alsoQuoted = 'tx: any';
${CALL(": Prisma.TransactionClient")}`);
    expect(code).toBe(0);
    expect(out).toContain("1 typed");
    expect(out).toContain("0 other `tx: any` sites");
  });

  it("excludes a call quoted inside a template literal, unbalanced parens included", () => {
    const quoted = ["const sentence = `prisma.$transaction(async (tx: any) => { ( `;", CALL(": Prisma.TransactionClient")].join("\n");
    const { code, out } = scan(quoted);
    expect(code).toBe(0);
    expect(out).toContain("1 typed");
  });

  it("sees a site that follows a regex holding a quote, a paren and a slash", () => {
    const { code, out } = scan(`const re = /["'(]/g;
const other = /don't \\(/;
${CALL(": any")}`);
    expect(code).toBe(1);
    expect(out).toContain("apps/probe/src/call.ts:4");
  });
});

describe("its own failure modes", () => {
  it("exits 2 when the walk reads no call sites at all", () => {
    const { code, out } = scan(undefined);
    expect(code).toBe(2);
    expect(out).toContain("a scan that read nothing is not a pass");
  });
});
