#!/usr/bin/env node
// The read list, and the scan that keeps it honest. Run from the repo root:
//
//   node scripts/notification-order-refs.mjs            # every body that names an order, and where
//                                                      # the order it names comes from
//   node scripts/notification-order-refs.mjs --json     # the same, for a script
//   node scripts/notification-order-refs.mjs --check    # exit 1 unless every open body is in the
//                                                      # register and every register entry still
//                                                      # matches a body
//
// The count is the point. A same-line grep for a raw id finds six of these; following one level
// into the read behind each body finds seventeen. The difference is the row, so the number is
// printed and the scan refuses to let it grow quietly.
//
// `--check` is a ratchet, not a proof. A body that interpolates an id and is not in the register
// fails it; so does a register entry whose body has been fixed, because an entry that stays after
// its body is done is a register that no longer describes the tree. What it cannot see is a body
// composed by a helper nobody has listed in ORDER_HELPERS (scripts/lib/notification-bodies.js) -
// the register is a list of what is known, not a proof that nothing else exists.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { scan, verify } = require("./lib/notification-bodies.js");

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const REGISTER = path.join(ROOT, "scripts", "notification-order-refs.register.json");

const listFiles = (root) => {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", ".next", "dist"].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.ts$/.test(entry.name) && !/\.spec\./.test(entry.name)) files.push(full);
    }
  };
  ["apps", "packages"].forEach((dir) => walk(path.join(root, dir)));
  return files;
};

const bodies = scan(ROOT, (file) => fs.readFileSync(file, "utf8"), listFiles);
const open = bodies.filter((body) => !body.resolved);

const loadRegister = () => {
  const parsed = JSON.parse(fs.readFileSync(REGISTER, "utf8"));
  return parsed.entries ?? [];
};

const matchOf = (body) => `${body.file}:${body.line}`;

if (process.argv.includes("--check")) {
  const findings = verify(bodies, loadRegister());
  if (findings.length === 0) {
    console.log(
      `notification order refs: ${bodies.length} body(ies) name an order, ${bodies.length - open.length} print the number, ${open.length} registered`,
    );
    process.exit(0);
  }
  for (const finding of findings) console.error(finding);
  console.error(
    `\nnotification order refs: ${findings.length} finding(s). A body that names an order either prints the short number or is registered in scripts/notification-order-refs.register.json with the reason it cannot yet.`,
  );
  process.exit(1);
} else if (process.argv.includes("--json")) {
  console.log(JSON.stringify(bodies, null, 2));
} else {
  for (const body of bodies) {
    const status = body.resolved ? "prints the number" : "OPEN";
    console.log(`${matchOf(body)}  ${status}  ${body.uses.join(", ") || `${body.helper}()`}`);
    for (const p of body.provenance) {
      console.log(
        `    ${p.use} -> ${p.kind}${p.at ? ` @${p.at}` : ""}${p.orderNumber ? " [has orderNumber]" : ""}${p.read ? `\n      ${p.read}` : ""}`,
      );
    }
  }
  console.log(
    `\n${bodies.length} notification body(ies) name an order: ${bodies.length - open.length} print the short number, ${open.length} open`,
  );
}
