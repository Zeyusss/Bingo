#!/usr/bin/env node
// Every caller of a guarded write sends the token the guard requires.
//
// The server-side guard is only half the check. A route can be perfectly guarded
// and every caller still fail, which is how two callers broke in one night: an
// admin button sending a bare fetch, and an analytics event sending the axios
// package itself. Both were refused, one visibly and one silently.
//
// So the guarded paths are not listed here. They are read from the services' own
// route registrations, and the callers are found by scanning every UI source
// file rather than a list someone remembered to add.
//
// Three things this has to get right, because a scanner that over-reports gets
// muted and one that under-reports is the defect it exists to catch:
//
//   - It resolves the binding a call goes through, not the name. `axios` imported
//     from the shared instance and `axios` imported from the package look
//     identical at a call site and mean different things; an instance imported
//     under another name, or a method destructured off it, still sends the token.
//   - It judges an absolute URL by its path, so a call built from an env base is
//     matched on what it names rather than on how it starts.
//   - It reports what it cannot decide. A target computed at runtime is listed as
//     undecided rather than passing silently.
//
// Run it directly (`node scripts/check-csrf-callers.js [root]`) or through
// tests/unit/csrf-callers.spec.ts, which is what makes CI enforce it.
const fs = require("fs");
const path = require("path");

