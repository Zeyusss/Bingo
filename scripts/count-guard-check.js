#!/usr/bin/env node
// Guarded writes whose failure nobody notices.
//
// Two rules, because Prisma's plural and singular writes fail differently:
//
//  A. updateMany / deleteMany return a count. Under a state guard (a status, a
//     refundStatus, an attempt count, a stamp, a freeze flag) a zero match is a
//     silent no-op, so the count must be read. Row 584's second half was exactly
//     this: a case settle wrote the order where refundStatus "manual_pending",
//     never read the count, and recorded the ledger and the case status anyway.
//
//  B. update / delete return the row, or throw P2025 when nothing matches, which
//     aborts the transaction. The count is not the guard and there is nothing to
//     read. The silent version of that shape is a P2025 caught and swallowed, so
//     rule B looks for a singular write under a state guard inside a try whose
//     catch does not rethrow.
//
// Advisory by default: prints what it finds and exits 0. `--strict` exits 1 when
// an unlisted finding is present, for when the allow-list below is empty.
//
// Run from the repo root: node scripts/count-guard-check.js [--strict]
const fs = require("fs");
const path = require("path");

const ROOTS = ["apps/order-service/src", "apps/payment-service/src", "packages/libs"];

const STATE_GUARD = /refundStatus|status:|refundAttempts|paymentIntentId|fundsFrozenAt|openCaseId|deliveryDisputedAt|attempts|sweepAttempt|paidIntentSeenAt|needsReconciliationAt/;

// Each entry is the file and a fragment of the write's `where`, plus the reason
// the result may be ignored. A name without a reason is not allowed: the next
// person has to be able to tell a deliberate discard from an oversight.
const ALLOW = [
  { rule: "A", file: "apps/order-service/src/controllers/order/orders.ts", where: "status: \"abandoned\", AND: [unset(\"needsReconciliationAt\")]",
    reason: "Deliberate: a stamped order belongs to the person reconciling it, not to this handler, and the comment says so. The refund did happen; the order's books are the person's to close." },
  { rule: "A", file: "apps/order-service/src/controllers/order/cases.ts", where: "status: \"awaiting_seller\"",
    reason: "Id-only on the case row. A miss means the case is gone; nothing after it moves money." },
  { rule: "A", file: "apps/order-service/src/controllers/order/orders.ts", where: "paymentIntentId: intentId, isDeleted: false",
    reason: "Sets refundUnattributedAt, a flag for a person. No money moves on the write." },
  { rule: "A", file: "apps/order-service/src/controllers/order/payment.ts", where: "sessionId, status: \"pending_payment\" }, data: { checkoutExpiresAt",
    reason: "Extends the checkout window. A miss leaves the old window, which is the safe direction." },
  { rule: "A", file: "apps/order-service/src/controllers/order/payment.ts", where: "id: share.id, status: \"pending_payment\"",
    reason: "Writes the per-order fee share. A miss means the order completed or vanished between read and write; the intent-level fee is still recorded by recordPlatformFee and the admin list prints feeRecorded:false, so the gap is visible rather than silent." },
  { rule: "A", file: "apps/order-service/src/controllers/order/payment.ts", where: "sessionId, status: \"pending_payment\", AND: [unset(\"paymentIntentId\")]",
    reason: "Attaches the intent once. A miss means the orders already carry one or are no longer pending, both correct." },
  { rule: "A", file: "apps/order-service/src/controllers/order/payment.ts", where: "sessionId, status: \"pending_payment\", AND: [unset(\"needsReconciliationAt\")]",
    reason: "Stamps the recovery email. A miss means it was already sent or the order moved; nothing money-bearing follows." },
  { rule: "A", file: "apps/order-service/src/jobs/order-lifecycle.job.ts", where: "unset('paidIntentSeenAt')",
    reason: "Stamps the first sighting of a charge. The function returns false either way, so a miss delays the cancel rather than allowing one." },
  { rule: "A", file: "apps/order-service/src/jobs/order-lifecycle.job.ts", where: "data: { sweepAttemptedAt",
    reason: "A sweep timestamp. No money moves on the write." },
  { rule: "A", file: "apps/order-service/src/jobs/order-lifecycle.job.ts", where: "status: 'abandoned', AND: [notAwaitingReconciliation()] }, data: { paymentIntentId: null",
    reason: "Clears an intent on a stale abandoned order so the same charge cannot be attached twice. A miss leaves the intent, which is the safe direction." },
  { rule: "A", file: "apps/order-service/src/jobs/order-lifecycle.job.ts", where: "refundStatus: 'pending' }, // The order records how much",
    reason: "Marks refunded after the provider said it paid. A miss means another writer recorded it; the buyer notice that follows is still true." },
  { rule: "A", file: "apps/order-service/src/utils/case-decision.ts", where: "data: input.frozen",
    reason: "Freeze flags, written in the same transaction as the order write beside them. A miss means the row is gone and the transaction's other writes abort or are moot." },
  { rule: "A", file: "apps/order-service/src/utils/case-decision.ts", where: "data: { refundStatus: \"manual_settled\"",
    reason: "Part of the settle transaction. The order write below it is the one that must read its count." },
  { rule: "A", file: "apps/order-service/src/utils/case-decision.ts", where: "data: { refundStatus: \"failed\"",
    reason: "Records a provider failure on the case. No money moves on the write." },
];

