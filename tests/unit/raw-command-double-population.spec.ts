// The gate that counts the suites building the raw-command double, and the one thing it must do.
//
// The reviewer's gate for the order-event writer counted those suites by grepping one literal helper
// name. A repair moved four of them onto `versionlessRawCommandDouble` and the count fell from 43
// files to 39 while the gate stayed green - a gate keyed to one name loses the files a later repair
// moves to another, silently and in the direction of passing.
//
// So the case that matters here is the row's own: move a spec from one member of the family to
// another, and the gate has to red. A case that only asserts the snapshot matches the tree would
// prove the snapshot was written, not that the gate notices.
import fs from "node:fs";
import path from "node:path";

// Required rather than imported: the check is a plain `.js` script with no declaration file, and a
// typed import of it is a TS7016 the changed-specs gate reds on. The shape is written here so the
// cases are still checked against something.
type Population = { familyMembersOf: (source: string) => string[]; specsUsing: (input: any) => Record<string, string[]>; diffPopulation: (input: any) => { left: string[]; joined: string[]; moved: string[]; unusedMembers: string[] }; writeRefusal: (env: Record<string, string | undefined>) => string | null; specFiles: () => { path: string; source: string }[]; SNAPSHOT: string; HELPER: string };
const {
  familyMembersOf,
  specsUsing,
  diffPopulation,
  writeRefusal,
  specFiles,
  SNAPSHOT,
  HELPER,
} = require("../../scripts/check-raw-command-double-population.js") as Population;

const ROOT = path.join(__dirname, "..", "..");
const helperSource = () => fs.readFileSync(path.join(ROOT, HELPER), "utf8");
const snapshot = () => JSON.parse(fs.readFileSync(path.join(ROOT, SNAPSHOT), "utf8"));

describe("the family is read from the helper module, not written down", () => {
  it("finds every export whose name ends in RawCommandDouble, in both spellings", () => {
    const members = familyMembersOf(helperSource());
    expect(members).toContain("rawCommandDouble");
    expect(members).toContain("versionlessRawCommandDouble");
  });

  it("leaves the reset helper out, because its name is a different word", () => {
    // `resetRawCommandDoubles` is plural and is not a builder: counting it would put a suite in the
    // population for importing the thing that clears the doubles rather than the thing that makes one.
    expect(familyMembersOf(helperSource())).not.toContain("resetRawCommandDoubles");
  });

  it("does not credit a versionless import to the plain member", () => {
    // The substring collision is how the reviewer's count lost four files: `rawCommandDouble` sits
    // inside `versionlessRawCommandDouble`. Reading the import clause rather than the file body is
    // what keeps the two apart now.
    const files = [
      { path: "tests/unit/a.spec.ts", source: 'import { versionlessRawCommandDouble } from "../helpers/raw-command";' },
      { path: "tests/unit/b.spec.ts", source: 'import { rawCommandDouble } from "../helpers/raw-command";' },
    ];
    const using = specsUsing({ members: ["rawCommandDouble", "versionlessRawCommandDouble"], files });
    expect(using["tests/unit/a.spec.ts"]).toEqual(["versionlessRawCommandDouble"]);
    expect(using["tests/unit/b.spec.ts"]).toEqual(["rawCommandDouble"]);
  });
});

