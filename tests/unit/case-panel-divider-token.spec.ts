// The case panel's dividers were 1.55:1 against the panel they sit on, and they are the only thing
// separating one block of that panel from the next: the refusal sentence, the confirm box that
// raised it and the "Refund the buyer" heading below are all one run of text without them. A
// boundary doing structural work asks for 3:1 (WCAG 2.1 SC 1.4.11), and gray-700 measured under it
// on the rendered page - 1.55:1 at the gradient's dark end, 1.48:1 at its light end.
//
// The fix is a named rule rather than a lighter grey typed in ten places, because the number that
// matters is a ratio against a surface, not a colour: the panel is `bg-gray-800/80`, so the surface
// is 80% of gray-800 composited over the order page's gradient, and it moves when either changes.
// So this case does not assert a hex value. It reads the token, reads the panel and the page from
// source, composites the two gradient ends, and asserts the ratio on both - which is why a surface
// that changes colour, or a token that gets lighter, reds here instead of shipping quietly.
//
// The palette comes from tailwindcss/colors, the package's own table, rather than from literals in
// this file: a case that hard-coded #1f2937 would keep passing if the scale ever moved under it.
import fs from "fs";
import path from "path";
import colors from "tailwindcss/colors";

const ROOT = path.join(__dirname, "../..");
const ORDER_DIR = path.join(ROOT, "apps/admin-ui/src/app/order/[id]");
const PANEL = path.join(ORDER_DIR, "CaseRefundPanel.tsx");
const REFUSALS = path.join(ORDER_DIR, "RefundRecordRefusals.tsx");
const PAGE = path.join(ORDER_DIR, "page.tsx");
const TOKENS = path.join(ROOT, "apps/admin-ui/src/styles/root.css");
const TAILWIND = path.join(ROOT, "apps/admin-ui/tailwind.config.js");

const read = (file: string) => fs.readFileSync(file, "utf8");

// ─── Colour arithmetic, sRGB as CSS composites it ───────────────────────────

type Rgb = [number, number, number];

const hex = (value: string): Rgb => {
  const clean = value.trim().replace("#", "");
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as Rgb;
};

const channel = (value: number): number => {
  const c = value / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};

const luminance = ([r, g, b]: Rgb): number =>
  0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);

const contrast = (a: Rgb, b: Rgb): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

// CSS composites a translucent colour over what is behind it in sRGB, per channel, with no gamma
// correction - which is why this is a plain weighted sum and not a blend in linear light.
const over = (front: Rgb, alpha: number, back: Rgb): Rgb =>
  front.map((value, i) => Math.round(value * alpha + back[i] * (1 - alpha))) as Rgb;

// ─── What the page and the panel actually say ───────────────────────────────

// The scale as a plain lookup, keyed by the step the class names. Typed this way because the
// package's own type is a union of literal keys, and indexing it with a step read out of a class
// is a cast the compiler refuses - correctly, since a class could name a step the scale does not
// have. A missing step throws rather than measuring a colour this file invented.
const GRAY: Record<string, string> = colors.gray as unknown as Record<string, string>;
const tailwindGray = (step: string): Rgb => {
  const value = GRAY[step];
  if (!value) throw new Error(`tailwindcss/colors has no gray.${step}, so the class names a colour the scale does not have`);
  return hex(value);
};

