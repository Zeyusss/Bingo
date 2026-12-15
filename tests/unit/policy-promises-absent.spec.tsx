/**
 * @jest-environment jsdom
 */
// Three promises the policy pages made that nothing in the product keeps. They had sat since
// 12 December, so they are removed here together with the guard that keeps them gone.
//
// 1. Seller purchase protection. The pages described a programme - eligibility steps, a
//    first-damaged-case allowance each year, a start date, "Bingo Payments" as a requirement - and
//    promised that a seller who qualified "will not be held responsible". There is no protection
//    state anywhere in the order service: no flag, no column, no branch. Every refund path writes a
//    reversal against the seller's own earning row, so the seller pays.
// 2. A buyer credit balance. Two sentences promised a refund "in the form of a Bingo Credit" when
//    the original method was unavailable. No buyer credit balance exists, so the case outcome the
//    policy promised had nowhere to be paid. A reference to a gift-card and credits policy pointed
//    at a page that has never existed.
// 3. A 365-day rule. "A case unresolved for more than 365 days is a late delivery and the only
//    acceptable resolution is a full refund" - there is no 365 anywhere in the order service, no
//    job, no timer, no branch.
//
// Comments are stripped before the scan: a comment that records what was removed is the point of
// the exercise, and a guard that reds on the history would push the next person to delete the
// reason instead of the sentence.
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "fs";
import * as ts from "typescript";
import { join } from "path";
import { tmpdir } from "os";
import React from "react";
import { render } from "@testing-library/react";

import SellerPolicyPage from "../../apps/user-ui/src/app/(routes)/policies/seller-policy/page";

const POLICIES = join(__dirname, "../..", "apps/user-ui/src/app/(routes)/policies");

const pages = (dir: string): string[] => {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...pages(path));
    else if (/\.tsx?$/.test(entry)) out.push(path);
  }
  return out;
};

/**
 * The page as a reader sees it: JSX and strings, with the comments taken out.
 *
 * Comments can only live in the trivia between tokens, so the file is parsed with TypeScript's own
 * lexer and only the gaps between tokens are touched: every token - a string holding "a // b", a
 * regex literal `/\/\//`, a template literal, a JSX text node, an apostrophe in prose - is copied
 * through untouched, and a comment is removed wherever it sits in a gap. Three earlier versions
 * each stripped the whole file with a rule and each hid live copy somewhere: a slash pair inside a
 * string ended the line early, an unclosed opener inside a string swallowed the next closer, and a
 * regex literal was read as a comment opener. A token is the one unit the language's lexer cannot
 * get wrong.
 */
