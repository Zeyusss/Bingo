// The payout form's first field gets at least 260 of a 390 viewport.
//
// Case 94 in tests/ui/ui.mjs is the rendered measurement: it opens /dashboard/withdrawals at 390,
// opens the payout form and reads the first field's box. It measured 258 on 2bb02da6, and three
// paddings plus two borders make that number:
//
//   the page's own px-6        24
//   the "Ask for money" card   24   (p-6)
//   the form's panel           16   (p-4)
//   two 1px borders             2
//                              ---
//                              66 a side, so 390 - 132 = 258
//
// Every card in that chain nests inside the one before it, which is how a phone comes to spend 66
// pixels a side on padding and leaves the control that has to hold a rail name and a mask the
// rest. The page and its cards now take the mobile step the rest of the dashboard already uses
// (px-4 sm:px-6, p-4 sm:p-6, p-4 sm:p-5), which is 50 a side and 290 for the field, and changes
// nothing from 640 up.
//
// The browser case is the rendered proof. This pins the paddings that number is made of, the way
// payout-destination-picker-fits.spec.ts pins its class: a padding put back is one word in a diff
// and shows up an hour later as a red browser run. On the tree before this change both cases here
// fail, and the second one fails with the 258 case 94 reports.
//
// What it does not cover: the field's right edge against the viewport, which case 94 also asserts,
// and any box this arithmetic does not see - the panel is the last one before the field today, and
// a wrapper added between them would make this sum a claim about the wrong chain.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PAGE = join(
  process.cwd(),
  "apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page.tsx",
);
const DASHBOARD_LAYOUT = join(
  process.cwd(),
  "apps/seller-ui/src/app/(routes)/dashboard/layout.tsx",
);
const ROOT_CSS = join(process.cwd(), "apps/seller-ui/src/styles/root.css");

/** The class attribute whose value contains `at`, read from the source around that index. */
const classAttributeAround = (source: string, at: number): string => {
  const start = source.lastIndexOf('className="', at);
  const end = source.indexOf('"', at);
  if (start < 0 || end < 0) throw new Error(`cannot read a class attribute around offset ${at}`);
  return source.slice(start + 'className="'.length, end);
};

/** The class attribute of the one element carrying `fragment`. */
const classesCarrying = (source: string, fragment: string): string => {
  const at = source.indexOf(fragment);
  if (at < 0) throw new Error(`the page has no class attribute carrying "${fragment}"`);
  return classAttributeAround(source, at);
};

/**
 * The horizontal padding a class attribute applies at 390, in pixels.
 *
 * Only unprefixed utilities count: the smallest breakpoint is sm (640), so anything behind a
 * variant is not on at 390. `px-*` wins over `p-*` on one element, as it does in CSS.
 */
const horizontalPadding = (classes: string): number => {
  let padding = 0;
  for (const token of classes.split(/\s+/)) {
    if (!token || token.includes(":")) continue;
    const match = /^p([xy]?)-(\d+(?:\.\d+)?)$/.exec(token);
    if (!match || match[1] === "y") continue;
    padding = Number(match[2]) * 4;
  }
  return padding;
};

