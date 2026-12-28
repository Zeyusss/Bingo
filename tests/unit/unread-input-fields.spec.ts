// The walk that finds a declared-but-unread field on a money path, and the two halves of its close
// condition. The first half is the case the row came from: #1988 removed `amountRefundedMinor` from
// `raiseRefundedMinorToTotal`'s input because nothing had read it since #1947, and a field put back on
// that shape must be named. The second half is the tree as it stands, which must be clean.
//
// The fixtures are source text rather than files on disk so each case states the shape it is about: a
// walk tested only against the real tree cannot show that it would ever have caught the field it exists
// for.
const { scanSource, entryKey, declaredFor, driftedFor, coveredBy } = require("../../scripts/lib/unread-input-fields");

const scan = (text: string) => scanSource("fixture.ts", text);

describe("an inline input field nothing reads", () => {
  it("names amountRefundedMinor when it is put back on the raise's input", () => {
    // The shape #1988 found: both call sites filled it and nothing read it.
    const { unread } = scan(`
      export const raiseRefundedMinorToTotal = async (input: {
        tx: any;
        orderId: string;
        totalMinor: number;
        amountRefundedMinor?: number;
      }): Promise<{ ok: boolean }> => {
        const { tx, orderId, totalMinor } = input;
        return { ok: totalMinor > 0 };
      };
    `);
    expect(unread).toHaveLength(1);
    expect(unread[0].properties).toEqual(["amountRefundedMinor"]);
  });

  it("passes a field read through a destructure of the whole input", () => {
    const { unread } = scan(`
      export const f = (input: { a: number; b: number }) => {
        const { a, b } = input;
        return a + b;
      };
    `);
    expect(unread).toEqual([]);
  });

  it("passes a field read through a property access, an index, or a spread", () => {
    expect(scan(`export const f = (input: { a: number; b: number }) => input.a + input.b;`).unread).toEqual([]);
    expect(scan(`export const f = (input: { a: number; b: number }) => input["a"] + input["b"];`).unread).toEqual([]);
    expect(scan(`export const f = (input: { a: number; b: number }) => g({ ...input });`).unread).toEqual([]);
  });

  it("refuses rather than passes when the input is handed whole to a call", () => {
    // "I could not look" is not "I found nothing": the callee's body is outside this walk, so a field
    // read only in there would be reported as unread by a walk that guessed.
    const { unread, unclassified } = scan(`
      export const f = (input: { a: number; b: number }) => g(input);
    `);
    expect(unread).toEqual([]);
    expect(unclassified).toHaveLength(1);
    expect(unclassified[0].parameter).toBe("input");
  });

  it("names a field that is only named in the type and never touched at all", () => {
    const { unread } = scan(`
      export const f = (input: { a: number; b?: string | null }) => input.a * 2;
    `);
    expect(unread[0].properties).toEqual(["b"]);
  });
});

describe("the tree as it stands", () => {
  it("has no undeclared unread field and no undeclared refusal", () => {
    // The other half of the close condition: the walk runs clean on the tree, with every known-unread
    // field and every parameter it cannot follow declared in the allow list with its reason. A new one
    // makes this red, which is the whole point of shipping the walk rather than the list.
    const fs = require("fs");
    const path = require("path");
    const roots = ["apps/order-service/src", "packages/utils"];
    const allow = JSON.parse(fs.readFileSync("scripts/unread-input-fields.allow.json", "utf8"));
    const declared = (kind: string, finding: any) => !!declaredFor(allow, kind, finding);
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, out);
          continue;
        }
        if (!entry.name.endsWith(".ts") || entry.name.endsWith(".d.ts") || entry.name.includes(".spec.")) continue;
        out.push(full);
      }
      return out;
    };
    const undeclared: string[] = [];
    for (const root of roots) {
      for (const file of walk(root)) {
        const result = scanSource(file, fs.readFileSync(file, "utf8"));
        for (const finding of result.unread) {
          if (!declared("unread", finding)) {
            undeclared.push(`${finding.file}:${finding.line} ${finding.parameter} -> ${finding.properties.join(",")}`);
          }
        }
        for (const finding of result.unclassified) {
          if (!declared("unclassified", finding)) {
            undeclared.push(`${finding.file}:${finding.line} ${finding.parameter} (unfollowed)`);
          }
        }
      }
    }
    expect(undeclared).toEqual([]);
  });
});

