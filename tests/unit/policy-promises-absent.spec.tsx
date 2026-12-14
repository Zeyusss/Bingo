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
import { readFileSync, readdirSync, statSync } from "fs";
import * as ts from "typescript";
import { join } from "path";
import React from "react";
import { render } from "@testing-library/react";

import PurchiesPage from "../../apps/user-ui/src/app/(routes)/policies/purchies/page";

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

const offenders = (pattern: RegExp): string[] =>
  all.filter((page) => pattern.test(page.text)).map((page) => page.file);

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
    expect(offenders(/365/)).toEqual([]);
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
    // The seller page and the cases page both state the rule the ledger keeps.
    expect(byFile.get("purchies/page.tsx")).toMatch(/comes off the\s+seller|taken off the\s+seller/i);
    expect(byFile.get("cases/page.tsx")).toMatch(/taken off the seller/i);
    // The buyer page keeps the true half of the credit sentence.
    expect(byFile.get("buyer-policy/page.tsx")).toMatch(/go back to your original form of payment/i);
  });
});

describe("the rewritten seller page", () => {
  it("mounts, and its heading says what it is about", () => {
    const { container } = render(React.createElement(PurchiesPage));
    const heading = container.querySelector("h1");
    expect(heading?.textContent).toBe("Sellers and refunds");
    // The rail is drawn from the page's own sections, so a rewrite that forgot them would show an
    // empty contents panel rather than fail.
    expect(container.textContent).toContain("Who pays for a refund");
    expect(container.textContent).toContain("What Bingo expects of sellers");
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
