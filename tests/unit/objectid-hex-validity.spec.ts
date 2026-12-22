// The report used to print "string" for two different kinds of row: a string a reader can turn into
// an id, and a 24-character value the driver throws on. Which one a row was decides whether the
// answer is a repair or a rewrite, and the guard's line is where a person reads it. The row this
// pins: a non-hex value passes the type count as ordinary string debt and says nothing about being
// unparsable, so a green was read as more than it was.
//
// The cases go through the script's own row printer rather than a copy of it, so a change to the
// line that drops the verdict fails here.
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const ROOT = path.join(__dirname, "../..");
const OID = "68a4c1f0b3e2d4a5c6b7d8e9";
// The two notes as prefixes, because one contains the other: "NOT a valid 24-hex literal" contains
// "a valid 24-hex literal", so `toContain("a valid 24-hex literal")` passes on the negative note and
// a lowercase-only test stayed green under it. The leading paren is what makes them disjoint.
const CONVERTIBLE = "(a valid 24-hex literal";
const THROWS = "(NOT a valid 24-hex literal";

const print = (entries: Array<{ row: Record<string, unknown>; column: string; label: string }>) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "objectid-hex-"));
  try {
    const file = path.join(dir, "rows.json");
    fs.writeFileSync(file, JSON.stringify(entries));
    const run = spawnSync(process.execPath, ["scripts/check-objectid-columns.mjs", "--describe-rows", file], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(run.status).toBe(0);
    return run.stdout.trim().split("\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const row = (value: unknown) => ({ row: { _id: { $oid: OID }, orderId: value, status: "open" }, column: "orderId", label: "status" });

describe("a string row says whether a reader can build an id from it", () => {
  it("says a 24-hex string is convertible, which is the row a repair can fix", () => {
    const [line] = print([row(OID)]);
    expect(line).toContain(CONVERTIBLE);
    expect(line).not.toContain(THROWS);
  });

  it("says a 24-character value that is not hex throws in the reader", () => {
    const [line] = print([row("zzzzzzzzzzzzzzzzzzzzzzzz")]);
    expect(line).toContain(THROWS);
    expect(line).toContain("throws instead of missing it");
    expect(line).not.toContain(CONVERTIBLE);
  });

  it("says the same for an order number padded to 24 characters, which is how one gets written", () => {
    const [line] = print([row("ORD-111300000000000000000")]);
    expect(line).toContain(THROWS);
    expect(line).not.toContain(CONVERTIBLE);
  });

  it("counts uppercase hex as valid, because the driver's parser does", () => {
    const [line] = print([row("68A4C1F0B3E2D4A5C6B7D8E9")]);
    // The case that could not see what it pinned: the positive substring is inside the negative
    // note, so a lowercase-only matcher left this green. The prefix is disjoint; the negative
    // assertion is what makes the uppercase row's answer unambiguous.
    expect(line).toContain(CONVERTIBLE);
    expect(line).not.toContain(THROWS);
  });

  it("says nothing about a value that is not a string, where the type itself is the finding", () => {
    const [line] = print([row(42)]);
    expect(line).toContain("orderId 42");
    expect(line).not.toContain(CONVERTIBLE);
    expect(line).not.toContain(THROWS);
  });

  it("keeps printing the row's id and label, so the note is an addition and not a replacement", () => {
    const [line] = print([row("ORD-1113")]);
    expect(line).toContain(OID);
    expect(line).toContain("status open");
  });
});