describe("the shapes a reviewer drove, each pinned", () => {
  it("passes a property read through a cast, a parenthesis or a non-null assertion", () => {
    // `(input as any).field` is how this tree reads a loosely typed input in several places, so a walk
    // that did not unwrap it would red on correct code - and a check that reds on correct code teaches
    // people to ignore it.
    expect(scan(`export const f = (input: { a: number; b: number }) => (input as any).a + (input as any).b;`).unread).toEqual([]);
    expect(scan(`export const f = (input: { a: number; b: number }) => (input).a + (input).b;`).unread).toEqual([]);
    expect(scan(`export const f = (input: { a: number; b: number }) => input!.a + input!.b;`).unread).toEqual([]);
  });

  it("refuses a rest element in a destructure instead of inventing a property named rest", () => {
    const { unread, unclassified } = scan(`
      export const f = (input: { a: number; b: number }) => {
        const { ...rest } = input;
        return rest;
      };
    `);
    expect(unread).toEqual([]);
    expect(unclassified).toHaveLength(1);
  });

  it("refuses an index access whose key is a variable, and reads one whose key is a literal", () => {
    expect(scan(`export const f = (input: { a: number }) => { const k: any = "a"; return (input as any)[k]; };`).unclassified).toHaveLength(1);
    expect(scan(`export const f = (input: { a: number; b: number }) => (input as any)["a"] + input["b"];`).unread).toEqual([]);
  });

  it("keeps a declared entry matching after a line is inserted above it", () => {
    // The allow list is keyed by file, function, parameter and shape, never by line: a line-keyed list
    // silently un-declares every entry below an insertion, which is a defect this tree already carries
    // on the csrf list.
    const before = scan(`
      export const f = (input: { a: number; b: number }) => input.a;
    `);
    const after = scan(`

      export const f = (input: { a: number; b: number }) => input.a;
    `);
    const allow = { unread: [{ ...before.unread[0], count: 1, reason: "declared for this case" }] };
    expect(entryKey(before.unread[0])).toBe(entryKey(after.unread[0]));
    expect(declaredFor(allow, "unread", after.unread[0])).toBeTruthy();
  });

  it("measures something on the real tree, so a clean run cannot mean it looked at nothing", () => {
    const fs = require("fs");
    const path = require("path");
    let files = 0;
    let parameters = 0;
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.name.endsWith(".ts") || entry.name.endsWith(".d.ts") || entry.name.includes(".spec.")) continue;
        files += 1;
        parameters += scanSource(full, fs.readFileSync(full, "utf8")).parametersSeen;
      }
    };
    walk("apps/order-service/src");
    walk("packages/utils");
    expect(files).toBeGreaterThan(100);
    expect(parameters).toBeGreaterThan(100);
  });
});

describe("a walk that measured nothing", () => {
  it("exits 2 rather than reporting a clean tree when its roots hold no file", () => {
    // The count-guard lesson: a gate that passes when it saw nothing reports green over the thing it
    // exists to find. The roots are overridden here so the refusal is driven, not described.
    const { spawnSync } = require("child_process");
    const fs = require("fs");
    const os = require("os");
    const path = require("path");
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "unread-empty-"));
    const run = spawnSync("node", ["scripts/check-unread-input-fields.js", "--roots", empty], {
      encoding: "utf8",
    });
    expect(run.status).toBe(2);
    expect(run.stdout).toMatch(/examined no inline input/);
  });

  it("exits 2 rather than a stack trace when a root cannot be read", () => {
    const { spawnSync } = require("child_process");
    const run = spawnSync("node", ["scripts/check-unread-input-fields.js", "--roots", "apps/does-not-exist"], {
      encoding: "utf8",
    });
    expect(run.status).toBe(2);
    expect(run.stdout).toMatch(/refused - cannot read/);
  });
});

