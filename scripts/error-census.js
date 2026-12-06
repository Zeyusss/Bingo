// Counts the shapes this API answers a failure in, so the number can be re-run
// instead of remembered. `node scripts/error-census.js` prints the table; the
// unit test next to it (tests/unit/error-envelope.spec.ts) uses the same reader
// to hold every failure to carrying a sentence.
//
// A response counts when it is sent with a 4xx/5xx status, or with a status this
// reader cannot resolve to a number (the error middleware, the proxy's 502/504,
// the health probe). The body is matched by its top-level keys, multi-line
// literals included, which is how admin-service and product-service were missed
// the first time by a single-line grep.

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const SKIP = new Set(["node_modules", "dist", "out-tsc", ".next", ".nx", "coverage", ".git", "build"]);

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP.has(entry.name)) continue;
      walk(path.join(dir, entry.name), out);
    } else if (/\.(ts|tsx|js|mjs)$/.test(entry.name) && !/\.(spec|test)\./.test(entry.name)) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

// Index of the "}" that closes the "{" at i, ignoring braces inside strings.
function closingBrace(src, i) {
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
  }
  return -1;
}

// Top-level keys of an object literal, with shorthand properties kept as names.
function topKeys(literal) {
  const body = literal.slice(1, -1);
  const keys = [];
  let depth = 0;
  let quote = null;
  let escaped = false;
  let current = "";
  for (const c of body) {
    if (quote) {
      current += c;
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      current += c;
    } else if ("([{".includes(c)) {
      depth++;
      current += c;
    } else if (")]}".includes(c)) {
      depth--;
      current += c;
    } else if (c === "," && depth === 0) {
      keys.push(current);
      current = "";
    } else {
      current += c;
    }
  }
  keys.push(current);
  return keys
    .map((k) => {
      const m = k.match(/^\s*([A-Za-z_$][\w$]*)\s*:/);
      if (m) return m[1];
      const short = k.match(/^\s*([A-Za-z_$][\w$]*)\s*$/);
      return short ? short[1] : "<spread>";
    })
    .filter(Boolean);
}

function shapeOf(keys, file) {
  if (file.endsWith("packages/middleware/health.ts")) return "health-probe";
  if (keys.includes("received")) return "webhook-ack";
  if (keys.includes("success") && keys.includes("message")) return "success-message";
  if (keys.includes("status") && keys.includes("message")) return "status-message";
  if (keys.includes("error")) return "error-key";
  if (keys.includes("message")) return "message-only";
  if (keys.includes("status")) return "status-only";
  return "other:" + keys.join("+");
}

function collectResponses() {
  const files = [];
  for (const top of ["apps", "packages"]) {
    const dir = path.join(ROOT, top);
    if (fs.existsSync(dir)) walk(dir, files);
  }

  const responses = [];
  for (const file of files) {
    const rel = path.relative(ROOT, file).split(path.sep).join("/");
    if (rel === "scripts/error-census.js") continue;
    const src = fs.readFileSync(file, "utf8");
    const re = /\.json\s*\(/g;
    let m;
    while ((m = re.exec(src))) {
      let i = m.index + m[0].length;
      while (i < src.length && /\s/.test(src[i])) i++;
      if (src[i] !== "{") continue;
      const end = closingBrace(src, i);
      if (end < 0) continue;
      const literal = src.slice(i, end + 1);
      // The status belongs to this response only if it is the nearest thing
      // before it: a `res.status(404).json(...)` followed by `res.status(200)`
      // would otherwise lend its 404 to the next body.
      const before = src.slice(0, m.index);
      const lastStatus = before.lastIndexOf(".status(");
      const lastJson = before.lastIndexOf(".json(");
      const own = lastStatus > lastJson ? before.slice(lastStatus) : "";
      const args = own.match(/^\.status\s*\(\s*([^)]*)\)/);
      const raw = args ? args[1].trim() : "200";
      const status = /^\d+$/.test(raw) ? Number(raw) : null;
      if (status !== null && status < 400) continue;
      const keys = topKeys(literal);
      responses.push({
        file: rel,
        line: src.slice(0, m.index).split("\n").length,
        service: rel.startsWith("apps/") ? rel.split("/")[1] : rel.split("/")[0],
        status: raw,
        keys,
        shape: shapeOf(keys, rel),
        body: literal.replace(/\s+/g, " "),
      });
    }
  }
  return responses;
}

function census() {
  const responses = collectResponses();
  const byShape = {};
  const byService = {};
  for (const r of responses) {
    byShape[r.shape] = (byShape[r.shape] || 0) + 1;
    byService[r.service] = byService[r.service] || {};
    byService[r.service][r.shape] = (byService[r.service][r.shape] || 0) + 1;
  }
  return { total: responses.length, byShape, byService, responses };
}

module.exports = { collectResponses, census, shapeOf, topKeys, closingBrace };

if (require.main === module) {
  const { total, byShape, byService } = census();
  console.log(`${total} failure responses in the tree\n`);
  console.log("by shape:");
  for (const [shape, n] of Object.entries(byShape).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(n).padStart(4)}  ${shape}`);
  }
  console.log("\nby service:");
  for (const [service, shapes] of Object.entries(byService).sort()) {
    const parts = Object.entries(shapes)
      .sort((a, b) => b[1] - a[1])
      .map(([shape, n]) => `${shape} ${n}`)
      .join(", ");
    console.log(`  ${service.padEnd(24)} ${parts}`);
  }
}