describe("the gate notices a suite leaving the population", () => {
  const recorded = { "tests/unit/a.spec.ts": ["rawCommandDouble"], "tests/unit/b.spec.ts": ["rawCommandDouble"] };
  const members = ["rawCommandDouble", "versionlessRawCommandDouble"];

  it("reds when a spec moves to the other member of the family", () => {
    // The row's own case, and the exact shape of the repair that defeated the reviewer's grep: the
    // file is still covered, it simply names a different helper, and the count shrinks in silence.
    const current = {
      "tests/unit/a.spec.ts": ["versionlessRawCommandDouble"],
      "tests/unit/b.spec.ts": ["rawCommandDouble"],
    };
    const diff = diffPopulation({ recorded, current, members });
    expect(diff.moved).toEqual(["tests/unit/a.spec.ts"]);
    expect(diff.left).toEqual([]);
    expect(diff.moved.length + diff.left.length + diff.unusedMembers.length).toBeGreaterThan(0);
  });

  it("reds when a spec stops using any member at all", () => {
    const current = { "tests/unit/b.spec.ts": ["rawCommandDouble"] };
    const diff = diffPopulation({ recorded, current, members });
    expect(diff.left).toEqual(["tests/unit/a.spec.ts"]);
  });

  it("passes once the move is accepted in the snapshot", () => {
    const current = {
      "tests/unit/a.spec.ts": ["versionlessRawCommandDouble"],
      "tests/unit/b.spec.ts": ["rawCommandDouble"],
    };
    const accepted = { ...current };
    const diff = diffPopulation({ recorded: accepted, current, members });
    expect(diff.left).toEqual([]);
    expect(diff.moved).toEqual([]);
    expect(diff.unusedMembers).toEqual([]);
  });

  it("reds on a file that joins, so it is recorded before it can leave", () => {
    // The first version printed a joining file and did not fail. That was the hole the reviewer
    // found: `left` is read from the snapshot's keys, so a joined file was never recorded and could
    // drop the double the next day with nothing red. Accepting it is one local `--write`.
    const current = { ...recorded, "tests/unit/c.spec.ts": ["rawCommandDouble"] };
    const diff = diffPopulation({ recorded, current, members: ["rawCommandDouble"] });
    expect(diff.joined).toEqual(["tests/unit/c.spec.ts"]);
    expect(diff.joined.length + diff.left.length + diff.moved.length + diff.unusedMembers.length).toBeGreaterThan(0);
  });

  it("reds on a member of the family that no spec imports", () => {
    // An exported helper with no user is the same defect as a helper whose users moved: the family
    // grew and the population did not follow.
    const diff = diffPopulation({
      recorded,
      current: recorded,
      members: ["rawCommandDouble", "orphanRawCommandDouble"],
    });
    expect(diff.unusedMembers).toEqual(["orphanRawCommandDouble"]);
  });
});

describe("a mention is not a use", () => {
  const members = ["rawCommandDouble", "versionlessRawCommandDouble"];

  it("does not count a comment that names the double", () => {
    // The reviewer's probe on the real tree: appending this line to a spec that does not use the
    // double made the first version report it as JOINED with exit 0. A file could then remove the
    // double, keep a sentence about it, and stay in the population for ever.
    const files = [
      { path: "tests/unit/a.spec.ts", source: "// this comment mentions rawCommandDouble but the file does not use it\nconst x = 1;" },
    ];
    expect(specsUsing({ members, files })).toEqual({});
  });

  it("does not count a string that names it", () => {
    const files = [{ path: "tests/unit/a.spec.ts", source: 'const label = "rawCommandDouble";' }];
    expect(specsUsing({ members, files })).toEqual({});
  });

  it("counts a named import, a destructured require and the inline member off the module", () => {
    const files = [
      { path: "tests/unit/a.spec.ts", source: 'import { rawCommandDouble } from "../helpers/raw-command";' },
      { path: "tests/unit/b.spec.ts", source: 'const { versionlessRawCommandDouble } = require("../helpers/raw-command");' },
      {
        path: "tests/unit/c.spec.ts",
        source: 'const options = { $runCommandRaw: require("../helpers/raw-command").rawCommandDouble() };',
      },
    ];
    const using = specsUsing({ members, files });
    expect(using["tests/unit/a.spec.ts"]).toEqual(["rawCommandDouble"]);
    expect(using["tests/unit/b.spec.ts"]).toEqual(["versionlessRawCommandDouble"]);
    expect(using["tests/unit/c.spec.ts"]).toEqual(["rawCommandDouble"]);
  });

  it("does not count a spec that only imports the reset helper", () => {
    const files = [
      { path: "tests/unit/a.spec.ts", source: 'const { resetRawCommandDoubles } = require("../helpers/raw-command");' },
    ];
    expect(specsUsing({ members, files })).toEqual({});
  });

  it("finds a member written as a function or a re-export, not only as a const", () => {
    // The first version matched `export const NAME =` only, so a function-shaped member would have
    // been invisible to the family and to the unused-member check.
    const source = [
      "export function functionRawCommandDouble() { return {}; }",
      "export { local as reexportedRawCommandDouble };",
    ].join("\n");
    const family = familyMembersOf(source);
    expect(family).toContain("functionRawCommandDouble");
    expect(family).toContain("reexportedRawCommandDouble");
  });
});

