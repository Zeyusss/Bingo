// Row 3878's door: the specs type-check compiled app modules under `nodenext` while every UI app
// builds them under `bundler`, so a relative dynamic import without an extension
// (`await import('./axiosInstance')` in the two request managers) read as TS2835 in a file a
// branch had only touched - and the check, whose own message says "touched is not caused", redded
// on it. The narrowed program now carries the apps' resolution instead.
//
// The pin: the value the script uses must be the value the apps declare. If an app moves to a
// different module/resolution pair, this reds and someone decides whether the narrowed program
// follows - rather than the constant quietly measuring something no app is built with, which is
// the state this cut found.
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../..");

const readJsonc = (relative: string): any => {
  const raw = fs.readFileSync(path.join(ROOT, relative), "utf8").replace(/^\s*\/\/.*$/gm, "");
  return JSON.parse(raw);
};

// The two apps whose request managers the narrowed program compiles.
const APP_CONFIGS = ["apps/admin-ui/tsconfig.json", "apps/seller-ui/tsconfig.json"];

it("every UI app the narrowed program compiles declares the same resolution", () => {
  for (const relative of APP_CONFIGS) {
    const options = readJsonc(relative).compilerOptions ?? {};
    expect({ relative, module: options.module, moduleResolution: options.moduleResolution }).toEqual({
      relative,
      module: "esnext",
      moduleResolution: "bundler",
    });
  }
});

it("the narrowed program compiles under that same pair", () => {
  const source = fs.readFileSync(path.join(ROOT, "scripts/typecheck-changed-specs.js"), "utf8");
  expect(source).toContain('module: "esnext"');
  expect(source).toContain('moduleResolution: "bundler"');
});

it("the pinned specs config is left alone, so the whole-tree measurement does not move", () => {
  // The change is to the narrowed program only. The pinned config's resolution comes from
  // tsconfig.base.json and stays there: it compiles the same tree with zero errors under either
  // pair, and moving it would change the ratchet's measurement rather than the door.
  const pinned = readJsonc("tests/tsconfig.specs.json").compilerOptions ?? {};
  expect(pinned.module).toBeUndefined();
  expect(pinned.moduleResolution).toBeUndefined();
});
