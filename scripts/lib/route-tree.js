"use strict";
// Read an app's page tree from its `src/app` directory, and answer whether a destination is a page
// that app serves.
//
// This is the judgement `tests/unit/recent-orders-links-resolve.spec.tsx` makes for one card,
// lifted out so a second caller does not re-implement it: the sweep the register asks for
// (todo-01M9WMH5JZDKAEANQMTBV7HZWJ) needs the same answer over every control, and a copy per
// caller is how the two copies drift.
//
// The rules it encodes are the App Router's, not a guess:
//   - a route group `(name)` adds no URL segment, and neither does a parallel route `@slot`;
//   - a private folder `_name` is not routable at all, so it adds no segment and no page;
//   - a dynamic segment `[id]` matches exactly one segment;
//   - a catch-all `[...name]` matches one or more, an optional catch-all `[[...name]]` zero or more;
//   - `page.*` is a page a person can land on; `route.*` is a handler, which answers a request but
//     is not a page, so a link to one is reported as such rather than as missing.
//
// What it deliberately does not do, said here rather than left for a caller to discover:
//   - it does not judge a destination that leaves the app. An absolute URL, `//host`, `mailto:` and
//     `tel:` come back as `leaves-the-app`, because the app's own tree cannot speak for another
//     origin. A caller that wants those held has to hold them itself;
//   - it does not resolve a relative target. `undefined/signup` - the shape a missing env var
//     produced in the user UI - is rooted at whatever page it sits on, which this function does not
//     know, so it comes back as `relative` rather than being guessed at;
//   - it does not decide whether a query key is one the page renders. `/profile?tab=Orders` is a
//     page; whether the page has a section for that tab is a second check, and the row says so:
//     existence is necessary and not sufficient. `search` comes back so that check can be built on
//     top of this one;
//   - it cannot see another app's tree. `/dashboard/events` resolves in admin-ui and 404s in
//     seller-ui, so the caller passes the tree of the app the control belongs to.

const fs = require("node:fs");
const path = require("node:path");

const PAGE = /^page\.(tsx|ts|jsx|js)$/;
const HANDLER = /^route\.(tsx|ts|jsx|js)$/;
const SKIP = new Set(["node_modules", ".next", "dist", "coverage"]);

/** Whether a folder name contributes a URL segment. A group and a parallel slot do not. */
const addsSegment = (name) => !name.startsWith("(") && !name.startsWith("@");

/**
 * Every route one app serves.
 *
 * @param {string} appDir absolute path to the app's `src/app` directory
 * @returns {{ pages: string[][], handlers: string[][], unreadable: string[] }}
 */
const routeTree = (appDir) => {
  const pages = [];
  const handlers = [];
  const unreadable = [];
  const walk = (dir, segments) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      // A directory the walk could not open is a hole, not an empty branch: say so and let the
      // caller decide, rather than reporting a tree that quietly lacks a page.
      unreadable.push(`${dir}: ${error && error.code ? error.code : String(error)}`);
      return;
    }
    const files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
    if (files.some((name) => PAGE.test(name))) pages.push(segments);
    if (files.some((name) => HANDLER.test(name))) handlers.push(segments);
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIP.has(entry.name)) continue;
      // A private folder is opted out of routing entirely, children included, so its subtree is
      // skipped rather than flattened - flattening it would land its pages on the parent's path.
      if (entry.name.startsWith("_")) continue;
      walk(path.join(dir, entry.name), addsSegment(entry.name) ? [...segments, entry.name] : segments);
    }
  };
  walk(appDir, []);
  return { pages, handlers, unreadable };
};

/** Whether one route's segments match one target's segments, with the dynamic forms above. */
const matches = (route, parts) => {
  for (let i = 0; i < route.length; i += 1) {
    const segment = route[i];
    if (segment === "[[...]]" || /^\[\[\.\.\..+\]\]$/.test(segment)) {
      // Optional catch-all: the rest of the path may be empty, so this route matches here.
      return true;
    }
    if (/^\[\.\.\..+\]$/.test(segment)) return parts.length > i;
    if (i >= parts.length) return false;
    if (/^\[.+\]$/.test(segment)) continue;
    if (segment !== parts[i]) return false;
  }
  return route.length === parts.length;
};

/**
 * What one destination is, relative to one app's tree.
 *
 * @param {{ pages: string[][], handlers: string[][] }} tree
 * @param {unknown} target the destination as written
 * @returns {{ verdict: "resolves" | "missing" | "not-a-page" | "leaves-the-app" | "relative" | "not-a-target", path: string, search: string, segments: string[] }}
 */
const resolveTarget = (tree, target) => {
  const raw = typeof target === "string" ? target.trim() : "";
  const base = { path: "", search: "", segments: [] };
  if (raw === "" || raw.startsWith("#")) return { verdict: "not-a-target", ...base };
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) || raw.startsWith("//")) {
    return { verdict: "leaves-the-app", ...base };
  }
  const [beforeHash] = raw.split("#");
  const [pathname, ...rest] = beforeHash.split("?");
  const search = rest.length > 0 ? `?${rest.join("?")}` : "";
  if (!pathname.startsWith("/")) return { verdict: "relative", path: pathname, search, segments: [] };
  const segments = pathname.split("/").filter(Boolean);
  const pages = tree && Array.isArray(tree.pages) ? tree.pages : [];
  const handlers = tree && Array.isArray(tree.handlers) ? tree.handlers : [];
  const resolved = { path: pathname, search, segments };
  if (pages.some((route) => matches(route, segments))) return { verdict: "resolves", ...resolved };
  if (handlers.some((route) => matches(route, segments))) return { verdict: "not-a-page", ...resolved };
  return { verdict: "missing", ...resolved };
};

module.exports = { routeTree, resolveTarget };
