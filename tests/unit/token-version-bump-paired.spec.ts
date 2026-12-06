// The token version and the refresh keys end two different halves of a session:
// the bump ends the access tokens already in flight, the revoke ends the session
// that can mint new ones. A refresh token hands out an access token carrying the
// account's *current* version, so a bump with no revoke in front of it is
// decoration - the session refreshes straight back in, with the new version.
//
// This spec reads the bump sites out of the source instead of a list someone
// keeps up to date. A fifth bump site that ships without its revoke fails here on
// the day it lands, whether or not its author read the row that added the rule.

import fs from "fs";
import path from "path";

const ROOT = path.resolve(__dirname, "../..");
const SCAN_ROOTS = ["apps", "packages"];
const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "build", "coverage", ".turbo"]);

const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), out);
    } else if (/\.tsx?$/.test(entry.name) && !/\.(spec|test)\.tsx?$/.test(entry.name)) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
};

const SOURCES = SCAN_ROOTS.flatMap((root) => walk(path.join(ROOT, root)));

// The write that moves an account's session generation, in the shape every site
// uses: a value derived from the current one plus one.
const BUMP = /tokenVersion:\s*[^,}\n]*\+\s*1/g;
// A top-level declaration. Anything nested belongs to the declaration above it,
// which is the unit that has to be paired: the handler or the helper.
const BLOCK = /^(?:export\s+)?(?:const|let|var|function|async\s+function)\s+([A-Za-z0-9_]+)/gm;
const REVOKE = /(?:endAllSessionsOrFail|revokeAllRefreshTokens|revokeRefreshTokensFromCookies)\s*\(/;
const LOGOUT_CALL = /bumpTokenVersionFromCookies\s*\(/g;
const COOKIE_REVOKE = /revokeRefreshTokensFromCookies\s*\(/;

const blocksOf = (text: string) => {
  const blocks: { name: string; start: number; end: number }[] = [];
  for (const match of text.matchAll(BLOCK)) {
    blocks.push({ name: match[1], start: match.index as number, end: text.length });
  }
  blocks.forEach((block, index) => {
    if (index + 1 < blocks.length) block.end = blocks[index + 1].start;
  });
  return blocks;
};

const ownerOf = (blocks: { name: string; start: number; end: number }[], at: number) =>
  [...blocks].reverse().find((block) => block.start <= at);

type Site = { id: string; revokeBefore: boolean };

const bumpSites = (): Site[] => {
  const sites: Site[] = [];
  for (const file of SOURCES) {
    const text = fs.readFileSync(file, "utf8");
    const blocks = blocksOf(text);
    for (const match of text.matchAll(BUMP)) {
      const at = match.index as number;
      const owner = ownerOf(blocks, at);
      const start = owner?.start ?? 0;
      const end = owner?.end ?? text.length;
      const revokeAt = text.slice(start, end).search(REVOKE);
      sites.push({
        id: `${path.relative(ROOT, file)}:${owner?.name ?? "(top level)"}`,
        revokeBefore: revokeAt >= 0 && revokeAt < at - start,
      });
    }
  }
  return sites;
};

// The one bump that is not paired inside its own function: logout revokes the
// caller's refresh token in the route, before it calls the bump, which the third
// case here pins.
const LOGOUT_BUMP = "apps/auth-service/src/utils/logout-sessions.ts:bumpTokenVersionFromCookies";

const EXPECTED = [
  "apps/auth-service/src/controllers/auth/password.ts:sellerResetPassword",
  "apps/auth-service/src/controllers/auth/password.ts:updateSellerPassword",
  "apps/auth-service/src/controllers/auth/password.ts:updateUserPassword",
  "apps/auth-service/src/controllers/auth/password.ts:userResetPassword",
  LOGOUT_BUMP,
];

it("finds every place that moves a session generation", () => {
  expect(bumpSites().map((site) => site.id).sort()).toEqual([...EXPECTED].sort());
});

it("a bump is preceded by the revoke that ends the session it is meant to end", () => {
  const unpaired = bumpSites()
    .filter((site) => !site.revokeBefore && site.id !== LOGOUT_BUMP)
    .map((site) => site.id);
  expect(unpaired).toEqual([]);
});

it("the logout routes revoke the refresh tokens before they bump the version", () => {
  const offenders: string[] = [];
  for (const file of SOURCES) {
    const text = fs.readFileSync(file, "utf8");
    const blocks = blocksOf(text);
    for (const match of text.matchAll(LOGOUT_CALL)) {
      const at = match.index as number;
      const owner = ownerOf(blocks, at);
      const start = owner?.start ?? 0;
      const end = owner?.end ?? text.length;
      const revokeAt = text.slice(start, end).search(COOKIE_REVOKE);
      if (!(revokeAt >= 0 && revokeAt < at - start)) {
        offenders.push(`${path.relative(ROOT, file)}:${owner?.name ?? "(top level)"}`);
      }
    }
  }
  expect(offenders).toEqual([]);
});
