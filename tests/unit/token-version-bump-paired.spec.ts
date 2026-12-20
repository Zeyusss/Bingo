// The token version and the refresh keys end two different halves of a session:
// the bump ends the access tokens already in flight, the revoke ends the session
// that can mint new ones. A refresh token hands out an access token carrying the
// account's *current* version, so a bump with no revoke in front of it is
// decoration - the session refreshes straight back in, with the new version.
//
// The checker below reads the bump sites out of the source instead of a list
// someone keeps up to date, and it is tested against fixtures at the bottom: a
// bump with no revoke, a revoke for another account, and a revoke inside a branch
// that may never run all have to be caught, or a clean scan over the real tree
// means nothing.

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

type Source = { path: string; text: string };

const tree = (): Source[] =>
  SCAN_ROOTS.flatMap((root) => walk(path.join(ROOT, root))).map((file) => ({
    path: path.relative(ROOT, file),
    text: fs.readFileSync(file, "utf8"),
  }));

// The write that moves an account's session generation, in every spelling the
// codebase can use: read-then-write, Prisma's own increment, and the shared helper
// the four password paths call. The helper is not accepted on its name: the
// capture is the row it is handed, which is the account the revoke has to name, so
// a call to a helper that moves something else fails the same checks a bump does.
// What this cannot see is a bump that was removed altogether - there is nothing to
// match - which is why the first test pins the exact list of sites.
const BUMP =
  /tokenVersion:\s*(?:\{\s*increment:\s*1\s*\}|tokenVersionBump\(\s*([A-Za-z0-9_]+)\s*\)|([^,}\n]*)\+\s*1)/g;
// A top-level declaration. Anything nested belongs to the declaration above it,
// which is the unit that has to be paired: the handler or the helper. Nested
// function bodies are not separate units - see the known limit in the PR body.
const BLOCK = /^(?:export\s+)?(?:const|let|var|function|async\s+function)\s+([A-Za-z0-9_]+)/gm;
const REVOKE =
  /(?:endAllSessionsOrFail|revokeAllRefreshTokens|revokeRefreshTokensFromCookies)\s*\(([^)]*)\)/g;