describe("the ground a run walked", () => {
  it("names the roots and the allow list it used, and the line moves with them", () => {
    // `--roots` and `--allow` let a run walk a tree and a declaration that are not the repository's,
    // and until this line a run reported counts without saying which tree or which allow list they
    // counted. Two different pairs, so a hard-coded line fails this rather than passing it.
    const { spawnSync } = require("child_process");
    const fs = require("fs");
    const os = require("os");
    const path = require("path");
    const pair = (name: string) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `unread-walked-${name}-`));
      const roots = path.join(dir, "roots");
      fs.mkdirSync(roots);
      const allow = path.join(dir, "allow.json");
      fs.writeFileSync(allow, JSON.stringify({ unread: [], unclassified: [] }));
      return { roots, allow };
    };
    const walked = (roots: string, allow: string) =>
      spawnSync("node", ["scripts/check-unread-input-fields.js", "--roots", roots, "--allow", allow], { encoding: "utf8" });

    const first = pair("a");
    const second = pair("b");
    // The two roots differ in what the walk counts: one holds a file, the other holds none. Both
    // runs refuse - a walk that examined no inline input is not a clean tree - and the counts beside
    // the names are what tie each name to the tree it was counted in: a run that printed one root
    // and walked the other would report the other's file count under this one's name.
    fs.writeFileSync(path.join(first.roots, "probe.ts"), "export const one = 1;\n");
    const one = walked(first.roots, first.allow);
    expect(one.status).toBe(2);
    expect(one.stdout).toContain(`walked ${first.roots}; allow ${first.allow}`);
    expect(one.stdout).toContain("1 file(s), 0 inline input(s) examined");
    expect(one.stdout).not.toContain(second.roots);

    const two = walked(second.roots, second.allow);
    expect(two.stdout).toContain(`walked ${second.roots}; allow ${second.allow}`);
    expect(two.stdout).toContain("0 file(s), 0 inline input(s) examined");
    expect(two.stdout).not.toContain(first.roots);
  });
});

describe("the count an entry declares", () => {
  it("declares a finding only when the count it carries is the count the walk found", () => {
    const { unread } = scan(`
      export const f = (input: { a: number; b: number; c: number }) => input.a;
    `);
    const finding = unread[0];
    expect(coveredBy(finding)).toBe(2);
    // An entry written for one property does not declare a finding that names two.
    const short = { unread: [{ ...finding, count: 1, reason: "written before the second property arrived" }] };
    expect(declaredFor(short, "unread", finding)).toBeNull();
    expect(driftedFor(short, "unread", finding)).toBeTruthy();
    // The same entry, its count brought up to what the walk found, declares it.
    const right = { unread: [{ ...finding, count: 2, reason: "both properties are known-unread" }] };
    expect(declaredFor(right, "unread", finding)).toBeTruthy();
    expect(driftedFor(right, "unread", finding)).toBeNull();
  });

  it("refuses a declared entry whose count drifted, rather than passing it quietly", () => {
    // This is the shape the whole row is about one level up: a declared count that nothing compares is
    // a comment claiming a protection the code does not have.
    const { spawnSync } = require("child_process");
    const fs = require("fs");
    const os = require("os");
    const path = require("path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unread-drift-"));
    fs.writeFileSync(
      path.join(dir, "fixture.ts"),
      "export const f = (input: { a: number; b: number }) => input.a;\n",
    );
    const allow = JSON.parse(fs.readFileSync("scripts/unread-input-fields.allow.json", "utf8"));
    const drifted = {
      ...allow,
      unread: [
        ...allow.unread,
        { file: path.join(dir, "fixture.ts"), fn: "f", parameter: "input", properties: ["b"], count: 2, reason: "drift case" },
      ],
    };
    const allowPath = path.join(dir, "allow.json");
    fs.writeFileSync(allowPath, JSON.stringify(drifted));
    const run = spawnSync("node", ["scripts/check-unread-input-fields.js", "--roots", dir, "--allow", allowPath], {
      encoding: "utf8",
    });
    expect(run.status).toBe(3);
    expect(run.stdout).toMatch(/declared entry covers 2/);
  });
});