const findings = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== "node_modules") walk(p); }
    else if (p.endsWith(".ts")) scan(p);
  }
}

function statementEnd(lines, i) {
  let depth = 0, started = false, end = i;
  for (let j = i; j < lines.length; j++) {
    for (const ch of lines[j]) { if (ch === "(") { depth++; started = true; } else if (ch === ")") depth--; }
    if (started && depth <= 0) { end = j; break; }
  }
  return end;
}

// Rule B's helper: is this call inside a try whose catch does not rethrow?
function swallowedByCatch(lines, i) {
  const indent = lines[i].match(/^\s*/)[0].length;
  let tryLine = -1;
  for (let j = i - 1; j >= 0; j--) {
    const m = lines[j].match(/^(\s*)try\s*\{\s*$/);
    if (m && m[1].length < indent) { tryLine = j; break; }
    if (/^\s*(export |const |function )/.test(lines[j]) && lines[j].match(/^\s*/)[0].length < indent) break;
  }
  if (tryLine < 0) return null;
  const tryIndent = lines[tryLine].match(/^\s*/)[0].length;
  for (let j = i; j < lines.length; j++) {
    const m = lines[j].match(/^(\s*)\}\s*catch\b/);
    if (m && m[1].length === tryIndent) {
      let body = "";
      for (let k = j; k < Math.min(j + 25, lines.length); k++) body += lines[k] + "\n";
      return /\bthrow\b/.test(body) ? null : body.split("\n")[0].trim();
    }
  }
  return null;
}

function scan(file) {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  lines.forEach((line, i) => {
    const m = line.match(/^\s*(?:(?:const|let|var)\s+(\w+)\s*=\s*)?await\s+(?:tx|prisma|db)\.([\w.]+)\.(updateMany|deleteMany|update|delete)\(/);
    if (!m) return;
    const [, varName, model, method] = m;
    const end = statementEnd(lines, i);
    const statement = lines.slice(i, end + 1).join(" ").replace(/\s+/g, " ");
    if (!/\bwhere:/.test(statement) || !STATE_GUARD.test(statement)) return;
    const plural = method === "updateMany" || method === "deleteMany";
    if (plural) {
      if (varName && new RegExp("\\b" + varName + "\\s*\\??\\.count\\b").test(lines.slice(end + 1).join("\n"))) return;
      const allow = ALLOW.find((a) => a.rule === "A" && a.file === file && statement.includes(a.where));
      findings.push({ rule: "A", file, line: i + 1, model, method, allow, statement });
    } else {
      const caught = swallowedByCatch(lines, i);
      if (!caught) return;
      const allow = ALLOW.find((a) => a.rule === "B" && a.file === file && statement.includes(a.where));
      findings.push({ rule: "B", file, line: i + 1, model, method, allow, statement, caught });
    }
  });
}

ROOTS.forEach((r) => { if (fs.existsSync(r)) walk(r); });

for (const rule of ["A", "B"]) {
  const set = findings.filter((f) => f.rule === rule);
  const unlisted = set.filter((f) => !f.allow);
  console.log(`\nrule ${rule}: ${set.length} found, ${set.length - unlisted.length} allow-listed, ${unlisted.length} unlisted`);
  for (const f of unlisted) {
    console.log(`  UNLISTED ${f.file}:${f.line}  ${f.model}.${f.method}`);
    console.log(`      ${f.statement.slice(0, 170)}`);
    if (f.caught) console.log(`      catch: ${f.caught}`);
  }
  for (const f of set.filter((x) => x.allow)) console.log(`  allowed  ${f.file}:${f.line}  ${f.allow.reason.slice(0, 110)}`);
}
const unlistedAll = findings.filter((f) => !f.allow);
if (process.argv.includes("--strict") && unlistedAll.length > 0) process.exit(1);