describe("the payout form's first field at 390", () => {
  const source = readFileSync(PAGE, "utf8");
  const page = classesCarrying(source, "max-w-5xl");
  const panel = classesCarrying(source, "sm:col-span-2 rounded-xl border border-gray-200 bg-gray-50");
  // Located by the heading it holds rather than by its padding, so the arithmetic below reads the
  // card's real classes on any tree: a spec that could only find the fixed card would go red with
  // "no such class" instead of with the width it exists to measure.
  const askAt = source.indexOf("Ask for money");
  if (askAt < 0) throw new Error("the withdrawals page no longer has an 'Ask for money' card");
  const card = classAttributeAround(
    source,
    source.lastIndexOf("rounded-2xl border border-gray-200 bg-white", askAt),
  );

  it("gives the page and the card that holds the form the mobile step", () => {
    expect(page).toContain("px-4");
    expect(page).toContain("sm:px-6");
    expect(card).toContain("p-4");
    expect(card).toContain("sm:p-6");
  });

  it("gives the shell's scrollport no padding of its own", () => {
    // admin-ui imports its token stylesheet from app/global.css and AdminShell.tsx:40 spends it,
    // so that shell really does pad 32 a side. user-ui imports its copy from
    // shared/widgets/Header.tsx:9, and nothing in user-ui reads the token. seller-ui's stylesheet
    // is imported by exactly one file - shared/components/box/index.tsx - and nothing imports that
    // component, so the token never reached the bundle here and the declaration on the scrollport
    // was a line that resolved to nothing.
    //
    // Seller's shell padding of 0 is correct, because every dashboard page carries its own -
    // 16px at the smallest - so the field's 290 in a 390 viewport is the page's own 100 and
    // nothing else. What would be wrong is importing the stylesheet to "fix" the dead token: the
    // shell would then spend 32 a side on every dashboard page and the field would be 226, under
    // the 260 floor. That is the divergence, and it is why this case holds the scrollport rather
    // than recommending an import.
    const layout = readFileSync(DASHBOARD_LAYOUT, "utf8");
    const at = layout.indexOf("data-scroll-container");
    expect(at).toBeGreaterThan(0);
    // Everything after the marker is inside the scrollport - the drawer spacer, the banner, the
    // page itself - so a padding utility anywhere in the shell's own subtree trips this. The
    // recovery branch above the shell carries px-4 and p-8 on a full-screen panel and is correct
    // code, which is why the scan starts at the marker rather than at the top of the file.
    // Comments are stripped before the scan, so a sentence that mentions padding does not red the
    // case; only a declaration does. JSX block comments and line comments are the two forms here.
    // JSX block comments, and line comments that are not the `//` of a URL: stripping a URL's
    // slashes would take the rest of its line with it, and a declaration on that line would then
    // be invisible to the scan below - a blind scan passes. Measured: a padding declared after
    // `url(https://...)` was invisible to the first version of this stripper and is visible now.
    //
    // Known residual, not a blocker: a protocol-relative URL - `url(//cdn.example.com/x)` - is
    // still eaten, because its `//` is preceded by `(` rather than `:`. Neither file in this cut
    // carries one, and `grep -rn "url(//" apps/seller-ui/src` returns nothing. If one appears in
    // the shell, widen this to "a `//` at the start of a trimmed line is a comment, and nothing
    // else is", and the trailing-comment probe above has to be re-run.
    const shell = layout
      .slice(at)
      .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
      .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
    // The scrollport's opening tag, so an attribute check cannot answer about a child. Matching
    // the first `className="` in the whole slice reported the drawer spacer's `h-12` and
    // `md:hidden` as the scrollport's own classes when the scrollport carried none - and that is
    // also how the empty-subject throw below became unreachable. The subject has to be the
    // element, not the file.
    //
    // Cutting at the first `>` is exact for this tag as written: no attribute value here contains
    // one. A `>` that appears inside a value later would truncate the tag early, and both checks
    // below then throw rather than pass - the failure direction this case wants.
    const tagEnd = shell.indexOf(">");
    if (tagEnd < 0) {
      throw new Error(
        "the dashboard shell's scrollport opening tag carries no `>` after " +
          "data-scroll-container, so this case cannot tell the tag from the rest of the shell. " +
          "Read the new form and say in this case where the tag ends.",
      );
    }
    const tag = shell.slice(0, tagEnd + 1);
    // A throw, not an assertion: if the inline style is ever replaced by a class, the tag carries
    // no style object and an assertion on an empty subject passes every regex. The check is
    // structural and on the tag - `style={{` as an attribute, not as text somewhere in the file.
    // A substring answers "this text exists", not "this element carries it": renaming the
    // attribute to `data-style={{` left a substring check green, and that is the same defect as
    // reading a child's className as the scrollport's.
    if (!/(?<![\w-])style=\{\{/.test(tag)) {
      throw new Error(
        "the dashboard shell's scrollport no longer carries an inline style object, so this case " +
          "cannot see what it declares. Read the new form and say in this case how the shell's " +
          "padding is expressed before trusting it - an empty subject passes every regex. If the " +
          "style object is still there, an attribute before it now contains a `>`, which cut the " +
          "tag short; fix the cut rather than the style.",
      );
    }
    // The third route to a padded scrollport is a class whose rule lives in a stylesheet: a class
    // added here with `padding: 2rem` in global.css would put the field at 226 and no scan of this
    // file could see it. A check cannot see what its subject cannot express - so the class list is
    // pinned instead, and an unknown class throws with its own name and with both ways out: a
    // guard that names no way to clear it is a guard the next person disables. Reading the
    // stylesheet would mean parsing cascade, specificity and media queries and being wrong quietly
    // about them, and global.css carries fifteen padding declarations for other elements, so a
    // blanket scan there would red on a correct tree.
    const classAttribute = /className="([^"]*)"/.exec(tag);
    if (!classAttribute) {
      throw new Error(
        "the dashboard shell's scrollport opening tag carries no className, so this case cannot " +
          "see what classes it applies. Restore the className, or read the new form and add it to " +
          "this case before trusting this check.",
      );
    }
    const carried = classAttribute[1].trim().split(/\s+/).filter(Boolean);
    const allowedClasses = ["overflow-x-hidden", "overflow-y-auto"];
    const added = carried.filter((name) => !allowedClasses.includes(name));
    if (added.length > 0) {
      throw new Error(
        `the dashboard shell's scrollport carries ${added.join(", ")} beyond its two overflow ` +
          "utilities, and a class's rules live in a stylesheet this case cannot read. If this " +
          "class declares no horizontal padding, add it to `allowedClasses` here and say in this " +
          "case what it does; if it declares horizontal padding, it takes 32 a side off the " +
          "field's 390 budget and puts it at 226, under the 260 floor - re-measure case 94 at 390 " +
          "and take that much off the page's own padding.",
      );
    }
    // `y`, `t` and `b` are deliberately absent: vertical padding cannot narrow the field, and a
    // class that matched them would fire on correct code - which is how a guard gets routed
    // around. The horizontal forms are p- (both sides), px-, and the four logical one-sided ones:
    // pl, pr, ps (start) and pe (end). `py-8` stays green here, which is the descendants' scan:
    // on the scrollport itself the class list above is pinned, so any class there throws - that
    // throw claims only that the class's rules are outside this case's sight, not that they pad.
    const declared = /padding/.test(shell)
      ? "a padding property"
      : /\bp[xlrse]?-\d/.test(shell)
        ? "a padding utility"
        : null;
    if (declared) {
      throw new Error(
        `the dashboard shell's scrollport now declares ${declared}, and every dashboard page already ` +
          "carries its own padding. At 390 the shell takes twice itself off the payout field's budget: " +
          "32 a side makes the field 226, under the 260 floor. Re-measure case 94 in tests/ui/ui.mjs at " +
          "390 and take that much off the page's own padding before landing this.",
      );
    }
    expect(layout).not.toContain("--content-padding");
    expect(readFileSync(ROOT_CSS, "utf8")).not.toContain("--content-padding");
  });

  it("leaves at least 260 of the 390 viewport for the field", () => {
    // The card and the panel carry a 1px border each; nothing else in the chain has one.
    const borders = 2;
    const perSide =
      horizontalPadding(page) + horizontalPadding(card) + horizontalPadding(panel) + borders;
    const field = 390 - 2 * perSide;
    // 65 a side is the most this viewport can spend and still pass. The tree before this change
    // spent 66, which is the 258 case 94 measured.
    expect(perSide).toBeLessThanOrEqual(65);
    expect(field).toBeGreaterThanOrEqual(260);
  });
});