describe("a config that cannot be read", () => {
  it("exits 2 with a refusal line rather than crashing into exit 1", () => {
    // Outside the try, a broken allow file was an uncaught parse error and a stack trace, and the shell
    // read that as exit 1 - which this script defines as "a field is declared and never read". A config
    // that cannot be parsed is the walk failing to look, and it says so.
    const { spawnSync } = require("child_process");
    const fs = require("fs");
    const os = require("os");
    const path = require("path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unread-bad-allow-"));
    const broken = path.join(dir, "allow.json");
    fs.writeFileSync(broken, "not json");
    const run = spawnSync("node", ["scripts/check-unread-input-fields.js", "--allow", broken], {
      encoding: "utf8",
    });
    expect(run.status).toBe(2);
    expect(run.stdout).toMatch(/refused - cannot read the allow list/);
    expect(run.stdout).toMatch(/^::error::unread input fields: refused/m);
    expect(run.stderr).not.toMatch(/at Object/);
  });
});

describe("the annotation a finding carries", () => {
  it("names the kind, the file and the line, so a red step says which work it is", () => {
    const { spawnSync } = require("child_process");
    const fs = require("fs");
    const os = require("os");
    const path = require("path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unread-annotate-"));
    fs.writeFileSync(path.join(dir, "fixture.ts"), "export const f = (input: { a: number; b: number }) => input.a;\n");
    const allow = path.join(dir, "allow.json");
    fs.writeFileSync(allow, JSON.stringify({ unread: [], unclassified: [] }));
    const run = spawnSync("node", ["scripts/check-unread-input-fields.js", "--roots", dir, "--allow", allow], {
      encoding: "utf8",
    });
    expect(run.status).toBe(1);
    expect(run.stdout).toMatch(/^::error file=.*fixture\.ts,line=\d+::unread: f\(input\) never reads b$/m);
  });
});

describe("an allow file that cannot be read", () => {
  const runWith = (dir: string, allowPath: string) => {
    const { spawnSync } = require("child_process");
    return spawnSync("node", ["scripts/check-unread-input-fields.js", "--roots", dir, "--allow", allowPath], {
      encoding: "utf8",
    });
  };

  it("exits 2 when the allow file is an array rather than the two lists", () => {
    const fs = require("fs");
    const os = require("os");
    const path = require("path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unread-array-allow-"));
    fs.writeFileSync(path.join(dir, "fixture.ts"), "export const f = (input: { a: number }) => input.a;\n");
    const allow = path.join(dir, "allow.json");
    fs.writeFileSync(allow, "[]");
    const run = runWith(dir, allow);
    // Valid JSON, wrong shape: it used to read as "nothing is declared" and exit 1 over every field.
    expect(run.status).toBe(2);
    expect(run.stdout).toMatch(/not an object with unread and unclassified arrays/);
  });

  it("exits 2 when the allow file is missing, rather than treating it as an empty declaration", () => {
    const fs = require("fs");
    const os = require("os");
    const path = require("path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unread-no-allow-"));
    fs.writeFileSync(path.join(dir, "fixture.ts"), "export const f = (input: { a: number }) => input.a;\n");
    const run = runWith(dir, path.join(dir, "absent.json"));
    expect(run.status).toBe(2);
    expect(run.stdout).toMatch(/does not exist, so nothing is declared/);
  });
});

