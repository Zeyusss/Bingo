// The currency-splice scan, both directions.
//
// The guard exists for one shape: a line that calls the currency formatter and then carries the
// currency again, so the screen prints "1,234.00 EGP EGP" or two currencies on one amount. Nothing
// throws and no case fails, which is why a scan is the only thing that can refuse it.
//
// The half that matters as much as the refusals is the passes: a scan that reds a formatter used
// correctly would be turned off within a day, and one that never reds anything is decoration. So
// every refusing case here is a splice a person would actually write, and every passing case is the
// same formatter used the way the module intends.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.join(__dirname, "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "check-currency-splice.js");

type Fixture = { file?: string; source?: string; allowlist?: Record<string, { count: number; reason: string }> };

/** A tree the scan can walk: one source file, and the allowlist beside it. */
function tree({ file = "apps/shop/src/price.ts", source, allowlist }: Fixture): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "currency-splice-"));
  // No source is a fixture too: a walk that read no files has its own exit, and a helper that always
  // writes one cannot reach it.
  if (source !== undefined) {
    const full = path.join(dir, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, source);
  }
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(dir, "scripts", "currency-splice-allowlist.json"), JSON.stringify({ entries: allowlist ?? {} }));
  return dir;
}

function scan(fixture: Fixture): { code: number | null; out: string } {
  const dir = tree(fixture);
  const run = spawnSync(process.execPath, [SCRIPT, "--root", dir], { encoding: "utf8" });
  return { code: run.status, out: `${run.stdout}${run.stderr}` };
}

const fn = (body: string) => `export const label = (total: number) => ${body};\n`;

describe("it refuses a currency spliced onto a formatted amount", () => {
  it("a template with the currency after the formatter", () => {
    const { code, out } = scan({ source: fn('`${formatEgp(total)} EGP`') });

    expect(code).toBe(1);
    expect(out).toContain("undeclared: apps/shop/src/price.ts::label::splice");
  });

  it("a concatenation, which is the same splice written the other way", () => {
    expect(scan({ source: fn('formatEgp(total) + " EGP"') }).code).toBe(1);
  });

  it("the constant rather than the literal, because the constant is the currency too", () => {
    expect(scan({ source: fn("formatEgp(total) + CURRENCY") }).code).toBe(1);
  });

  it("the compact formatter, which ends with the currency as well", () => {
    expect(scan({ source: fn('`${formatEgpCompact(total)} EGP`') }).code).toBe(1);
  });
});

describe("it passes the formatter used the way the module intends", () => {
  it("the formatter alone", () => {
    const { code, out } = scan({ source: fn("formatEgp(total)") });

    expect(code).toBe(0);
    expect(out).toContain("0 finding(s)");
  });

  it("two formatted amounts and no currency of its own", () => {
    expect(scan({ source: fn('`${formatEgp(total)} of ${formatEgp(paid)}`') }).code).toBe(0);
  });

  it("a whole-line comment naming both, which is how a removed splice is explained", () => {
    const source = `// formatEgp already ends with the currency: the literal " EGP" that used to sit here printed it twice.\n${fn("formatEgp(total)")}`;

    expect(scan({ source }).code).toBe(0);
  });
});

describe("the allowlist is a declaration with a count, not a silencer", () => {
  it("a declared splice passes", () => {
    const { code } = scan({
      source: fn('`${formatEgp(total)} EGP`'),
      allowlist: { "apps/shop/src/price.ts::label::splice": { count: 1, reason: "a provider's own label, which names the currency twice on purpose" } },
    });

    expect(code).toBe(0);
  });

  it("a count that moved is a finding, so an exception cannot grow", () => {
    const { code, out } = scan({
      source: `${fn('`${formatEgp(total)} EGP`')}${fn('formatEgp(total) + " EGP"')}`,
      allowlist: { "apps/shop/src/price.ts::label::splice": { count: 1, reason: "a provider's own label, which names the currency twice on purpose" } },
    });

    expect(code).toBe(1);
    expect(out).toContain("count moved");
  });

  it("an entry that matches nothing is stale rather than harmless", () => {
    const { code, out } = scan({
      source: fn("formatEgp(total)"),
      allowlist: { "apps/shop/src/price.ts::label::splice": { count: 1, reason: "a provider's own label, which names the currency twice on purpose" } },
    });

    expect(code).toBe(1);
    expect(out).toContain("stale entry");
  });
});

describe("a scan that measured nothing is not a pass", () => {
  it("a tree with no files at all", () => {
    // The branch that stops the walk itself from being the pass. Without it a scan pointed at a
    // directory that holds nothing reports no findings and exits 0, which is the shape this whole
    // file is about, and no other case here can reach it because every other fixture writes a file.
    const { code, out } = scan({});

    expect(code).toBe(2);
    expect(out).toContain("read no files");
  });

  it("a tree with no currency formatter at all", () => {
    const { code, out } = scan({ source: fn("String(total)") });

    expect(code).toBe(2);
    expect(out).toContain("found no currency formatter call at all");
  });
});

it("finds nothing undeclared in the tree as it stands", () => {
  // The guard's own subject, and the reason it can be green on the day it lands: the surface it
  // freezes is empty. This is the case that reds the moment someone splices a currency into a
  // formatted amount without declaring it.
  const run = spawnSync(process.execPath, [SCRIPT], { cwd: ROOT, encoding: "utf8" });

  expect(run.status).toBe(0);
  expect(`${run.stdout}${run.stderr}`).toContain("none undeclared");
});