export const stripComments = (src: string): string => {
  const file = ts.createSourceFile("policy.tsx", src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const tokens: Array<[number, number]> = [];
  const visit = (node: ts.Node): void => {
    const children = node.getChildren(file);
    if (children.length === 0) tokens.push([node.getStart(file), node.getEnd()]);
    else children.forEach(visit);
  };
  visit(file);
  tokens.sort((a, b) => a[0] - b[0]);
  // A gap holds trivia only - whitespace and comments - so a comment marker in one cannot be a
  // string, a regex or a URL, and stripping it cannot reach live copy.
  const stripTrivia = (gap: string): string =>
    gap.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
  let out = "";
  let cursor = 0;
  for (const [begin, end] of tokens) {
    if (begin > cursor) out += stripTrivia(src.slice(cursor, begin));
    out += src.slice(begin, end);
    cursor = Math.max(cursor, end);
  }
  return out + stripTrivia(src.slice(cursor));
};

const liveCopy = (file: string): string => stripComments(readFileSync(file, "utf8"));

const all = pages(POLICIES).map((file) => ({ file: file.slice(POLICIES.length + 1), text: liveCopy(file) }));

/**
 * The tree the guard reads: every page and component the buyer can see under `apps/user-ui/src`,
 * not only the policies tree.
 *
 * The promises were removed from the pages that made them, and the guard that keeps them gone was
 * scoped to those pages - so the same sentence re-added on a product page, a help page or the
 * footer stayed green. A promise is a promise wherever it is printed, and the scan reads one tree.
 *
 * Nothing is excluded. A directory exclusion is the thing that grows, and this one would have hidden
 * more than the coordinate it was written for: an SVG can carry buyer-visible prose in a `<title>`
 * or `<desc>`, and `assets/svgs` would have been skipped whole. The single collision - `365` inside a
 * path coordinate in `title-border.tsx` - is answered by the rule itself, which is a boundary, so
 * the asset is read like every other file and the number in it does not match.
 */
const USER_UI = join(__dirname, "../..", "apps/user-ui/src");

const everyPage = pages(USER_UI).map((file) => ({
  file: file.slice(USER_UI.length + 1),
  text: liveCopy(file),
}));

const offenders = (pattern: RegExp): string[] =>
  everyPage.filter((page) => pattern.test(page.text)).map((page) => page.file);

describe("the policy pages promise nothing the product does not do", () => {
  it("describes no purchase-protection programme", () => {
    expect(offenders(/Purchase Protection/i)).toEqual([]);
    expect(offenders(/will not be held responsible/i)).toEqual([]);
    expect(offenders(/held financially responsible/i)).toEqual([]);
    expect(offenders(/protected by Bingo/i)).toEqual([]);
  });

  it("promises no buyer credit and no gift card", () => {
    expect(offenders(/Bingo Credit/i)).toEqual([]);
    expect(offenders(/gift card/i)).toEqual([]);
    expect(offenders(/Gift Cards/i)).toEqual([]);
  });

  it("promises no 365-day rule", () => {
    // A boundary, not a bare number: `365` inside a longer number or a decimal is not the rule.
    // `title-border.tsx` holds `-7.36586` in an SVG path and the bare number read it as the promise.
    expect(offenders(/(?<![\d.])365(?![\d])/)).toEqual([]);
  });

  it("names no payment method or payment product the checkout does not have", () => {
    // Checkout takes a card (Stripe) or cash on delivery - CHECKOUT_PAYMENT_METHODS, two entries.
    expect(offenders(/PayPal/)).toEqual([]);
    expect(offenders(/Apple Pay/)).toEqual([]);
    expect(offenders(/Google Pay/)).toEqual([]);
    expect(offenders(/Vodafone Cash/)).toEqual([]);
    expect(offenders(/Bingo Payments/)).toEqual([]);
  });

  it("says instead who pays for a refund, on every page that used to promise otherwise", () => {
    const byFile = new Map(all.map((page) => [page.file, page.text]));
    // The seller policy and the cases page both state the rule the ledger keeps. The rule used to
    // have a page of its own, "Sellers and Refunds", which said nothing the seller policy does not
    // say: it is a section of that policy now, so the assertion reads it there.
    expect(byFile.get("seller-policy/page.tsx")).toMatch(/recoup the amount from your balance/i);
    expect(byFile.get("seller-policy/page.tsx")).toMatch(/does not run a seller protection programme/i);
    expect(byFile.get("cases/page.tsx")).toMatch(/taken off the seller/i);
    // The buyer page keeps the true half of the credit sentence.
    expect(byFile.get("buyer-policy/page.tsx")).toMatch(/go back to your original form of payment/i);
  });
});

describe("the guard reads the whole user UI, not only the policies tree", () => {
  it("scans pages and components outside the policies tree", () => {
    const files = everyPage.map((page) => page.file);
    // A product page and a shared component, so the widening is measured rather than assumed: a
    // scan that quietly fell back to the policies tree would pass every case above.
    expect(files).toContain("app/(routes)/products/page.tsx");
    expect(files.some((file) => file.startsWith("shared/components/"))).toBe(true);
    expect(files.length).toBeGreaterThan(all.length);
    // And the promise cases read that set: `offenders` names a non-policy page for a word every
    // page carries, so narrowing the scan back to the policies tree reds here rather than passing.
    expect(offenders(/Bingo/)).toContain("app/(routes)/products/page.tsx");
  });

  it("reads the vector assets and does not mistake a path coordinate for the rule", () => {
    // The rule is a boundary, not a directory exclusion. `title-border.tsx` holds `-7.36586` in a
    // path, which the bare number matched and a boundary does not - and an exclusion would have
    // grown to cover whatever else landed under that directory, including an svg carrying
    // buyer-visible prose in a `<title>` or `<desc>`.
    const files = everyPage.map((page) => page.file);
    expect(files).toContain("assets/svgs/title-border.tsx");
    expect(liveCopy(join(USER_UI, "assets/svgs/title-border.tsx"))).toMatch(/365/);
    expect(offenders(/(?<![\d.])365(?![\d])/)).toEqual([]);
    // Nothing is filtered out of the scan now that the exclusion is gone: the set is every file
    // under the tree, not a subset of it.
    expect(everyPage.length).toBe(pages(USER_UI).length);
  });

  it("catches a 365 sentence printed on a page, and not the same sentence in a comment", () => {
    // The rule is asserted through the scan rather than against a string: a page that prints the
    // sentence is an offender, and a page whose comment records it is not - which is the pair the
    // guard exists to tell apart. Written to a temporary directory so the check cannot be satisfied
    // by the sentence living in this file.
    const dir = mkdtempSync(join(tmpdir(), "promise-scan-"));
    const printed = join(dir, "printed-page.tsx");
    const commented = join(dir, "commented-page.tsx");
    writeFileSync(
      printed,
      'export default () => <p>A case unresolved for more than 365 days is a late delivery.</p>;\n',
    );
    writeFileSync(
      commented,
      "// A case unresolved for more than 365 days is a late delivery.\nexport default () => <p>ok</p>;\n",
    );
    const rule = /(?<![\d.])365(?![\d])/;
    try {
      expect(rule.test(liveCopy(printed))).toBe(true);
      expect(rule.test(liveCopy(commented))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the seller policy carries the merged rule", () => {
  it("mounts, and its refund section says who pays", () => {
    const { container } = render(React.createElement(SellerPolicyPage));
    expect(container.textContent).toContain("Who pays for a refund");
    expect(container.textContent).toContain("Bingo does not run a seller protection programme");
    // The section that named the programme in its label is gone with the programme.
    expect(container.textContent).not.toContain("Purchase Protection Program for Sellers");
  });
});

describe("the stripper the guard reads the pages with", () => {
  // The stripper is hand-written, so it is pinned by the lexical positions that broke the regexes
  // it replaced. Each of the first three used to hide live copy; the last two are the reason it
  // strips at all, and the reason an apostrophe in prose does not stop it.
  it("keeps a promise that follows a string holding a slash pair", () => {
    expect(stripComments('const s = "a // b"; const p = "Purchase Protection";')).toContain(
      "Purchase Protection",
    );
  });

  it("keeps a promise between an unclosed opener and a closer held in strings", () => {
    const src = 'const s = "a /* b";\nconst p = "Purchase Protection";\nconst t = "c */";\n';
    expect(stripComments(src)).toContain("Purchase Protection");
  });

  it("keeps a promise that follows a regex literal", () => {
    // The position that refused the third version: a slash pair inside a regex was read as a
    // comment opener, so the promise after it on the same line was invisible.
    expect(stripComments('const r = /\\/\\//; const p = "Purchase Protection";')).toContain(
      "Purchase Protection",
    );
  });

  it("keeps a promise that follows a template literal holding a slash pair", () => {
    expect(stripComments('const t = `a // b`; const p = "Purchase Protection";')).toContain(
      "Purchase Protection",
    );
  });

  it("keeps a promise that follows a URL, whose slashes are not a comment", () => {
    expect(
      stripComments('const u = "https://example.com/help"; const p = "Purchase Protection";'),
    ).toContain("Purchase Protection");
  });

  it("removes a comment that records the old promise, in JSX and in code", () => {
    const src =
      "const A = () => (<div>{/* Purchase Protection */}<span>ok</span></div>);\n// Purchase Protection\n";
    expect(stripComments(src)).not.toContain("Purchase Protection");
  });

  it("leaves an apostrophe in prose alone, so the comment after it is still removed", () => {
    const src = "<p>Bingo's rules</p>\n{/* Purchase Protection */}\n";
    expect(stripComments(src)).not.toContain("Purchase Protection");
  });
});

describe("the policies index", () => {
  it("links only to pages that exist", () => {
    // A card whose page was deleted is a 404 behind a promise, which is the same defect as a
    // sentence with no code behind it. The merged "Sellers and Refunds" page left one behind for
    // exactly as long as it took to write this.
    const index = readFileSync(join(POLICIES, "page.tsx"), "utf8");
    const hrefs = Array.from(index.matchAll(/href:\s*"(\/policies\/[a-z-]+)"/g)).map((m) => m[1]);
    expect(hrefs.length).toBeGreaterThan(5);
    const missing = hrefs.filter((href) => {
      const slug = href.replace("/policies/", "");
      try {
        return !statSync(join(POLICIES, slug, "page.tsx")).isFile();
      } catch {
        return true;
      }
    });
    expect(missing).toEqual([]);
  });
});