// The sweep after the write, for a login that landed between the two.
const STRAY = /endStraySessionsAfterWrite\s*\(([^)]*)\)/g;
const UPDATE = /prisma\.[A-Za-z]+\.update\s*\(/g;
// The id the write targets, when the where clause names one.
const WHERE_ID = /where:\s*\{\s*(?:id\s*:\s*([A-Za-z0-9_]+)|id\s*[,}])/;
// The account row the bump reads its current version from, when it reads one.
const ACCOUNT_VAR = /([A-Za-z0-9_]+)\.tokenVersion/;

const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const lineIndent = (text: string, at: number) => {
  const start = text.lastIndexOf("\n", at - 1) + 1;
  return (/^[ \t]*/.exec(text.slice(start)) as RegExpExecArray)[0];
};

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

// The one bump that is not paired inside its own function: logout revokes the
// caller's refresh token in the route, before it calls the bump, which the last
// case here pins.
const LOGOUT_BUMP = "apps/auth-service/src/utils/logout-sessions.ts:bumpTokenVersionFromCookies";

type Audit = { sites: string[]; unpaired: string[] };

const audit = (sources: Source[]): Audit => {
  const sites: string[] = [];
  const unpaired: string[] = [];

  for (const source of sources) {
    const text = source.text;
    const blocks = blocksOf(text);

    for (const bump of text.matchAll(BUMP)) {
      const at = bump.index as number;
      const owner = ownerOf(blocks, at);
      const id = `${source.path}:${owner?.name ?? "(top level)"}`;
      sites.push(id);
      if (id === LOGOUT_BUMP) continue;

      const start = owner?.start ?? 0;
      const end = owner?.end ?? text.length;
      const before = text.slice(start, at);

      // What the write targets: the account row it bumped, and the id in its
      // where clause when there is one. A revoke for any other account leaves
      // this one's session alive, so it does not count.
      const accountVar = bump[1]
        ? [bump[1], bump[1]]
        : ACCOUNT_VAR.exec(bump[2] ?? bump[0]);
      const update = [...before.matchAll(UPDATE)].pop();
      const whereId = update ? WHERE_ID.exec(text.slice(start + (update.index as number), at)) : null;
      const targets = new Set<string>();
      if (accountVar) targets.add(`${accountVar[1]}.id`);
      if (whereId) targets.add(whereId[1] ?? "id");

      // The write is the statement the revoke has to share a block with: a revoke
      // indented inside an if or a catch may never run, and text order alone would
      // accept it.
      const writeIndent = update ? lineIndent(text, start + (update.index as number)) : null;

      const namesTarget = (args: string) =>
        [...targets].some((target) =>
          new RegExp(`(^|[^\\w.])${escapeRe(target)}(?![\\w.])`).test(args),
        );

      const paired = [...before.matchAll(REVOKE)].some((revoke) => {
        const sameBlock =
          writeIndent !== null && lineIndent(text, start + (revoke.index as number)) === writeIndent;
        return namesTarget(revoke[1] ?? "") && sameBlock;
      });

      // And the same account is swept again after the write, for a login that
      // landed between the two and left a key the first scan had already passed.
      const after = text.slice(at, end);
      const sweptAfter = [...after.matchAll(STRAY)].some((call) => {
        const sameBlock = writeIndent !== null && lineIndent(text, at + (call.index as number)) === writeIndent;
        return namesTarget(call[1] ?? "") && sameBlock;
      });

      if (!paired || !sweptAfter) unpaired.push(id);
    }
  }

  return { sites, unpaired };
};

// The admin second factor's three flows are here because they are real bump sites: enrolling a
// factor, replacing it, and issuing new recovery codes each end every session of the account, and
// the admin then gets a fresh session minted with the methods it just proved. They were added to
// this census when the cut that introduced them broke its second case - the census found them,
// which is the argument for keeping it rather than relaxing it.
const EXPECTED = [
  "apps/auth-service/src/controllers/auth/admin-mfa.ts:confirmAdminTotpEnrolment",
  "apps/auth-service/src/controllers/auth/admin-mfa.ts:confirmAdminTotpReplacement",
  "apps/auth-service/src/controllers/auth/admin-mfa.ts:regenerateAdminRecoveryCodes",
  "apps/auth-service/src/controllers/auth/password.ts:sellerResetPassword",
  "apps/auth-service/src/controllers/auth/password.ts:updateSellerPassword",
  "apps/auth-service/src/controllers/auth/password.ts:updateUserPassword",
  "apps/auth-service/src/controllers/auth/password.ts:userResetPassword",
  LOGOUT_BUMP,
];

it("finds every place that moves a session generation", () => {
  expect(audit(tree()).sites.sort()).toEqual([...EXPECTED].sort());
});

it("a bump is preceded by the revoke that ends the same account's session", () => {
  expect(audit(tree()).unpaired).toEqual([]);
});

// The checker has to catch the shapes it is meant to catch, or the clean result
// above is a property of the matcher and not of the code.
describe("the checker", () => {
  const fixture = (text: string): Source[] => [{ path: "fixture.ts", text }];

  const paired = (
    revoke: string,
    bump: string,
    after = 'await endStraySessionsAfterWrite("user", userId);',
  ) => `
export const changeIt = async (user: { id: string; tokenVersion?: number }, userId: string) => {
  ${revoke}
  await prisma.users.update({
    where: { id: userId },
    data: { password: "x", tokenVersion: ${bump} },
  });
  ${after}
};
`;

  it("accepts the read-then-write spelling when it is paired", () => {
    const result = audit(fixture(paired('await endAllSessionsOrFail("user", user.id);', "(user.tokenVersion ?? 0) + 1")));
    expect(result.unpaired).toEqual([]);
  });

  it("accepts Prisma's increment spelling when it is paired", () => {
    const result = audit(fixture(paired('await endAllSessionsOrFail("user", userId);', "{ increment: 1 }")));
    expect(result.sites).toEqual(["fixture.ts:changeIt"]);
    expect(result.unpaired).toEqual([]);
  });

  it("accepts the helper spelling when it is paired", () => {
    const result = audit(fixture(paired('await endAllSessionsOrFail("user", userId);', "tokenVersionBump(user)")));
    expect(result.sites).toEqual(["fixture.ts:changeIt"]);
    expect(result.unpaired).toEqual([]);
  });

  it("flags the helper spelling when the revoke is missing", () => {
    // The new spelling gets the same scrutiny as the old one, not a pass for
    // matching: a helper call with no revoke in front of it is still unpaired.
    const result = audit(fixture(paired("// no revoke here", "tokenVersionBump(user)")));
    expect(result.unpaired).toEqual(["fixture.ts:changeIt"]);
  });

  it("flags the helper spelling when the revoke names another account", () => {
    // And it is paired against the row the helper is handed, not against whatever
    // id happens to be in scope: a revoke for another account leaves this one's
    // session alive.
    const result = audit(fixture(paired('await endAllSessionsOrFail("user", other.id);', "tokenVersionBump(user)")));
    expect(result.unpaired).toEqual(["fixture.ts:changeIt"]);
  });

  it("does not count a write that leaves the version alone", () => {
    // A dropped bump is invisible to the pairing check - there is nothing to pair
    // - so it is caught by the site list the first two tests pin. A scanner that
    // quietly stopped matching here would report a clean tree and catch nothing,
    // which is why this case exists rather than a comment saying it does.
    const text = `
export const changeIt = async (user: { id: string; tokenVersion?: number }, userId: string) => {
  await endAllSessionsOrFail("user", userId);
  await prisma.users.update({
    where: { id: userId },
    data: { password: "x" },
  });
  await endStraySessionsAfterWrite("user", userId);
};
`;
    expect(audit(fixture(text)).sites).toEqual([]);
  });

  it("does not accept a helper by its name alone", () => {
    // `tokenVersionGuard` is the compare-and-set logout uses. It is a guard, not a
    // bump, and a call to it must not be read as one.
    const text = `
export const changeIt = async (user: { id: string; tokenVersion?: number }, userId: string) => {
  await endAllSessionsOrFail("user", userId);
  await prisma.users.update({
    where: { id: userId },
    data: { password: "x", tokenVersion: tokenVersionGuard(user, 0) },
  });
  await endStraySessionsAfterWrite("user", userId);
};
`;
    expect(audit(fixture(text)).sites).toEqual([]);
  });

  it("flags a bump with no revoke in front of it", () => {
    const result = audit(fixture(paired("// no revoke here", "{ increment: 1 }")));
    expect(result.unpaired).toEqual(["fixture.ts:changeIt"]);
  });

  it("flags a revoke for another account", () => {
    const result = audit(fixture(paired('await endAllSessionsOrFail("user", other.id);', "{ increment: 1 }")));
    expect(result.unpaired).toEqual(["fixture.ts:changeIt"]);
  });

  it("flags a write with no sweep after it", () => {
    const result = audit(
      fixture(paired('await endAllSessionsOrFail("user", userId);', "{ increment: 1 }", "// nothing after the write")),
    );
    expect(result.unpaired).toEqual(["fixture.ts:changeIt"]);
  });

  it("flags a revoke in a branch that may never run", () => {
    const text = `
export const changeIt = async (flag: boolean, userId: string) => {
  if (flag) {
    await endAllSessionsOrFail("user", userId);
  }
  await prisma.users.update({
    where: { id: userId },
    data: { password: "x", tokenVersion: { increment: 1 } },
  });
  await endStraySessionsAfterWrite("user", userId);
};
`;
    expect(audit(fixture(text)).unpaired).toEqual(["fixture.ts:changeIt"]);
  });
});

// The logout bump is paired by its caller, so the caller's order is what gets
// pinned: the same cookies go to the revoke before they go to the bump.
const LOGOUT_CALL = /bumpTokenVersionFromCookies\s*\(([^)]*)\)/g;
const COOKIE_REVOKE = /revokeRefreshTokensFromCookies\s*\(([^)]*)\)/g;

const unpairedLogoutRoutes = (sources: Source[]): string[] => {
  const offenders: string[] = [];
  for (const source of sources) {
    const blocks = blocksOf(source.text);
    for (const call of source.text.matchAll(LOGOUT_CALL)) {
      const at = call.index as number;
      const owner = ownerOf(blocks, at);
      const start = owner?.start ?? 0;
      const before = source.text.slice(start, at);
      const args = (call[1] ?? "").trim();
      const revokedFirst = [...before.matchAll(COOKIE_REVOKE)].some(
        (revoke) => (revoke[1] ?? "").trim() === args,
      );
      if (!revokedFirst) offenders.push(`${source.path}:${owner?.name ?? "(top level)"}`);
    }
  }
  return offenders;
};

it("the logout routes revoke the same cookies before they bump the version", () => {
  expect(unpairedLogoutRoutes(tree())).toEqual([]);
});

it("the logout checker flags a route that bumps first", () => {
  const text = `
export const logout = async (req: any, res: any) => {
  const { failed } = await bumpTokenVersionFromCookies(req.cookies);
  await revokeRefreshTokensFromCookies(req.cookies);
};
`;
  expect(unpairedLogoutRoutes([{ path: "route.ts", text }])).toEqual(["route.ts:logout"]);
});