describe("text that resembles an import is not an import", () => {
  // The CI lane's acceptance list, and the reason it exists: the second version read raw source, so a
  // spec whose import was COMMENTED OUT still satisfied the pattern. It kept the file in the
  // population, and in a recorded file it reported MOVED - a false red that someone accepts with
  // `--write`, after which the snapshot records a use that does not exist. Three faces: keeps, adds
  // and moves. Every case below is run in both directions, a false clean and a false red.
  const members = ["rawCommandDouble", "versionlessRawCommandDouble"];
  const usingOf = (files: { path: string; source: string }[]) => specsUsing({ members, files });
  const IMPORT = 'import { rawCommandDouble } from "../helpers/raw-command";';
  const CALL = "const d = rawCommandDouble();";
  const INLINE = 'const d = require("../helpers/raw-command").rawCommandDouble();';

  it("does not count a commented-out import, and does not move a recorded file", () => {
    const onlyComment = usingOf([
      { path: "tests/unit/x.spec.ts", source: `// ${IMPORT}\n// ${CALL}\n` },
    ]);
    expect(onlyComment["tests/unit/x.spec.ts"]).toBeUndefined();

    // The false-red face: a recorded file that comments its import out has LEFT, not MOVED.
    const recorded = { "tests/unit/x.spec.ts": ["rawCommandDouble"] };
    const current = usingOf([{ path: "tests/unit/x.spec.ts", source: `// ${IMPORT}\n` }]);
    expect(diffPopulation({ recorded, current, members }).left).toEqual(["tests/unit/x.spec.ts"]);
    expect(diffPopulation({ recorded, current, members }).moved).toEqual([]);
  });

  it("does not count a string that carries the inline require", () => {
    const onlyString = usingOf([
      { path: "tests/unit/x.spec.ts", source: `const note = '${INLINE}';\n` },
    ]);
    expect(onlyString["tests/unit/x.spec.ts"]).toBeUndefined();

    const recorded = { "tests/unit/x.spec.ts": ["rawCommandDouble"] };
    const current = usingOf([
      { path: "tests/unit/x.spec.ts", source: `${IMPORT}\nconst note = '${INLINE}';\n${CALL}\n` },
    ]);
    expect(diffPopulation({ recorded, current, members }).moved).toEqual([]);
  });

  it("does not count a template literal that carries the import", () => {
    const onlyTemplate = usingOf([
      { path: "tests/unit/x.spec.ts", source: "const note = `" + IMPORT + "`;\n" },
    ]);
    expect(onlyTemplate["tests/unit/x.spec.ts"]).toBeUndefined();
  });

  it("does not count a type-only import, which cannot build a double", () => {
    const typeOnly = usingOf([
      { path: "tests/unit/x.spec.ts", source: 'import type { rawCommandDouble } from "../helpers/raw-command";\n' },
    ]);
    expect(typeOnly["tests/unit/x.spec.ts"]).toBeUndefined();

    const inlineTypeOnly = usingOf([
      {
        path: "tests/unit/x.spec.ts",
        source: 'import { type rawCommandDouble } from "../helpers/raw-command";\n',
      },
    ]);
    expect(inlineTypeOnly["tests/unit/x.spec.ts"]).toBeUndefined();
  });

  it("does not count a re-export, which names the member without importing it", () => {
    const reExport = usingOf([
      { path: "tests/unit/x.spec.ts", source: 'export { rawCommandDouble } from "../helpers/raw-command";\n' },
    ]);
    expect(reExport["tests/unit/x.spec.ts"]).toBeUndefined();
  });

  it("counts a dynamic import, which can build a double, and keeps a recorded file's members", () => {
    const dynamic = usingOf([
      {
        path: "tests/unit/x.spec.ts",
        source: 'const { rawCommandDouble } = await import("../helpers/raw-command");\n',
      },
    ]);
    expect(dynamic["tests/unit/x.spec.ts"]).toEqual(["rawCommandDouble"]);

    const recorded = { "tests/unit/x.spec.ts": ["rawCommandDouble"] };
    const current = dynamic;
    expect(diffPopulation({ recorded, current, members }).moved).toEqual([]);
  });

  it("counts the member read off a paren-awaited import, which the header claims and v3 missed", () => {
    // `(await import(...)).rawCommandDouble`: the wrapper climb had already passed the
    // ParenthesizedExpression, so the branch that reads a member off the module found a paren and
    // recorded nothing - a spelling the comment advertised and no case measured.
    const parenAwaited = usingOf([
      { path: "tests/unit/x.spec.ts", source: 'const d = (await import("../helpers/raw-command")).rawCommandDouble();' },
    ]);
    expect(parenAwaited["tests/unit/x.spec.ts"]).toEqual(["rawCommandDouble"]);
  });

  it("counts the member read off a .then callback, and only inside that callback", () => {
    const then = usingOf([
      {
        path: "tests/unit/x.spec.ts",
        source: 'await import("../helpers/raw-command").then((m) => m.rawCommandDouble());',
      },
    ]);
    expect(then["tests/unit/x.spec.ts"]).toEqual(["rawCommandDouble"]);

    // The parameter is a module for the length of the callback, not for the file: the same read
    // outside it belongs to some other `m` and must not join a file to the population.
    const outside = usingOf([
      {
        path: "tests/unit/x.spec.ts",
        source:
          'await import("../helpers/raw-command").then((m) => m.resetRawCommandDoubles());\n' +
          'const other = { m: { rawCommandDouble: 1 } };\nconst d = other.m.rawCommandDouble;\n',
      },
    ]);
    expect(outside["tests/unit/x.spec.ts"]).toBeUndefined();
  });

  it("counts a member reached through jest.requireMock, and only from the helper module", () => {
    // `jest.requireMock` is the standard way to reach a mocked module in this suite, so a spec written
    // that way would be invisible from the day it was written. The plain named import is the control:
    // it shows the walk sees the file at all, so a miss here is the shape and not the fixture.
    const throughMock = usingOf([
      {
        path: "tests/unit/x.spec.ts",
        source:
          'import { rawCommandDouble } from "../helpers/raw-command";\n' +
          'const { rawCommandDouble: mocked } = jest.requireMock("../helpers/raw-command");\n' +
          'const inline = jest.requireMock("../helpers/raw-command").rawCommandDouble;\n',
      },
    ]);
    expect(throughMock["tests/unit/x.spec.ts"]).toEqual(["rawCommandDouble"]);

    const otherModule = usingOf([
      {
        path: "tests/unit/x.spec.ts",
        source: 'const { rawCommandDouble } = jest.requireMock("../helpers/somewhere-else");\n',
      },
    ]);
    expect(otherModule["tests/unit/x.spec.ts"]).toBeUndefined();
  });

  it("counts a member destructured off a module that was bound first", () => {
    // `const helper = require("..."); const { rawCommandDouble } = helper;` - the module is bound to a
    // name and destructured in a second statement, so a walk that looks only for `helper.member`
    // reads the file as clean.
    const offBinding = usingOf([
      {
        path: "tests/unit/x.spec.ts",
        source:
          'import { rawCommandDouble } from "../helpers/raw-command";\n' +
          'const helper = require("../helpers/raw-command");\n' +
          'const { rawCommandDouble: fromHelper } = helper;\n' +
          'const read = helper.rawCommandDouble;\n',
      },
    ]);
    expect(offBinding["tests/unit/x.spec.ts"]).toEqual(["rawCommandDouble"]);

    const otherBinding = usingOf([
      {
        path: "tests/unit/x.spec.ts",
        source:
          'const other = require("../helpers/somewhere-else");\n' +
          'const { rawCommandDouble } = other;\n',
      },
    ]);
    expect(otherBinding["tests/unit/x.spec.ts"]).toBeUndefined();
  });

  it("leaves out a file that holds the module and reads a different member", () => {
    // The negative half of the binding fix, and the half that is easy to get wrong: widening the
    // binding set must not record a file as using the double because it holds the module. A false red
    // on the snapshot is the poisoned-record direction - someone accepts it with `--write` and the
    // record then claims a use that does not exist.
    const heldReadOther = usingOf([
      {
        path: "tests/unit/x.spec.ts",
        source:
          'const helper = require("../helpers/raw-command");\n' +
          'helper.resetRawCommandDoubles();\n' +
          'const { resetRawCommandDoubles } = helper;\n',
      },
    ]);
    expect(heldReadOther["tests/unit/x.spec.ts"]).toBeUndefined();
  });

  it("leaves out a file that holds the module through jest.requireMock and reads a different member", () => {
    const mockReadOther = usingOf([
      {
        path: "tests/unit/x.spec.ts",
        source:
          'const mock = jest.requireMock("../helpers/raw-command");\n' +
          'mock.resetRawCommandDoubles();\n',
      },
    ]);
    expect(mockReadOther["tests/unit/x.spec.ts"]).toBeUndefined();
  });

  it("leaves out a .then callback that reads a member outside the family", () => {
    // The generalised negative half of the `.then` fix: the callback binds the module, so a read of
    // something else through it is still not a use of the double. A reader that counted the binding
    // as a use would red on the snapshot, and a false red accepted with `--write` is the face of the
    // v2 defect that outlives the bug.
    const thenOther = usingOf([
      {
        path: "tests/unit/x.spec.ts",
        source: 'import("../helpers/raw-command").then((m) => m.resetRawCommandDoubles());\n',
      },
    ]);
    expect(thenOther["tests/unit/x.spec.ts"]).toBeUndefined();
  });

  it("reads a .tsx spec, so a suite written in tsx does not leave the population in silence", () => {
    const tsx = usingOf([
      {
        path: "tests/unit/x.spec.tsx",
        source: `${IMPORT}\nconst view = <div>{String(rawCommandDouble())}</div>;\n`,
      },
    ]);
    expect(tsx["tests/unit/x.spec.tsx"]).toEqual(["rawCommandDouble"]);
  });

  it("refuses to measure a file that does not parse, rather than dropping it", () => {
    // A syntax error in one spec must be exit 2, not a population quietly one file smaller.
    expect(() =>
      usingOf([{ path: "tests/unit/broken.spec.ts", source: 'import { rawCommandDouble } from "../helpers/raw-command\n' }]),
    ).toThrow(/did not parse/);
  });
});

describe("the snapshot cannot be regenerated inside CI", () => {
  it("refuses --write when any CI variable is set", () => {
    for (const name of ["CI", "GITHUB_ACTIONS", "CONTINUOUS_INTEGRATION"]) {
      expect(writeRefusal({ [name]: "true" })).toContain("refused");
    }
  });

  it("allows --write on a machine with no CI variable, and treats a false one as unset", () => {
    expect(writeRefusal({})).toBeNull();
    expect(writeRefusal({ CI: "false" })).toBeNull();
  });
});

describe("the tree as it stands", () => {
  it("has no finding: every member is imported and every recorded file still uses one", () => {
    // This is the gate running inside the unit suite, which is how it runs in CI without a workflow
    // change. If a spec moves to a new helper and the snapshot is not updated, this case reds.
    const members = familyMembersOf(helperSource());
    const current = specsUsing({ members, files: specFiles() });
    const recorded = snapshot().files;
    const diff = diffPopulation({ recorded, current, members });
    expect(diff.left).toEqual([]);
    expect(diff.moved).toEqual([]);
    expect(diff.unusedMembers).toEqual([]);
  });
});
