#!/usr/bin/env node
// Every caller of a guarded write sends the token the guard requires.
//
// The server-side guard is only half the check. A route can be perfectly guarded
// and every caller still fail, which is how two callers broke in one night: an
// admin button sending a bare fetch, and an analytics event sending the axios
// package itself. Both were refused, one visibly and one silently.
//
// So the guarded paths are not listed here. They are read from the services' own
// route registrations, and the callers are found by scanning every UI source file
// rather than a list someone remembered to add.
//
// What it decides, and what it will not:
//
//   - It resolves the binding a call goes through, not the name. `axios` imported
//     from the shared instance and `axios` imported from the package look
//     identical at a call site and mean different things; an instance imported
//     under another alias, or a method destructured off it, still sends the token.
//   - It matches a route segment by segment, with a :param as any single value
//     and the route compared against the tail of the caller's path (the route's
//     own segments sit under a mount prefix). A route whose segments are all
//     params has nothing literal to match on, so it is listed as unreadable
//     rather than dropped.
//   - It judges an absolute URL by its path.
//   - A target it cannot read - a variable, a runtime-built string, a template
//     with an interpolation - is listed as undecided, and an undecided call fails
//     the run. A tool that says it does not know and exits 0 is the shape this
//     whole check exists to remove.
//
// What it cannot see, stated rather than hidden: a destructured axios method, a
// call through an unknown binding whose target is a variable, a computed member
// like api["post"](url), and XMLHttpRequest or sendBeacon are not followed. Those
// are real gaps, none of them live today, and each is its own row rather than a
// fourth special case here. A token attached somewhere the call's own arguments
// do not show (a wrapper defined in another file) is treated as missing, so a
// false report there is one line to read, not a silent pass.
//
// Run it directly (`node scripts/check-csrf-callers.js [root]`) or through
// tests/unit/csrf-callers.spec.ts, which is what makes CI enforce it.
const fs = require("fs");
const path = require("path");
const { stripComments, stripCommentsAndStrings, blankedRanges } = require("./lib/strip-comments");

