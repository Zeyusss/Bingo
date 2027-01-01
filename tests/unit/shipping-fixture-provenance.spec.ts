// The delivery table is carrier data, not ours, and a fixture built from external data is either
// rebuildable from the repo or it is an opinion with a table around it.
//
// Before this file, every check on the fixture was internal consistency - 725 pairs, symmetric
// columns, express one day faster than parcels - and all of them pass on a table edited
// symmetrically with the express column a day off. None of them says the numbers are the carrier's.
//
// So: the CSV the fixture was built from is committed beside it, the script computes the digest of the
// bytes it reads rather than transcribing one, and this file holds the two together - the committed
// CSV hashes to the digest in the provenance block, and rebuilding from that CSV reproduces the
// committed fixture byte for byte. Anyone can now re-download the carrier's file, hash it, and see
// whether the tree still matches the table it claims.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import pairs from "../../packages/utils/fixtures/egypt-post-pairs";

const root = join(__dirname, "../..");
const fixturePath = join(root, "packages/utils/fixtures/egypt-post-pairs.ts");
const csvPath = join(root, "packages/utils/fixtures/egypt-post-delivery-days.csv");
const matrixPath = join(root, "packages/utils/fixtures/egypt-post-parcels-matrix.csv");

const sha256 = (path: string) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

describe("the delivery table's provenance", () => {
  it("hashes the committed CSV to the digest the fixture records", () => {
    const recorded = pairs.provenance.files.deliveryDays;
    expect(sha256(csvPath)).toBe(recorded.sha256);
    expect(readFileSync(csvPath).length).toBe(recorded.bytes);
    expect(recorded.filename).toBe("egypt-post-delivery-days.csv");
  });

  it("hashes the committed matrix to the digest the fixture records", () => {
    // The matrix is not read by anything: it is the carrier's own cross-check, kept so a reader can
    // confirm the long form against a second publication of the same figures.
    const recorded = pairs.provenance.files.parcelsMatrix;
    expect(sha256(matrixPath)).toBe(recorded.sha256);
    expect(readFileSync(matrixPath).length).toBe(recorded.bytes);
  });

  it("rebuilds the fixture exactly from the committed CSV", () => {
    // Run in a temporary directory, never in the tree: a case that writes where another case scans
    // from is a flake waiting for a second worker. The script writes its output relative to the
    // working directory, so a copy of the layout is enough.
    const scratch = mkdtempSync(join(tmpdir(), "shipping-fixture-"));
    mkdirSync(join(scratch, "packages/utils/fixtures"), { recursive: true });
    writeFileSync(
      join(scratch, "packages/utils/fixtures/egypt-post-delivery-days.csv"),
      readFileSync(csvPath),
    );
    execFileSync(process.execPath, [join(root, "scripts/build-shipping-pairs.mjs")], {
      cwd: scratch,
      stdio: "pipe",
    });
    const rebuilt = readFileSync(join(scratch, "packages/utils/fixtures/egypt-post-pairs.ts"), "utf8");
    // Byte for byte, header and provenance included: a rebuild that differs anywhere means the
    // committed file was edited by hand, or the script changed without the fixture following.
    expect(rebuilt).toBe(readFileSync(fixturePath, "utf8"));
  });

  it("records where the file came from, not only what it says about itself", () => {
    const provenance = pairs.provenance;
    expect(provenance.sourceUrl).toContain("egyptpost.gov.eg");
    expect(provenance.retrievedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}\+02:00$/);
    // The page serves the tables through a flow rather than at a file URL, so the instructions are
    // part of the provenance: a hash nobody can obtain the file to check is not a check.
    expect(provenance.howToRetrieve).toContain("build-shipping-pairs.mjs");
  });
});
