// The second half of scripts/check-z-ladder.js: a numeric z anywhere in the tree is a finding unless
// scripts/z-literal-allow-list.json names it with a reason.
//
// The overlay half of that script catches a surface that stacks by a number. This half catches the
// number itself, wherever it is - which is what the row asked for after a surface was missed by the
// same-name case: a scan that reds when a literal appears, rather than one that reads what is
// already there.
//
// The case drives the scan's own functions on source text rather than on a copy of the tree, so each
// way the rule can fail is a line in the spec rather than a claim in the body.
const { collectLiterals, compareAllow, scanLiterals } = require("../../scripts/check-z-ladder.js");
const ALLOW = require("../../scripts/z-literal-allow-list.json");

const findingsFor = (sources: { rel: string; text: string }[], allow: Record<string, { count: number }> = {}) => {
  const { findings, stale } = compareAllow(collectLiterals(sources), allow);
  return { findings, stale };
};

describe("the numeric z scan", () => {
  it("finds nothing in the tree it was written for, and reports how many sites it read", () => {
    const { findings, stale, literals } = scanLiterals();
    expect(findings).toEqual([]);
    expect(stale).toEqual([]);
    // The count is the instrument: a scan that stopped reading the tree would report no findings and
    // no sites, which is why the number is asserted rather than only the silence.
    expect(literals).toBe(Object.keys(ALLOW).length);
    expect(literals).toBe(9);
  });

  it("counts every literal on a line, so a tenth one beside an allowed one is a finding", () => {
    // The collector used `line.match(...)`, which takes the first match only, so a second literal
    // written beside an allowed one on the same line was never recorded and the check printed clean.
    const text = '<div className="z-[5] z-[90]" />';
    const { findings } = findingsFor([{ rel: "apps/x/a.tsx", text }], { "apps/x/a.tsx|z-[5]": { count: 1 } });
    expect(findings.map((f: { literal: string }) => f.literal)).toEqual(["z-[90]"]);
  });

  it("reads a signed z, which stacks below the page as surely as an unsigned one", () => {
    const text = ['<div className="z-[-1]" />', "<i style={{ zIndex: -1 }} />"].join("\n");
    const { findings } = findingsFor([{ rel: "apps/x/a.tsx", text }]);
    expect(findings.map((f: { literal: string }) => f.literal).sort()).toEqual(["z-[-1]", "zIndex: -1"]);
  });

  it("reds on a literal the allow-list does not name", () => {
    const { findings } = findingsFor([{ rel: "apps/x/page.tsx", text: '<div className="z-[70]" />' }]);
    expect(findings.map((f: { file: string; literal: string }) => `${f.file} ${f.literal}`)).toEqual([
      "apps/x/page.tsx z-[70]",
    ]);
  });

  it("reds on a numeric zIndex, and on a second copy of an allowed site", () => {
    const text = ["<div style={{ zIndex: 99 }} />", '<i className="z-[5]" />', '<b className="z-[5]" />'].join("\n");
    const { findings } = findingsFor([{ rel: "apps/x/a.tsx", text }], { "apps/x/a.tsx|z-[5]": { count: 1 } });
    expect(findings.map((f: { literal: string; allowed: number }) => `${f.literal} allowed ${f.allowed}`)).toEqual([
      "zIndex: 99 allowed 0",
      "z-[5] allowed 1",
    ]);
  });

  it("reds on an exception that is no longer in the tree", () => {
    const { findings, stale } = findingsFor([], { "apps/gone/page.tsx|z-[5]": { count: 1 } });
    expect(findings).toEqual([]);
    expect(stale.map((s: { key: string }) => s.key)).toEqual(["apps/gone/page.tsx|z-[5]"]);
  });

  it("skips comments, because the ladder's own header quotes the numbers it replaced", () => {
    const text = ["// z-[9999] and zIndex: 9999 in a comment", "/* z-[50] */", '<div className="p-4" />'].join("\n");
    const { findings } = findingsFor([{ rel: "apps/x/a.tsx", text }]);
    expect(findings).toEqual([]);
  });

  it("leaves Tailwind's own scale alone: z-10 and z-50 are the utility steps, not the arbitrary form", () => {
    const text = '<div className="z-10 z-50 z-0" />';
    const { findings } = findingsFor([{ rel: "apps/x/a.tsx", text }]);
    expect(findings).toEqual([]);
  });

  it("gives every exception a reason long enough to be one", () => {
    for (const [key, entry] of Object.entries(ALLOW) as [string, { count: number; reason: string }][]) {
      expect(entry.count).toBe(1);
      expect(typeof entry.reason).toBe("string");
      expect(entry.reason.length).toBeGreaterThan(80);
      expect(key.includes("|")).toBe(true);
    }
  });
});