describe("an annotation cannot be forged", () => {
  const annotationLines = (stdout: string) => stdout.split("\n").filter((line) => line.startsWith("::error"));

  it("emits one annotation for a path whose name contains a newline and a workflow command", () => {
    // The runner reads a line beginning "::error::" as a command. A file named with a line break used to
    // end our annotation early and leave the rest as a command of its own - forged, and believed.
    const fs = require("fs");
    const os = require("os");
    const path = require("path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unread-forge-"));
    const evil = path.join(dir, "forged\n::error::forged-by-filename.ts");
    fs.writeFileSync(evil, "export const f = (input: { a: number; b: number }) => input.a;\n");
    const allow = path.join(dir, "allow.json");
    fs.writeFileSync(allow, JSON.stringify({ unread: [], unclassified: [] }));
    const { spawnSync } = require("child_process");
    const run = spawnSync("node", ["scripts/check-unread-input-fields.js", "--roots", dir, "--allow", allow], {
      encoding: "utf8",
    });
    const lines = annotationLines(run.stdout);
    expect(lines.length).toBe(1);
    expect(lines[0]).toMatch(/^::error::unread input fields: refused - a finding's path or property contains a line break/);
    expect(run.status).toBe(3);
  });

  it("refuses a property name that contains the same, and still emits one annotation", () => {
    const fs = require("fs");
    const os = require("os");
    const path = require("path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unread-forge-prop-"));
    fs.writeFileSync(
      path.join(dir, "fixture.ts"),
      'export const f = (input: { "forged\\n::error::forged": number; a: number }) => input.a;\n',
    );
    const allow = path.join(dir, "allow.json");
    fs.writeFileSync(allow, JSON.stringify({ unread: [], unclassified: [] }));
    const { spawnSync } = require("child_process");
    const run = spawnSync("node", ["scripts/check-unread-input-fields.js", "--roots", dir, "--allow", allow], {
      encoding: "utf8",
    });
    const lines = annotationLines(run.stdout);
    expect(lines.length).toBe(1);
    expect(lines[0]).toMatch(/^::error::unread input fields: refused/);
  });
});

describe("an allow list whose elements are the wrong shape", () => {
  const runWithAllow = (allowBody: string) => {
    const fs = require("fs");
    const os = require("os");
    const path = require("path");
    const { spawnSync } = require("child_process");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unread-bad-element-"));
    fs.writeFileSync(path.join(dir, "fixture.ts"), "export const f = (input: { a: number }) => input.a;\n");
    const allow = path.join(dir, "allow.json");
    fs.writeFileSync(allow, allowBody);
    return spawnSync("node", ["scripts/check-unread-input-fields.js", "--roots", dir, "--allow", allow], {
      encoding: "utf8",
    });
  };

  it("exits 2 when a list holds strings rather than entries", () => {
    // The right keys with the wrong elements behave as a list that declares nothing, and then every
    // declared field is reported as a new finding: a red run that says the tree is wrong when the config
    // is. This is the top-level confusion one level down.
    const run = runWithAllow('{"unread":["x"],"unclassified":[]}');
    expect(run.status).toBe(2);
    expect(run.stdout).toMatch(/has a bad unread\[0\]/);
  });

  it("exits 2 when an entry is an object with the wrong field types, naming the element", () => {
    const run = runWithAllow('{"unread":[{"file":1}],"unclassified":[]}');
    expect(run.status).toBe(2);
    expect(run.stdout).toMatch(/has a bad unread\[0\]: an entry needs string file, fn and parameter/);
  });
});

describe("a refusal message that carries a path", () => {
  it("escapes a root containing a newline and a workflow command, and forges nothing", () => {
    // The catch prints a message that can carry the root the command named, so a crafted root could
    // forge a command there. Escaping is what keeps that line one line.
    const { spawnSync } = require("child_process");
    const run = spawnSync("node", ["scripts/check-unread-input-fields.js", "--roots", "apps\n::error::forged-root"], {
      encoding: "utf8",
    });
    const annotations = run.stdout.split("\n").filter((line: string) => line.startsWith("::error"));
    expect(run.status).toBe(2);
    expect(annotations.length).toBe(1);
    expect(annotations[0]).toMatch(/^::error::unread input fields: refused - cannot read apps%0A::error::forged-root/);
  });
});