// The token's value, from the file that defines it. A token with no value is a finding rather than
// a default, so this throws instead of falling back to something this file would have to invent.
const divider = (): Rgb => {
  const found = /--divider-on-dark:\s*(#[0-9a-fA-F]{3,8})\s*;/.exec(read(TOKENS));
  if (!found) throw new Error("apps/admin-ui/src/styles/root.css defines no --divider-on-dark");
  return hex(found[1]);
};

// The panel's own surface: `bg-gray-800/80` on the refund panel, read rather than assumed, with the
// alpha the class carries. A panel that stops being translucent reds the composite assertion below
// with the reason in its message rather than measuring a surface that no longer exists.
const panelSurface = (): { base: Rgb; alpha: number } => {
  const found = /bg-gray-(\d{2,3})\/(\d{2,3})/.exec(read(PANEL));
  if (!found) throw new Error("CaseRefundPanel.tsx no longer paints a translucent gray-* surface");
  return { base: tailwindGray(found[1]), alpha: Number(found[2]) / 100 };
};

// The page behind the panel: a gradient, so there are two ends and the panel sits somewhere between
// them. Both ends are measured; the assertion is on both, because which end applies depends on where
// on the page the reader has scrolled.
//
// WHICH gradient, though, is the whole of this helper. The order page paints more than one: the
// loading, error and not-found wrappers each return their own `from-gray-900 to-gray-800`, and the
// page the panel is actually drawn on is `from-gray-950 to-gray-900` on the wrapper that contains
// `<main>`. Reading the first `from-gray-*` in the file therefore measured the loading wrapper - a
// surface the panel is never drawn on - and it passed, because 900-to-800 is the *tighter* pair:
// composited over gray-800 the panel is rgb(31,41,55) and the rule is 3.04:1, a margin of 0.04, so
// the case was conservative by accident and a later lightening of the real wrapper would have been
// invisible to it. The wrapper read here is the last `bg-gradient-to-br` above `<main>`, and the
// case below pins that it is not the first one in the file.
type Backdrop = { from: Rgb; to: Rgb; at: number; firstAt: number };

const backdrop = (): Backdrop => {
  const text = read(PAGE);
  const mainAt = text.indexOf("<main");
  if (mainAt === -1) {
    throw new Error("the order page no longer renders a <main> for the panel to sit in");
  }

  const before = text.slice(0, mainAt);
  const marks = [...before.matchAll(/bg-gradient-to-br/g)].map((match) => match.index ?? -1);
  const at = marks[marks.length - 1];
  if (at === undefined || at < 0) {
    throw new Error("the order page paints no bg-gradient-to-br wrapper above <main>");
  }

  // The opening tag the class sits in, read whole, so the from/to are this wrapper's own rather
  // than whichever gradient happens to be nearest in the file.
  const tag = before.slice(before.lastIndexOf("<", at), before.indexOf(">", at));
  const from = /from-gray-(\d{2,3})/.exec(tag);
  const to = /to-gray-(\d{2,3})/.exec(tag);
  if (!from || !to) {
    throw new Error("the wrapper above <main> no longer paints a from-gray/to-gray gradient");
  }

  return { from: tailwindGray(from[1]), to: tailwindGray(to[1]), at, firstAt: marks[0] ?? -1 };
};

describe("the divider token against the surface it is drawn on", () => {
  it("clears 3:1 at both ends of the page gradient", () => {
    const { base, alpha } = panelSurface();
    const ends = backdrop();
    const rule = divider();

    for (const [name, back] of [["dark end", ends.from], ["light end", ends.to]] as const) {
      const surface = over(base, alpha, back);
      const ratio = contrast(rule, surface);
      // The message carries the numbers, so a failure reads as a measurement rather than as "the
      // colour changed": this is the figure the row was argued with. Thrown rather than passed to
      // expect, because this repo's expect takes one argument and a bare `toBeGreaterThanOrEqual`
      // failure prints two numbers with nothing saying which surface produced them.
      if (ratio < 3) {
        throw new Error(
          `${name}: divider rgb(${rule}) on composited rgb(${surface}) is ${ratio.toFixed(2)}:1, ` +
            "under the 3:1 a structural boundary asks for",
        );
      }
      expect(ratio).toBeGreaterThanOrEqual(3);
    }
  });

  it("measures the wrapper <main> sits in, not the first gradient in the file", () => {
    const { at, firstAt } = backdrop();

    // The page paints an earlier gradient - the loading, error and not-found wrappers - and that is
    // what this case used to measure. Reading the first match again would put `at` back on it, so
    // the assertion is that the wrapper read is a later one, not that some colour is some value.
    expect(firstAt).toBeGreaterThan(-1);
    expect(firstAt).toBeLessThan(at);
  });

  it("is the token the tailwind config names, so the class exists at all", () => {
    // A class no config generates is a class the browser drops, which would leave the dividers
    // whatever the border colour was before this cut.
    expect(read(TAILWIND)).toContain("'divider-on-dark': 'var(--divider-on-dark)'");
    expect(read(TOKENS)).toContain("--divider-on-dark:");
  });
});

describe("every structural divider in the order screens", () => {
  const structural = () => [
    { file: "CaseRefundPanel.tsx", text: read(PANEL) },
    { file: "RefundRecordRefusals.tsx", text: read(REFUSALS) },
  ];

  it("uses the token, and none of them is still gray-700", () => {
    // A top border is the shape a block separator takes in these two files, and it is the shape the
    // field borders do not take - they are `border` on all four sides. So the scan is exact rather
    // than a count of the word gray-700.
    for (const { file, text } of structural()) {
      expect(`${file}: ${text.includes("border-t border-gray-700")}`).toBe(`${file}: false`);
    }

    const total = structural().reduce(
      (sum, { text }) => sum + (text.match(/border-t border-divider-on-dark/g) ?? []).length,
      0,
    );
    // Ten today: nine in the panel and the one under the refusal record. A floor rather than an
    // equality, because adding a block with a rule is the normal way this file grows - but a sweep
    // that removed them all, or a class that stopped rendering, cannot pass as a clean tree.
    expect(total).toBeGreaterThanOrEqual(10);
  });

  it("leaves the field borders alone, deliberately", () => {
    // The row this came from is about separators doing structural work. An input's own border is a
    // different job: lightening it changes how every form on the order screen looks, and buys no
    // accessibility the divider needs. Pinned here so a later blanket sweep of the word gray-700
    // has to make that decision again rather than inherit it.
    const panel = read(PANEL);
    const page = read(PAGE);

    const panelFields = (panel.match(/border border-gray-700/g) ?? []).length;
    const pageFields = (page.match(/border border-gray-700/g) ?? []).length;

    // Seven, and the count is of the class rather than of fields, which is worth writing down
    // because the two stopped being the same number: five fields, the box the buyer's reopen request
    // is drawn in, and the two image frames - the case's photos and the request's, each one
    // occurrence in the source because each is drawn in a map. The number moved because blocks were
    // added, not because a sweep touched a field, which is the distinction this case keeps.
    expect(panelFields).toBe(7);
    // Four since the admin's record-receipt control landed: it is a text field on the order page
    // like the three beside it - the reason an operator writes when the buyer confirmed on the
    // phone - so it takes the same border. The count moved because a field was added, not because
    // a sweep touched one, which is the distinction this case exists to keep.
    expect(pageFields).toBe(4);
  });
});
