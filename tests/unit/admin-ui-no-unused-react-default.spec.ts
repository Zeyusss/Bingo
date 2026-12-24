// Row 2263: the admin console carried fifteen files whose `React` default import nothing used, and
// the specs type-check charges that to whichever branch next touches one of them - TS6133, printed
// as OWN_ERROR against a file the branch moved rather than broke. Measured on master before this
// cut: touching `dashboard/withdrawals/page.tsx` and one spec that imports it reports
//
//   2 error(s) in file(s) the changed specs import were NOT compared:
//     apps/admin-ui/src/app/dashboard/withdrawals/page.tsx (1),
//     apps/admin-ui/src/app/dashboard/withdrawals/ShopsWithoutALiveDestination.tsx (1)
//   OWN_ERROR ... Touched is not caused: the branch may have moved this file without adding the error.
//
// and with the imports dropped the same change reports `clean: 1 spec file(s), no error reported`.
// The fifteen were removed once; this case is what stops the sixteenth, because the cost of one is
// paid by somebody else's branch at the moment they touch the file.
//
// It reads the source rather than rendering it, and that is deliberate: the defect is an import that
// nothing uses, which no render can observe. The rule is the compiler's own - an automatic JSX
// runtime means `React` is only needed when the file names it.
import fs from "fs";
import path from "path";

const ROOT = path.resolve(__dirname, "../../apps/admin-ui/src");

const filesUnder = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return filesUnder(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });

/** The default import, in the three shapes this tree uses. */
const DEFAULT_IMPORT = /^import (React|\* as React)(, \{[^}]*\})? from ["']react["'];?$/m;

const importsReact = (source: string) => DEFAULT_IMPORT.test(source);
/** `React.` is the only way a file names the default import: JSX does not, under the automatic runtime. */
const usesReact = (source: string) => /\bReact\./.test(source.replace(DEFAULT_IMPORT, ""));

it("no admin-ui file imports React without naming it", () => {
  const offenders = filesUnder(ROOT)
    .filter((file) => {
      const source = fs.readFileSync(file, "utf8");
      return importsReact(source) && !usesReact(source);
    })
    .map((file) => path.relative(path.resolve(ROOT, "../.."), file));

  // Named rather than counted: a count is what this row is about.
  expect(offenders).toEqual([]);
});
