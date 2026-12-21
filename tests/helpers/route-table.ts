// One reader for a route table, so every "route X carries guard Y" case reads the same slice.
//
// The copies this replaces ended each route at the first `);` in the file after the registration.
// That is wrong the moment a chain contains a call of its own - `requireRecentReauthSaying("...")`,
// `rateLimit({ ... })`, `requireCsrf(["seller"])` - because the first `);` is then inside the
// chain, and the slice runs on past the route's end into the next registration. A route that lost
// its guard still read as carrying the neighbour's, which makes every case built on it a case that
// cannot fail. Measured on the uncollected-COD route: with the guard deleted, the old reader still
// reported six routes, none missing a guard.
//
// So each route is bounded at its own closing paren: parens are counted from the registration's
// opening one, and strings and comments are skipped so a paren inside a sentence or a note cannot
// move the count.
import fs from "node:fs";

// The comment blanker ships as plain JavaScript, so its shape is declared here rather than in a
// .d.ts beside it: one export, one signature, and this reader is the only test helper that needs
// it. A comment is blanked (not removed) so the result keeps its line numbers.
const { stripComments } = require("../../scripts/lib/strip-comments") as {
  stripComments: (source: string) => string;
};

export type Route = { where: string; method: string; path: string; chain: string };

/** The index just past the string literal that starts at `i`. */
const skipString = (text: string, i: number): number => {
  const quote = text[i];
  let j = i + 1;
  while (j < text.length) {
    if (text[j] === "\\") {
      j += 2;
      continue;
    }
    if (text[j] === quote) return j + 1;
    j += 1;
  }
  return text.length;
};

/**
 * The index just past the paren that closes the call opening at `open`.
 *
 * The counter every bound in this file goes through. It skips strings, line comments and block
 * comments, so a paren inside a sentence or a note cannot move the count, and it needs no method
 * name: a call is a call.
 */
const boundAt = (text: string, start: number): number => {
  const open = text.indexOf("(", start);
  if (open === -1) return text.length;
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "/") {
      const newline = text.indexOf("\n", i);
      i = newline === -1 ? text.length : newline;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close === -1 ? text.length : close + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipString(text, i) - 1;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
};

/**
 * The registration that begins at `start`, bounded at its own closing paren.
 *
 * Exported because a few specs read a route file themselves and slice from a path or a match
 * index rather than going through `routesIn`; every one of them used to end the slice at the
 * first `);` after that index, which is the same overrun this file exists to remove.
 */
export const registrationAt = (text: string, start: number): string => {
  // `start` may be the registration itself or any index inside it - a spec that finds a path
  // literal first. The head is the nearest `router.<anything>(` that actually encloses it, so
  // both call styles bound the same registration and a method this file's `routesIn` does not
  // read - `router.use(`, `router.all(` - is still bounded rather than overrun.
  const head = /router\s*\.\s*(\w+)\s*\(/g;
  let enclosing = -1;
  let m: RegExpExecArray | null;
  while ((m = head.exec(text)) && m.index <= start) {
    const candidate = boundAt(text, m.index);
    if (candidate >= start) enclosing = m.index;
  }
  if (enclosing !== -1) start = enclosing;
  const open = text.indexOf("(", start);
  if (open === -1) return stripComments(text.slice(start));
  const end = boundAt(text, start);
  return stripComments(text.slice(start, end));
};

export const routesIn = (file: string, display = file): Route[] => {
  const text = fs.readFileSync(file, "utf8");
  const out: Route[] = [];
  const pattern = /router\s*\.\s*(get|post|put|patch|delete)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    const start = match.index;
    const chain = registrationAt(text, start);
    const pathLiteral = chain.match(/^router\s*\.\s*\w+\s*\(\s*(["'`])([^"'`]+)\1/);
    out.push({
      where: `${display}:${text.slice(0, start).split("\n").length}`,
      method: match[1].toUpperCase(),
      path: pathLiteral ? pathLiteral[2] : "",
      chain,
    });
  }
  return out;
};

/**
 * The handles a route's chain actually names, as identifiers rather than as text.
 *
 * `chain.includes("requireRecentReauth")` matched `requireRecentReauthSaying("...")` - a
 * different guard with a similar name - so a route that had lost the guard it was supposed to
 * carry still read as carrying one, and the case built on it could not fail. Reading the
 * identifiers and comparing them whole is the difference between "this name appears somewhere in
 * the text" and "this route calls this guard".
 */
export const chainHandles = (chain: string): string[] => {
  const handles = new Set<string>();
  // A call: `guard(...)`.
  for (const call of chain.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)) handles.add(call[1]);
  // A bare reference passed as middleware: `router.post("/a", userCsrf, handler)`.
  for (const bare of chain.matchAll(/(?:^|,)\s*([A-Za-z_$][\w$]*)\s*(?=,|\))/g)) handles.add(bare[1]);
  // `router` itself is the registration, not a guard it carries.
  handles.delete("router");
  return [...handles];
};

/**
 * The routes whose chain does not carry `guard`, or one of its `family`, as a handle of its own.
 *
 * The family is passed rather than implied, because two guards can be one guard: `requireRecentReauth`
 * and `requireRecentReauthSaying` both call `checkRecentReauth`, the second only choosing the
 * sentence it refuses in. Naming the family here keeps the rule visible - a third name has to be
 * added deliberately rather than joining by sharing a prefix.
 */
export const routesMissingGuard = (routes: Route[], guard: string, family: string[] = []): Route[] => {
  const accepted = [guard, ...family];
  return routes.filter((route) => !chainHandles(route.chain).some((handle) => accepted.includes(handle)));
};

/**
 * A sentence naming what is missing, for a failing case.
 *
 * The point is that the red says which route lost which guard, and which similarly-named handles
 * are still there - a reader at 2am should not have to open this file to learn that the route
 * carries `requireRecentReauthSaying` and the case wanted `requireRecentReauth`.
 */
export const missingGuardReport = (routes: Route[], guard: string, family: string[] = []): string => {
  const missing = routesMissingGuard(routes, guard, family);
  if (missing.length === 0) return `every route carries ${guard}`;
  return missing
    .map((route) => {
      const near = chainHandles(route.chain).filter((handle) => handle.toLowerCase().includes(guard.toLowerCase().slice(0, 8)));
      return `${route.where} ${route.method} ${route.path || "(no literal path)"} does not carry ${guard}${
        near.length ? `; it carries ${near.join(", ")}` : "; its chain carries no handle like it"
      }`;
    })
    .join("\n");
};