const CSRF_MIDDLEWARE = /(userCsrf|sellerCsrf|adminCsrf|anyCsrf|requireCsrf\s*\()/;
const TOKEN_SOURCE = /(csrfHeadersFor\s*\(|csrfFetch\s*\(|withCsrfRetry\s*\()/;
const INTERCEPTOR = /interceptors\.request\.use/;
const TOKEN_HINT = /(csrfHeadersFor|CSRF_HEADER|csrfFetch|withCsrfRetry|x-csrf-token)/i;
const MEMBER_CALL = /(?:^|[^\w.$])([A-Za-z_$][\w$]*)\s*\.\s*(get|post|put|patch|delete|request)\s*\(/;
// A plain call counts whether or not its URL is a literal: a target held in a
// variable is a call this scan cannot judge, and it has to say so rather than walk
// past it.
const PLAIN_CALL = /(?:\bwindow\s*\.\s*)?\b(fetch|csrfFetch|axios)\s*\(/;
// The same shape the scan matches, exported so the suppression report counts exactly
// the tokens the scan would have looked at. One definition, not two.
const CALL_SHAPED = /(?:^|[^\w.$])([A-Za-z_$][\w$]*)\s*\.\s*(get|post|put|patch|delete|request)\s*\(|(?:\bwindow\s*\.\s*)?\b(fetch|csrfFetch|axios)\s*\(/g;
const callShapedTokens = (source) => {
  CALL_SHAPED.lastIndex = 0;
  const tokens = [];
  let match;
  while ((match = CALL_SHAPED.exec(source)) !== null) {
    const text = match[0].replace(/^[^\w$]+/, "");
    tokens.push({ start: match.index + (match[0].length - text.length), end: match.index + match[0].length, text });
  }
  return tokens;
};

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

const isParam = (segment) => segment.startsWith(":") || segment.startsWith("$") || segment.includes("${");

// The same glob read straight off the disk, through a different reader from the
// walk above. The walk is the thing a lost subtree breaks, so a count taken
// through it agrees with the loss and says nothing; this one is readdirSync's own
// recursion, with the walk's name rules spelled out again, and the two lists are
// compared by path. Measured on 58f93505: 534 files under apps on disk, 534 read.
const appsFilesOnDisk = (root) => {
  const apps = path.join(root, "apps");
  if (!fs.existsSync(apps)) return [];
  const out = [];
  for (const entry of fs.readdirSync(apps, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (!/\.(ts|tsx|js|mjs)$/.test(entry.name) || /\.(spec|test)\./.test(entry.name)) continue;
    const relative = path
      .relative(root, path.join(entry.parentPath, entry.name))
      .split(path.sep)
      .join("/");
    if (relative.split("/").some((part) => part === "node_modules" || part.startsWith("."))) continue;
    out.push(relative);
  }
  return out;
};

// The files the walk read, relative to the root and in the shape the disk list
// uses, so the two are compared as the same names rather than as two counts.
const appsFilesRead = (root) =>
  walk(path.join(root, "apps")).map((file) => path.relative(root, file).split(path.sep).join("/"));

// The files the disk has under the walk's glob and the walk did not read. A
// partial read is a mismatch here rather than a number somebody chose, and the
// caller prints the names rather than only a count.
const unreadAppFiles = (root, read) => {
  const seen = new Set(read.map((file) => String(file).split(path.sep).join("/")));
  return appsFilesOnDisk(root).filter((file) => !seen.has(file));
};

// A route matches a caller when the caller's path ends with the route's own
// segments: literals compared literally, a :param standing for any single value.
// Keying on the leading literal run instead dropped every param-first route
// (`/:blogId/comments`) and every param-in-the-middle one (`/cases/:id/decision`),
// and a caller to those produced no line at all.
const matchesRoute = (caller, route) => {
  if (!route.length || route.length > caller.length) return false;
  const tail = caller.slice(caller.length - route.length);
  return route.every((segment, index) => (isParam(segment) ? true : tail[index] === segment));
};

const guardedPaths = (root) => {
  const shapes = [];
  const unverifiable = [];
  const unresolved = [];
  for (const file of walk(path.join(root, "apps"))) {
    // Any file under an app's src: a router registered in src/router/ or beside
    // its handlers is still a router, and the check should not depend on where
    // someone put it.
    if (!/\/src\//.test(file)) continue;
    // A registration inside a comment is not a registration: it is ordinary to
    // leave one in a file, and reading it as a route turns the run red on
    // something that is not there. Strings are left alone, so a path containing
    // `//` is still read as a path.
    const source = stripComments(fs.readFileSync(file, "utf8"));
    const skipWhenNoSession = new Set();
    for (const decl of source.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*requireCsrf\s*\(([^;]*?)\)\s*;/g)) {
      if (/skipWhenNoSession/.test(decl[2])) skipWhenNoSession.add(decl[1]);
    }
    // A route path can be a top-level constant in the same file:
    // `const POKE = "/widgets/:id/poke"; router.post(POKE, anyCsrf, poke)`. Reading
    // only a quoted first argument skipped that registration entirely, so the
    // route was not a guarded path and every caller of it passed unread.
    const constants = new Map();
    for (const decl of source.matchAll(/^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*["'`]([^"'`]+)["'`]\s*;?\s*$/gm)) {
      constants.set(decl[1], decl[2]);
    }
    const parts = source.split(/(?=\b(?:router|app)\.(?:get|post|put|patch|delete)\s*\()/);
    for (const part of parts) {
      const head = part.match(
        /^\b(?:router|app)\.(get|post|put|patch|delete)\s*\(\s*(?:["'`]([^"'`]+)["'`]|([A-Za-z_$][\w$]*))/,
      );
      if (!head) continue;
      // Only a path that is the whole first argument can be read. `BASE + "/:id/take"`
      // starts with a name that resolves, and taking the first term registers a
      // guarded path that does not exist: the real route then goes unread while the
      // run reports a route nobody calls, which is worse than the skip it replaced.
      const openAt = part.indexOf("(");
      const firstArg = part.slice(openAt + 1).split(",")[0].trim();
      if (!/^\s*[,)]/.test(part.slice(head[0].length))) {
        unresolved.push(`${path.relative(root, file)} ${firstArg}`);
        continue;
      }
      const routePath = head[2] !== undefined ? head[2] : constants.get(head[3]);
      // A registration whose path this reader cannot resolve is reported, not
      // skipped: a skipped registration is a route the check says nothing about
      // while the run stays green, which is the failure this scanner exists to
      // stop. The decision is the same one the undecided calls get - the check
      // cannot read it, so it cannot pass.
      if (routePath === undefined) {
        unresolved.push(`${path.relative(root, file)} ${head[3]}`);
        continue;
      }
      const end = part.indexOf(");");
      const registration = end === -1 ? part : part.slice(0, end + 1);
      if (!CSRF_MIDDLEWARE.test(registration)) continue;
      // A middleware built with skipWhenNoSession passes a request that has no
      // session through, and such a request cannot carry a token by definition.
      const middlewareNames = [...registration.matchAll(/\b([A-Za-z_$][\w$]*)\s*(?=,|\s*\()/g)].map((m) => m[1]);
      const guardedByReal = middlewareNames.some((name) => {
        if (name === "requireCsrf") return !/skipWhenNoSession/.test(registration);
        if (skipWhenNoSession.has(name)) return false;
        return /csrf/i.test(name);
      });
      if (!guardedByReal) continue;
      const method = head[1].toUpperCase();
      const segments = routePath.split("/").filter(Boolean);
      const where = `${path.relative(root, file)} ${routePath}`;
      if (!segments.some((segment) => !isParam(segment))) unverifiable.push(where);
      else shapes.push({ segments, where, method });
    }
  }
  return { shapes, unverifiable, unresolved };
};

const tokenModules = (root) => {
  const out = new Set();
  for (const file of walk(path.join(root, "apps"))) {
    if (!/-ui\/src\//.test(file)) continue;
    const source = fs.readFileSync(file, "utf8");
    if (TOKEN_SOURCE.test(source) && INTERCEPTOR.test(source)) out.add(file);
  }
  return out;
};

const fileIndex = (root) => {
  const bySuffix = new Map();
  for (const file of walk(path.join(root, "apps"))) {
    const withoutExt = file.replace(/\.(ts|tsx|js|mjs)$/, "");
    bySuffix.set(path.relative(root, withoutExt).split(path.sep).join("/"), file);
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

// The text of a call from its "(" to the matching ")", so a token mention can be
// judged by whether it is part of this call rather than by how close it sits.
const callText = (text, openIndex) => {
  let depth = 0;
  let quote = null;
  let escaped = false;
  let current = "";
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      current += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      if (depth === 1) continue;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return current;
    }
    current += ch;
  }
  return current;
};

// The nth top-level argument of a call, so a decision can read the second one
// instead of inferring from a comma that there is one.
const argAt = (text, openIndex, wanted) => {
  let depth = 0;
  let quote = null;
  let escaped = false;
  let current = "";
  let index = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      current += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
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
      if (depth === 0) return index === wanted ? current : "";
    } else if (ch === "," && depth === 1) {
      if (index === wanted) return current;
      index += 1;
      current = "";
      continue;
    }
    current += ch;
  }
  return index === wanted ? current : "";
};

const firstArg = (text, openIndex) => {
  let depth = 0;
  let quote = null;
  let escaped = false;
  let current = "";
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      current += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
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

// A caller URL as segments: an absolute URL is judged by its path, and a template
// interpolation is a value, not a literal.
const pathSegments = (literal) => {
  let value = literal;
  const host = value.match(/^[a-z]+:\/\/[^/]+(\/.*)$/i);
  if (host) value = host[1];
  value = value.split("?")[0].split("#")[0];
  return value.split("/").filter(Boolean);
};

// A call wrapped in a token source carries the token even though the wrapper's
// name is outside the call's own arguments: `withCsrfRetry((headers) =>
// axios.post(url, body, { headers }))` is correct, and reading only the argument
// text called three correct callers broken. Walk back to the enclosing unclosed
// "(" and read the callee in front of it.
// The value of the `headers` property in a call's options object, or null when
// the call sets no headers at all. `{ headers }` is shorthand for `headers:
// headers`, so it reads as the name itself.
const headersValue = (args) => {
  const explicit = args.match(/["']?headers["']?\s*:\s*([^,}]+)/);
  if (explicit) return explicit[1];
  if (/(^|[{,\s])headers\s*(,|})/.test(args)) return "headers";
  return null;
};

const enclosingTokenSource = (text, callIndex, args = "") => {
  let depth = 0;
  for (let i = callIndex - 1; i >= 0; i -= 1) {
    const ch = text[i];
    if (ch === ")") depth += 1;
    else if (ch === "(") {
      if (depth === 0) {
        const before = text.slice(Math.max(0, i - 40), i);
        if (!/(withCsrfRetry|csrfFetch|csrfHeadersFor)\s*$/.test(before)) return false;
        const body = text.slice(i + 1, callIndex);
        const arrow = body.lastIndexOf("=>");
        if (arrow === -1) return false;
        // A single-expression arrow body is the wrapper's own expression.
        if (!body.slice(arrow + 2).includes("{")) return true;
        // A block body is not, on its own: the call's result may go anywhere. It
        // does carry the token when the call forwards the callback's parameter -
        // the parameter is the header object the wrapper builds - so the decision
        // is whether the call passes it as the headers value. Three spellings of
        // the same parameter have to be read, because all three appear in this
        // repo: a bare `headers`, an `async` callback, and a typed parameter.
        const parameter = body.match(
          /^\s*(?:async\s+)?(?:\(\s*([A-Za-z_$][\w$]*)\s*(?::[^)]*)?\)|([A-Za-z_$][\w$]*))\s*=>/,
        );
        if (!parameter) return false;
        const name = parameter[1] || parameter[2];
        // Appearing in the arguments is not enough: `body: JSON.stringify({ note: h })`
        // mentions the parameter and sends no header. Only the headers value carries
        // the token, so that is the property this reads.
        const value = headersValue(args);
        if (!value) return false;
        const forwarded = value
          .trim()
          .replace(/^\{/, "")
          .replace(/\}$/, "")
          .trim()
          .replace(/^\.\.\./, "")
          .trim();
        return forwarded === name;
      }
      depth -= 1;
    } else if (ch === ";" && depth === 0) {
      return false;
    }
  }
  return false;
};

const scanCsrfCallers = (root) => {
  const { shapes, unverifiable, unresolved } = guardedPaths(root);
  const tokenMods = tokenModules(root);
  const index = fileIndex(root);
  const violations = [];
  const undecided = [];
  const suppressed = [];
  // One pass over the whole file, not line by line: a call's URL is often on the
  // next line, and a line-local reader calls every one of those undecided.
  // One binding, not a second copy of the literal. A scan widened on its own and a
  // report that kept the old shape is a call the strip removes, the scan looks for and
  // the report never mentions - the hole this whole report exists to close, with a
  // comment beside it saying the pattern is defined once.
  const CALL = CALL_SHAPED;

  for (const file of walk(path.join(root, "apps"))) {
    if (!/-ui\/src\//.test(file)) continue;
    // What the scan matches against: the file with comments and the contents of
    // string literals blanked. Matching the raw source read a sentence in a comment
    // that happened to look like a call as a call site and reddened the gate, and a
    // call written inside a string was read as one. The blanking keeps every offset
    // and every newline, so the call's arguments are still read from `source` at the
    // same index - only the matching text changes.
    const source = fs.readFileSync(file, "utf8");
    const code = stripCommentsAndStrings(source);
    // The same file with comments blanked and string contents kept, which is what an
    // allowlist anchor is read from. Read from `source`, a comment at the end of the
    // call's own line became part of the anchor, so adding one cost a bump - the
    // line-number key's defect one level narrower. Comments out because a comment is not
    // part of the call; string contents kept because the anchor is copied from the file
    // by a reviewer and a call's arguments are mostly strings. Same length, same
    // newlines, so an index into `code` is the same index here.
    const uncommented = stripComments(source);
    // What the strip removed that looked like a call. A call-shaped token inside a
    // comment, a string, a regex literal or a template's own text is not a call a
    // browser runs, so it is not a violation - but it is also exactly what a swallow
    // looks like, and the two are indistinguishable from the text alone. So each one
    // is reported with the rule that removed it and has to be settled in
    // scripts/csrf-callers-suppressed.json. A hole in the reader then arrives as a new
    // entry in this list, in whatever position it was written, rather than as a green
    // run over a caller nobody can see.
    const blanked = blankedRanges(source);
    if (blanked.length) {
      for (const token of callShapedTokens(source)) {
        const cut = blanked.find((range) => token.start < range.end && range.start < token.end);
        if (!cut) continue;
        const lineNo = source.slice(0, token.start).split("\n").length;
        suppressed.push({
          where: `${path.relative(root, file)}:${lineNo}`,
          file: path.relative(root, file),
          line: lineNo,
          text: token.text,
          rule: cut.kind,
        });
      }
    }
    const names = bindings(file, source, tokenMods, index);
    let match;
    CALL.lastIndex = 0;
    while ((match = CALL.exec(code)) !== null) {
      const member = match[2] ? { receiver: match[1], method: match[2] } : null;
      const plain = match[3] ? { callee: match[3] } : null;
      const open = match.index + match[0].length - 1;
      const lineNo = source.slice(0, match.index).split("\n").length;
      const where = `${path.relative(root, file)}:${lineNo}`;
      const args = callText(source, open);
      const target = firstArg(source, open).trim();
      const isLiteral = /^[`"']/.test(target);
      const targetSegments = isLiteral ? pathSegments(target.slice(1, -1)) : [];

      // What the call goes through, decided by its binding: the axios package and
      // an axios instance look identical at a call site. `.delete` on a Set is
      // judged by its receiver, so a method name alone never makes it a write.
      let isHttp = false;
      let carriesToken = false;
      if (member) {
        const receiver = member.receiver;
        const method = member.method;
        if (receiver === "window") isHttp = method !== "get";
        else if (names.has(receiver)) {
          isHttp = method !== "get";
          carriesToken = names.get(receiver) === true;
        } else if (receiver === "axios") {
          isHttp = method !== "get";
        } else if (["post", "put", "patch", "delete"].includes(method)) {
          // An unresolved receiver on a writing method counts only when the call
          // names a guarded path: `map.delete(key)` and `params.delete("page")`
          // are not HTTP, and judging them by the method name alone was six false
          // positives. A call through an unknown binding whose target is a
          // variable is a row of its own, not a fourth special case here.
          isHttp = isLiteral && shapes.some((shape) => matchesRoute(targetSegments, shape.segments));
        }
      } else {
        isHttp = true;
        if (plain.callee === "csrfFetch") carriesToken = true;
        else if (plain.callee === "axios") carriesToken = names.get("axios") === true;
        // No method gate here: the route match decides a literal target, and a
        // target held in a variable is undecided whatever the method is - the
        // method is often in that same variable.
      }
      // What method the call sends. A plain fetch whose second argument is an
      // identifier hides its method in that object, and reading it as a GET made
      // the one fixture written to catch a variable target disappear.
      let callerMethod = null;
      if (member) callerMethod = member.method.toUpperCase();
      else {
        const stated = args.match(/method\s*:\s*["'`]([A-Za-z]+)["'`]/);
        const second = argAt(source, open, 1).trim();
        if (stated) callerMethod = stated[1].toUpperCase();
        // No second argument, or a literal options object with no method key, is a
        // GET: fetch defaults to GET and those objects carry credentials only.
        // Reading the comma alone as "unknown" made a read match every route
        // method and reported a false violation on a path with a guarded write.
        else if (!second) callerMethod = "GET";
        else if (/^\{/.test(second) && !/method\s*:/.test(second) && !/\.\.\./.test(second)) callerMethod = "GET";
      }
      if (!isHttp || carriesToken) continue;
      // Only the call's own arguments can carry the token, or a wrapper around
      // the whole call: a mention eight lines away belongs to some other call.
      if (TOKEN_HINT.test(args)) continue;
      if (enclosingTokenSource(source, match.index, args)) continue;

      const routeHit = isLiteral ? shapes.find((shape) => matchesRoute(targetSegments, shape.segments)) : undefined;
      // The method decides a route that ends in a param: a GET to
      // /admin/api/sliders/active is not a write to /sliders/:sliderId, and
      // matching on the path alone called it one.
      const hit = routeHit && (callerMethod === null || routeHit.method === callerMethod) ? routeHit : undefined;
      if (hit) {
        violations.push(`${where} writes to a guarded path (${hit.where}) with no CSRF token`);
      } else if (!isLiteral || (routeHit && callerMethod === null)) {
        // The physical line the call starts on, read from the comment-blanked source and kept
        // for the allowlist to key on: a line's text survives every edit above it, which a line
        // number does not, and a comment on the line or above it is not part of the call.
        const lineStart = uncommented.lastIndexOf("\n", match.index) + 1;
        const lineBreak = uncommented.indexOf("\n", match.index);
        const sourceLine = uncommented.slice(lineStart, lineBreak === -1 ? uncommented.length : lineBreak).trim();
        undecided.push({ where, file: path.relative(root, file), line: lineNo, text: args, sourceLine });
      }
    }
  }
  return {
    guardedPaths: shapes.map((shape) => shape.where),
    unverifiableRoutes: unverifiable,
    unresolvedRoutes: unresolved,
    tokenModules: [...tokenMods],
    violations,
    ...splitAllowlisted(root, undecided),
    ...splitSuppressed(root, suppressed),
  };
};

// Undecided calls are reviewed once, in a file, rather than triaged into silence
// every time the scan runs. An entry names the file, the route the call reaches
// and why it is safe; anything not on the list still fails the run, so the check
// keeps working for the next caller.
const normalise = (text) => text.replace(/\s+/g, " ").trim();

// An entry names the call it clears, not a word that happens to appear in it. A
// substring match on "url" cleared a POST appended to the same file, with the
// read fetcher's reason attached - a blanket wearing a review's clothes. The key
// is the file, the call's whole argument text, and the text of the physical line
// the call starts on, read from the comment-blanked source. A comment above the
// call changes nothing, a comment at the end of its own line changes nothing, and a
// call that changes stops matching and goes back to failing the run.
//
// It was keyed on the line number, and that key moved under every neighbouring
// edit: three comment lines above an allow-listed call took three pulls' worth of
// bumps in one night (205 -> 208 -> 222), each one a review of nothing. A line's
// text survives the line moving and does not survive the call being edited, which
// is the pair of properties a key needs - a key that survives any edit is as bad as
// one that survives none (row 2107).
//
// Two limits, written as limits rather than as strengths:
//
//   - It is a line, not a call. Two calls whose physical lines read the same -
//     `return fetch(url);` in two functions - produce the same anchor, so one entry
//     matches both and clears both. A reviewer who read the first has answered for
//     the second, and for every later call anyone words the same way in that file.
//     On that count the line's text is worse than the line number it replaced, which
//     could only ever clear one call. The count below is what refuses it: an entry
//     that clears more than one call fails the run.
//   - It is the call's first line, so a call whose arguments run past that line
//     anchors on a fragment of them. The seller-ui fetcher's arguments run to line 10
//     and its entry anchors on `const response = await fetch(url, {`, so any reformat
//     of that first line - even moving `url` down one - breaks the entry. It is still
//     the better key, because a reformat is a visible edit and the number moved under
//     edits nobody looked at, but it is a limit and not a property.
const splitAllowlisted = (root, undecided) => {
  const file = path.join(root, "scripts/csrf-callers-allowlist.json");
  const entries = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
  const allowed = [];
  const open = [];
  const matches = entries.map(() => 0);
  for (const call of undecided) {
    const hit = entries
      .map((candidate, position) => ({ candidate, position }))
      .filter(
        ({ candidate }) =>
          candidate.file === call.file &&
          typeof candidate.call === "string" &&
          normalise(candidate.call) === normalise(call.text) &&
          // An entry with no anchor cleared every call in the file worded the same way, so
          // an anchor is required and an entry without one clears nothing. The anchor does
          // not finish the job on its own: it is the line's text, so two calls whose lines
          // read identically match the same entry. That is the first limit stated above the
          // function, and the per-entry count below is what catches it.
          typeof candidate.anchor === "string" &&
          normalise(candidate.anchor) === normalise(call.sourceLine),
      );
    if (hit.length === 1) {
      matches[hit[0].position] += 1;
      allowed.push(`${call.where} ${normalise(call.text).slice(0, 80)} - ${hit[0].candidate.reason}`);
    } else if (hit.length > 1) {
      // Two entries claiming one call means neither of them is a review of it.
      open.push(`${call.where} is claimed by ${hit.length} allowlist entries`);
    } else {
      open.push(`${call.where} ${call.text.split("\n")[0].trim().slice(0, 100)}`);
    }
  }
  // An entry that matches nothing is not a review either: it waits for a future
  // call with the same text and clears it without anyone reading it. check-route-
  // guards.js already fails on an entry that matches no route; the same rule here.
  const unused = entries
    .map((entry, position) => ({ entry, position }))
    .filter(({ entry, position }) => typeof entry.anchor === "string" && matches[position] === 0)
    .map(({ entry }) => `${entry.file} "${normalise(String(entry.call ?? "")).slice(0, 60)}" matches no call`);
  // The other direction, and the hole the statement key left open: two calls whose
  // statements are textually identical each find exactly one matching entry, so both
  // clear and no call is claimed by two entries - every check above passes while one
  // review answers for two calls. So the count runs the other way as well: an entry
  // that clears more than one call is a review of none of them, and it fails the run
  // rather than warning.
  const overCleared = entries
    .map((entry, position) => ({ entry, position }))
    .filter(({ position }) => matches[position] > 1)
    .map(
      ({ entry, position }) =>
        `${entry.file} "${normalise(String(entry.call ?? "")).slice(0, 60)}" clears ${matches[position]} calls, so it is a review of none of them`,
    );
  // An entry without an anchor is reported on its own, because the defect is the
  // missing key rather than a stale entry: it clears every call in the file
  // worded the same way, which is a review of none of them.
  const unkeyed = entries
    .filter((entry) => typeof entry.anchor !== "string")
    .map(
      (entry) =>
        `${entry.file} "${normalise(String(entry.call ?? "")).slice(0, 60)}" has no anchor, so it would clear every call worded the same way in that file`,
    );
  return {
    undecided: open,
    allowedUndecided: allowed,
    unusedAllowlist: unused,
    overClearedAllowlist: overCleared,
    unkeyedAllowlist: unkeyed,
    undecidedRaw: undecided,
  };
};

// A call-shaped token the strip removed is settled the same way an undecided call is,
// in a file, with the rule that removed it and a reason. It is its own list rather than
// a kind of undecided: an undecided call is a real call the gate cannot resolve, while
// a token inside a comment is not a call at all, and folding them together would make
// one count mean two things.
const splitSuppressed = (root, suppressed) => {
  const file = path.join(root, "scripts/csrf-callers-suppressed.json");
  const entries = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
  const allowed = [];
  const open = [];
  const matches = entries.map(() => 0);
  for (const token of suppressed) {
    const hit = entries
      .map((candidate, position) => ({ candidate, position }))
      .filter(
        ({ candidate }) =>
          candidate.file === token.file &&
          typeof candidate.call === "string" &&
          normalise(candidate.call) === normalise(token.text) &&
          candidate.line === token.line &&
          candidate.rule === token.rule,
      );
    if (hit.length === 1) {
      matches[hit[0].position] += 1;
      allowed.push(`${token.where} ${normalise(token.text).slice(0, 80)} inside ${token.rule} text - ${hit[0].candidate.reason}`);
    } else if (hit.length > 1) {
      open.push(`${token.where} ${normalise(token.text).slice(0, 80)} inside ${token.rule} text is claimed by ${hit.length} entries`);
    } else {
      open.push(`${token.where} ${normalise(token.text).split("\n")[0].trim().slice(0, 100)} inside ${token.rule} text`);
    }
  }
  const unused = entries
    .map((entry, position) => ({ entry, position }))
    .filter(({ entry, position }) => Number.isInteger(entry.line) && matches[position] === 0)
    .map(({ entry }) => `${entry.file} "${normalise(String(entry.call ?? "")).slice(0, 60)}" matches no suppressed token`);
  const unkeyed = entries
    .filter((entry) => !Number.isInteger(entry.line))
    .map(
      (entry) =>
        `${entry.file} "${normalise(String(entry.call ?? "")).slice(0, 60)}" has no line, so it would clear every suppressed token worded the same way in that file`,
    );
  return {
    suppressed: open,
    allowedSuppressed: allowed,
    unusedSuppressed: unused,
    unkeyedSuppressed: unkeyed,
    suppressedRaw: suppressed,
  };
};

// The exit code, so the spec can assert that an undecided call fails the run
// rather than printing a line nobody gates on.
//
// A scan that reads nothing passes every comparison it makes: with no guarded
// paths and no clients, all five failure lists are empty and the run prints
// "every caller of a guarded write sends a token" about an empty set. The gate
// for that is the disk, not a number: the files the walk read are compared by
// path against the files on disk for the same glob, so a walk that lost a
// subtree is a mismatch and the names it missed are printed. A floor sitting a
// chosen distance under the real count cannot see a lost subtree smaller than
// that distance: on 58f93505 a walk that skipped kafka-service's 3 files still
// reported 139 guarded paths and 3 clients, above the 130 and 2 such a floor
// would ask for.
const report = (root, out = console.log, err = console.error) => {
  const result = scanCsrfCallers(root);
  const read = appsFilesRead(root);
  const unread = unreadAppFiles(root, read);
  out(
    `csrf callers: ${result.guardedPaths.length} guarded paths, ${result.tokenModules.length} token-carrying clients, ${read.length} of ${read.length + unread.length} files under apps read`
  );
  // Nothing under apps at all is the empty scan: every list below is empty
  // because there was nothing to compare, not because every caller is clean.
  const readNothing = read.length === 0 && unread.length === 0;
  if (readNothing) {
    err(
      "csrf callers: there are no source files under apps on this tree, so the scan read nothing and every list below is empty because there was nothing to compare."
    );
  }
  // A walk that lost a subtree is a mismatch against the disk, not a smaller
  // number nobody chose, so the files it did not open are named.
  if (unread.length) {
    err(
      `csrf callers: the walk did not read ${unread.length} file(s) under apps that are on the disk for the same glob, so this scan says nothing about them:`
    );
    for (const file of unread) err(`  ? ${file}`);
  }
  // Printed on a green run too: a list that only appears when something is wrong
  // cannot be cited as evidence that nothing is.
  out(
    `csrf callers: ${result.suppressedRaw.length} call-shaped token(s) inside comments, strings, regexes or template text, of which ${result.allowedSuppressed.length} are settled in scripts/csrf-callers-suppressed.json`
  );
  if (result.unverifiableRoutes.length) {
    out(`${result.unverifiableRoutes.length} guarded route(s) with no literal segment to match on:`);
    for (const route of result.unverifiableRoutes) out(`  ? ${route}`);
  }
  if (result.allowedUndecided.length) {
    out(`${result.allowedUndecided.length} call(s) reviewed as safe in scripts/csrf-callers-allowlist.json:`);
    for (const call of result.allowedUndecided) out(`  + ${call}`);
  }
  if (result.allowedSuppressed.length) {
    out(`${result.allowedSuppressed.length} call-shaped token(s) inside text a browser does not run, reviewed as safe in scripts/csrf-callers-suppressed.json:`);
    for (const token of result.allowedSuppressed) out(`  + ${token}`);
  }
  if (result.undecided.length) {
    err(`${result.undecided.length} call(s) this scan could not decide, so the check cannot pass:`);
    for (const call of result.undecided) err(`  ? ${call}`);
  }
  if (result.suppressed.length) {
    err(`${result.suppressed.length} call-shaped token(s) the strip removed and no entry settles, so the check cannot pass:`);
    for (const token of result.suppressed) err(`  ? ${token}`);
  }
  if (result.unusedSuppressed.length) {
    err(`${result.unusedSuppressed.length} suppression entr(ies) match no removed token, so they settle nothing and are not a review:`);
    for (const entry of result.unusedSuppressed) err(`  ! ${entry}`);
  }
  if (result.unkeyedSuppressed.length) {
    err(`${result.unkeyedSuppressed.length} suppression entr(ies) carry no line, so they are not a review of any one token:`);
    for (const entry of result.unkeyedSuppressed) err(`  ! ${entry}`);
  }
  if (result.violations.length) {
    err(`${result.violations.length} caller(s) of a guarded write send no token:`);
    for (const violation of result.violations) err(`  ${violation}`);
  }
  if (result.unusedAllowlist.length) {
    err(`${result.unusedAllowlist.length} allowlist entr(ies) match no call, so they clear nothing and are not a review:`);
    for (const entry of result.unusedAllowlist) err(`  ! ${entry}`);
  }
  if (result.overClearedAllowlist.length) {
    err(`${result.overClearedAllowlist.length} allowlist entr(ies) clear more than one call, so they are a review of none of them:`);
    for (const entry of result.overClearedAllowlist) err(`  ! ${entry}`);
  }
  if (result.unkeyedAllowlist.length) {
    err(`${result.unkeyedAllowlist.length} allowlist entr(ies) carry no line, so they are not a review of any one call:`);
    for (const entry of result.unkeyedAllowlist) err(`  ! ${entry}`);
  }
  if (result.unresolvedRoutes.length) {
    err(`${result.unresolvedRoutes.length} guarded registration(s) name a path this scan cannot read, so it says nothing about them:`);
    for (const route of result.unresolvedRoutes) err(`  ? ${route}`);
  }
  if (
    readNothing ||
    unread.length ||
    result.violations.length ||
    result.undecided.length ||
    result.suppressed.length ||
    result.unusedSuppressed.length ||
    result.unkeyedSuppressed.length ||
    result.unusedAllowlist.length ||
    result.overClearedAllowlist.length ||
    result.unkeyedAllowlist.length ||
    result.unresolvedRoutes.length
  ) {
    return 1;
  }
  out("every caller of a guarded write sends a token");
  return 0;
};


// Argument parsing, and the reason it is written out rather than indexed.
//
// This used to take `process.argv[2]` as the repo root, so `--strict` was read as a path: the
// walk found nothing under a directory named "--strict", printed "0 of 0 files under apps read"
// and exited 0. A flag silently turned the scan into an empty one and the exit code said pass,
// which is worse than no guard because it is counted as coverage. CI passes no arguments, so
// nothing was red - the defect was invisible from the place that runs it.
//
// So an unknown flag is an error, not a path. `--strict` is accepted and does nothing: the
// findings already decide the exit code, and a caller that passes it gets the same scan as a
// caller that does not, which is the property the case in tests/unit/csrf-callers-args.spec.ts
// pins.
const parseArgs = (argv) => {
  let root = path.join(__dirname, "..");
  let strict = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--strict") {
      strict = true;
    } else if (arg === "--root") {
      const value = argv[index + 1];
      if (!value) return { error: "--root needs a directory" };
      root = value;
      index += 1;
    } else if (arg.startsWith("-")) {
      return { error: `unknown flag ${arg}` };
    } else {
      root = arg;
    }
  }
  return { root: path.resolve(root), strict };
};

if (require.main === module) {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) {
    console.error(`check-csrf-callers: ${parsed.error}`);
    console.error("usage: node scripts/check-csrf-callers.js [--strict] [--root DIR]");
    process.exit(2);
  }
  process.exit(report(parsed.root));
}

// One export object, at the end of the file: it names `parseArgs`, which is defined below the
// report function, and an export block above that definition throws on load for every importer -
// the spec imported this module and got undefined for every name. A second `module.exports =`
// assignment here was the version that did not throw and did the same damage silently.
module.exports = {
  scanCsrfCallers,
  callShapedTokens,
  blankedRanges,
  argAt,
  headersValue,
  report,
  pathSegments,
  matchesRoute,
  isParam,
  callText,
  parseArgs,
  firstArg,
  enclosingTokenSource,
  guardedPaths,
  tokenModules,
  appsFilesOnDisk,
  appsFilesRead,
  unreadAppFiles,
};

