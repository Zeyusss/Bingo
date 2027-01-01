// The surfaces that answer a failure all read it the same way, and this is the case that says so.
//
// The other cases in this cut drive `refusalSentenceOf` with each surface's fallback string, and that
// is a claim about the RULE, not about the surfaces: reverting one of them to the raw read it used to
// have left every one of them green. So this case reads the files listed in SURFACES and fails on a
// raw read - and the list is the enumeration, so a surface that answers a failure joins it here rather
// than being described as converted somewhere else (row 4396 was the sixth file and the fifth surface).
import fs from "fs";
import path from "path";

const ROOT = path.join(__dirname, "..", "..");
const SURFACES = [
  "apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page.tsx",
  "apps/seller-ui/src/app/(routes)/dashboard/withdrawals/PayoutDestinationArchive.tsx",
  "apps/seller-ui/src/app/(routes)/order/[id]/page.tsx",
  "apps/seller-ui/src/app/(routes)/settings/payments/page.tsx",
  // Row 4396: the help queue's load failure. It sat outside the cut that converted the four above and
  // kept the raw read, which is why the count in the prose was five files and four surfaces.
  "apps/seller-ui/src/app/(routes)/dashboard/help-requests/page.tsx",
];

// One entry, and it is the reader itself: `error-toast` is where the shared decision is implemented
// for the toast path, so it is the one file that must read the body. Every other surface imports the
// answer instead. An entry here is a claim that the file is the rule rather than a caller of it.
const IS_THE_RULE = new Set(["apps/seller-ui/src/utils/error-toast.ts"]);

const stripComments = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

const RAW_READ = /response\s*\??\.\s*data\s*\??\.\s*message/;

it("no seller surface reads a refusal's message directly, except the module that owns the rule", () => {
  const offenders: string[] = [];
  for (const file of [...SURFACES, ...IS_THE_RULE]) {
    const text = stripComments(fs.readFileSync(path.join(ROOT, file), "utf8"));
    if (!RAW_READ.test(text)) continue;
    if (IS_THE_RULE.has(file)) continue;
    offenders.push(file);
  }
  expect(offenders).toEqual([]);
});

it("and every surface that used to own a copy imports the shared reading", () => {
  // The other half: a file can pass the scan above by reading nothing at all, so each surface that
  // answers a failure has to name the module. The withdrawals page imports three of its exports and
  // the order page re-exports one, so the check is for the module path rather than a name.
  for (const file of SURFACES) {
    const text = fs.readFileSync(path.join(ROOT, file), "utf8");
    expect({ file, imports: /utils\/refusal"/.test(text) }).toEqual({ file, imports: true });
  }
});
