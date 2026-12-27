#!/usr/bin/env node
// Every overlay reads a rung of the ladder, and a new hardcoded number inside one is a finding.
//
// The ladder in packages/utils/layers.ts is worth nothing if the next overlay is written with
// `z-50` in its class string: the surface stacks by a number somebody typed, and two surfaces that
// must be ordered against each other are ordered by whichever number was typed later. The migration
// that put eleven of them on rungs was done by hand, and this is the half that stops it un-finishing.
//
// What counts as an overlay: a class string carrying `fixed inset-0`, which is the shape every
// full-viewport surface in this tree uses - a modal, a drawer, a sheet, a scrim. Inside one of those
// a numeric z is a finding. Outside one it is not this check's business: a badge, a dropdown, a
// decorative wash and a hover tooltip all live inside their own stacking context, and the row that
// asked for this check put them out of scope by name.
//
// Comments are skipped. layers.ts's own header quotes the numbers it replaced, and a scan that reds
// on its own documentation is a scan someone disables.
//
//     node scripts/check-z-ladder.js [--json]
//
// Exit: 1 on any finding, 0 when every overlay reads a rung.
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const SELF = "scripts/check-z-ladder.js";
const ROOTS = ["apps", "packages"];
const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "build", "coverage", ".git"]);
const LADDER = "packages/utils/layers.ts";
const EXT = new Set([".tsx", ".ts", ".jsx", ".js"]);

const OVERLAY = /fixed\s+inset-0/;
const NUMERIC_CLASS = /\bz-\[?\d+\]?\b/;
const NUMERIC_STYLE = /\bzIndex:\s*\d+/;

const walk = (dir, out) => {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, out);
    } else if (EXT.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
};

const isComment = (line) => {
  const t = line.trim();
  return t.startsWith("//") || t.startsWith("*") || t.startsWith("/*");
};

const scan = () => {
  const files = [];
  for (const root of ROOTS) walk(path.join(ROOT, root), files);
  const findings = [];
  let overlays = 0;
  for (const file of files.sort()) {
    const rel = path.relative(ROOT, file).split(path.sep).join("/");
    if (rel === LADDER) continue;
    const lines = fs.readFileSync(file, "utf8").split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (isComment(line) || !OVERLAY.test(line)) continue;
      overlays += 1;
      if (NUMERIC_CLASS.test(line) || NUMERIC_STYLE.test(line)) {
        findings.push({ file: rel, line: index + 1, text: line.trim() });
      }
    }
  }
  return { findings, overlays };
};

const main = () => {
  const json = process.argv.includes("--json");
  const { findings, overlays } = scan();
  if (json) {
    process.stdout.write(`${JSON.stringify({ overlays, findings }, null, 2)}\n`);
    return findings.length ? 1 : 0;
  }
  if (findings.length) {
    console.error("check-z-ladder: an overlay stacks by a number rather than a rung.");
    for (const finding of findings) {
      console.error(`  ${finding.file}:${finding.line}  ${finding.text}`);
    }
    console.error(
      `check-z-ladder: ${findings.length} finding(s) across ${overlays} fixed inset-0 surface(s). ` +
        `A surface that stacks reads LAYER from ${LADDER}: style={{ zIndex: LAYER.modal }}. ` +
        `If the surface is not an overlay, it should not carry fixed inset-0.`,
    );
    return 1;
  }
  console.log(`check-z-ladder: ${overlays} fixed inset-0 surface(s), every one on a rung.`);
  return 0;
};

process.exit(main());