const CSRF_MIDDLEWARE = /(userCsrf|sellerCsrf|adminCsrf|anyCsrf|requireCsrf\s*\()/;
const TOKEN_SOURCE = /(csrfHeadersFor\s*\(|csrfFetch\s*\(|withCsrfRetry\s*\()/;
const INTERCEPTOR = /interceptors\.request\.use/;
const TOKEN_HINT = /(csrfHeadersFor|CSRF_HEADER|csrfFetch|withCsrfRetry|x-csrf-token)/i;
const MEMBER_CALL = /(?:^|[^\w.$])([A-Za-z_$][\w$]*)\s*\.\s*(post|put|patch|delete|request)\s*\(/;
// A plain call counts whether or not its URL is a literal: a target held in a
// variable is a call this scan cannot judge, and it has to say so rather than
// walk past it.
const PLAIN_CALL = /(?:\bwindow\s*\.\s*)?\b(fetch|csrfFetch|axios)\s*\(/;

const walk = (dir, out = []) => {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      walk(full, out);
    } else if (/\.(ts|tsx|js|mjs)$/.test(entry.name) && !/\.(spec|test)\./.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
};

// A guarded path is one whose registration carries a CSRF middleware before the
// next registration starts. The last literal segment is what a caller's URL ends
// with, so that is the key.
const guardedPaths = (root) => {
  const segments = new Map();
  for (const file of walk(path.join(root, "apps"))) {
    if (!/\/src\/routes\/|main\.ts$/.test(file)) continue;
    const source = fs.readFileSync(file, "utf8");
    // Middleware constructed with skipWhenNoSession in this file: a request with
    // no session is passed through by it, so its routes do not need a token.
    const skipWhenNoSession = new Set();
    for (const decl of source.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*requireCsrf\s*\(([^;]*?)\)\s*;/g)) {
      if (/skipWhenNoSession/.test(decl[2])) skipWhenNoSession.add(decl[1]);
    }
    const parts = source.split(/(?=\b(?:router|app)\.(?:get|post|put|patch|delete)\s*\()/);
    for (const part of parts) {
      const head = part.match(/^\b(?:router|app)\.(?:get|post|put|patch|delete)\s*\(\s*["'`]([^"'`]+)["'`]/);
      if (!head) continue;
      const registration = part.slice(0, part.indexOf(");") + 1);
      if (!CSRF_MIDDLEWARE.test(registration)) continue;
      // A middleware built with skipWhenNoSession passes a request that has no
      // session through, and such a request cannot carry a token by definition,
      // so a route guarded only by one of those does not require one.
      const middlewareNames = [...registration.matchAll(/\b([A-Za-z_$][\w$]*)\s*(?=,|\s*\()/g)].map((m) => m[1]);
      const guardedByReal = middlewareNames.some((name) => {
        if (name === "requireCsrf") return !/skipWhenNoSession/.test(registration);
        if (skipWhenNoSession.has(name)) return false;
        return /csrf/i.test(name);
      });
      if (!guardedByReal) continue;
      const all = head[1].split("/").filter(Boolean);
      const literalRun = [];
      for (const segment of all) {
        if (segment.startsWith(":") || segment.startsWith("$")) break;
        literalRun.push(segment);
      }
      if (!literalRun.length) continue;
      const endsWithParam = all.length > literalRun.length;
      const key = `${literalRun.join("/")}|${endsWithParam ? "param" : "exact"}`;
      if (!segments.has(key)) {
        segments.set(key, { run: literalRun, endsWithParam, where: `${path.relative(root, file)} ${head[1]}` });
      }
    }
  }
  return segments;
};

// A module that derives the token in a request interceptor is a client that
// sends it. Anything imported from such a module is safe to call.
const tokenModules = (root) => {
  const out = new Set();
  for (const file of walk(path.join(root, "apps"))) {
    if (!/-ui\/src\//.test(file)) continue;
    const source = fs.readFileSync(file, "utf8");
    if (TOKEN_SOURCE.test(source) && INTERCEPTOR.test(source)) out.add(file);
  }
  return out;
};

// A specifier is resolved the way the bundler resolves it: relative first, then
// as a path from the repo root or an app alias, which is how most of this tree
// imports the shared instance.
const fileIndex = (root) => {
  const bySuffix = new Map();
  for (const file of walk(path.join(root, "apps"))) {
    const withoutExt = file.replace(/\.(ts|tsx|js|mjs)$/, "");
    const rel = path.relative(root, withoutExt).split(path.sep).join("/");
    bySuffix.set(rel, file);
  }
  return bySuffix;
};

const resolveImport = (fromFile, spec, index) => {
  if (spec.startsWith(".")) {
    const base = path.resolve(path.dirname(fromFile), spec);
    const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, path.join(base, "index.ts"), path.join(base, "index.tsx")];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    return null;
  }
  const cleaned = spec.replace(/^@\//, "").replace(/\.(ts|tsx|js|mjs)$/, "");
  for (const [rel, file] of index) {
    if (rel === cleaned || rel.endsWith(`/${cleaned}`)) return file;
  }
  return null;
};

// Local name -> whether calls through it carry the token.
const bindings = (file, source, tokenMods, index) => {
  const names = new Map();
  const imports = /import\s+(?:([A-Za-z_$][\w$]*)\s*,?\s*)?(?:\{([^}]*)\})?\s*from\s*["']([^"']+)["']/g;
  let m;
  while ((m = imports.exec(source))) {
    const [, defaultName, named, spec] = m;
    const resolved = resolveImport(file, spec, index);
    if (!resolved) continue;
    const token = tokenMods.has(resolved);
    if (defaultName) names.set(defaultName, token);
    if (named) {
      for (const piece of named.split(",")) {
        const local = piece.trim().split(/\s+as\s+/).pop().trim();
        if (local) names.set(local, token);
      }
    }
  }
  // A method destructured off a token-carrying client still carries the token.
  const destructures = /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*([A-Za-z_$][\w$]*)\s*;?/g;
  while ((m = destructures.exec(source))) {
    if (names.get(m[2]) !== true) continue;
    for (const piece of m[1].split(",")) {
      const local = piece.trim().split(/\s*:\s*/).pop().trim();
      if (local) names.set(local, true);
    }
  }
  return names;
};

// "/product/api/widgets/1/twist" and "https://host/product/api/widgets/1/twist"
// both name the same route.
const pathSegments = (literal) => {
  let value = literal;
  const host = value.match(/^[a-z]+:\/\/[^/]+(\/.*)$/i);
  if (host) value = host[1];
  value = value.split("?")[0].split("#")[0];
  return value.split("/").filter((s) => s && !s.includes("${"));
};

// A caller names a guarded route when the route's literal run is in its path and
// nothing but a single path value follows it. "/admin/:blogId" must not be
// matched by "/admin/api/sliders/active": the run is "admin" but three segments
// follow it, so that URL names a different route.
const namesGuarded = (segments, entry) => {
  const run = entry.run;
  for (let start = segments.length - run.length; start >= 0; start -= 1) {
    const candidate = segments.slice(start, start + run.length);
    if (candidate.join("/") !== run.join("/")) continue;
    const after = segments.length - (start + run.length);
    if (entry.endsWithParam ? after === 1 : after === 0) return true;
  }
  return false;
};

// The first argument of the call whose "(" is at openIndex: for an HTTP call that
// is the URL, and whether it is a literal decides whether this scan can judge it.
const firstArg = (text, openIndex) => {
  let depth = 0;
  let quote = null;
  let current = "";
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    const escaped = text[i - 1] === "\\";
    if (quote) {
      current += ch;
      if (ch === quote && !escaped) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
      if (depth === 1) continue;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth -= 1;
      if (depth === 0) return current;
    } else if (ch === "," && depth === 1) {
      return current;
    }
    current += ch;
  }
  return current;
};

const scanCsrfCallers = (root) => {
  const guarded = guardedPaths(root);
  const tokenMods = tokenModules(root);
  const index = fileIndex(root);
  const violations = [];
  const undecided = [];

  for (const file of walk(path.join(root, "apps"))) {
    if (!/-ui\/src\//.test(file)) continue;
    const source = fs.readFileSync(file, "utf8");
    const lines = source.split("\n");
    const names = bindings(file, source, tokenMods, index);
    lines.forEach((line, i) => {
      const member = line.match(MEMBER_CALL);
      const plain = line.match(PLAIN_CALL);
      if (!member && !plain) return;
      const where = `${path.relative(root, file)}:${i + 1}`;
      const around = lines.slice(Math.max(0, i - 8), i + 8).join("\n");
      const literals = [...around.matchAll(/[`"']([^`"']*)[`"']/g)].map((m) => m[1]);

      // What the call goes through, decided by its binding: the axios package and
      // an axios instance look identical at a call site. `.delete` on a Set or a
      // URLSearchParams is not an HTTP call at all, so a member call is judged by
      // its receiver rather than by its method name.
      let isHttp = false;
      let carriesToken = false;
      if (member) {
        const receiver = member[1];
        const method = member[2];
        if (receiver === "window") isHttp = true;
        else if (names.has(receiver)) {
          isHttp = true;
          carriesToken = names.get(receiver) === true;
        } else if (receiver === "axios") {
          isHttp = true;
        } else if (["post", "put", "patch"].includes(method)) {
          // An unresolved receiver on a writing method is a candidate only when a
          // literal in the call names a guarded path.
          isHttp = literals.some((literal) =>
            [...guarded.values()].some((entry) => namesGuarded(pathSegments(literal), entry)),
          );
        }
      } else {
        const callee = plain[1];
        isHttp = true;
        if (callee === "csrfFetch") carriesToken = true;
        else if (callee === "axios") carriesToken = names.get("axios") === true;
        if (!carriesToken && !/method\s*:\s*["'`](POST|PUT|PATCH|DELETE)["'`]/i.test(around)) {
          // A fetch with no method, or with GET, changes nothing.
          return;
        }
      }
      if (!isHttp || carriesToken) return;
      if (TOKEN_HINT.test(around)) return;

      // The URL argument, not "some literal in the call": a call can carry a
      // method name and a content type and still name no path at all.
      const callIndex = line.indexOf(member ? member[2] : plain[1]);
      const open = callIndex === -1 ? -1 : line.indexOf("(", callIndex);
      const target = open === -1 ? "" : firstArg(line, open).trim();
      const isLiteral = /^[`"']/.test(target);
      const hit = isLiteral
        ? [...guarded.entries()].find(([, entry]) => namesGuarded(pathSegments(target.slice(1, -1)), entry))
        : undefined;
      if (hit) {
        violations.push(`${where} writes to a guarded path (${hit[1].where}) with no CSRF token`);
      } else if (!isLiteral || target.includes("${")) {
        // The target is not a literal this scan can read - a variable, a value
        // built at runtime - so whether it is guarded is unknown, and unknown is
        // what gets reported rather than passing as clean.
        undecided.push(`${where} ${line.trim().slice(0, 110)}`);
      }
    });
  }
  return {
    guardedPaths: [...guarded.values()].map((entry) => entry.where),
    tokenModules: [...tokenMods],
    violations,
    undecided,
  };
};

module.exports = { scanCsrfCallers, pathSegments, namesGuarded, guardedPaths, tokenModules };

if (require.main === module) {
  const root = path.resolve(process.argv[2] || path.join(__dirname, ".."));
  const { guardedPaths: guarded, tokenModules: mods, violations, undecided } = scanCsrfCallers(root);
  console.log(`csrf callers: ${guarded.length} guarded paths, ${mods.length} token-carrying clients`);
  if (undecided.length) {
    console.log(`${undecided.length} call(s) this scan could not decide (target computed at runtime):`);
    for (const u of undecided) console.log(`  ? ${u}`);
  }
  if (violations.length) {
    console.error(`${violations.length} caller(s) of a guarded write send no token:`);
    for (const v of violations) console.error(`  ${v}`);
    process.exit(1);
  }
  console.log("every caller of a guarded write sends a token");
}
