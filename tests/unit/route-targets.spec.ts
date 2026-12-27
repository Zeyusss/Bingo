// The sweep's own table: what it reads, what it refuses to judge, and what it calls a finding.
//
// scripts/check-route-targets.js is the check the register asks for - every control in a UI points
// at a page that app serves - and the judgement is scripts/lib/route-tree.js. These cases drive the
// sweep over fixture trees so each tier is held on its own, because a sweep that reads only hrefs
// misses the config field that reached a click, and one that silently skips computed destinations
// reports a green that means less than it looks.
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
const { sweep, CENSUS_FLOOR } = require("../../scripts/check-route-targets.js") as {
  CENSUS_FLOOR: { apps: number; files: number; judged: number };
  sweep: (root: string) => {
    findings: Array<{ file: string; line: number; target: string; verdict: string; tier: string }>;
    counts: Record<string, number>;
    apps: number;
    files: number;
  };
};

const ROOT = path.join(__dirname, "..", "..");
const trees: string[] = [];

/** A fixture root with `apps/<app>/src/app` pages and `apps/<app>/src` sources. */
const fixture = (app: string, pages: string[], sources: Record<string, string>): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "route-targets-"));
  trees.push(root);
  for (const page of pages) {
    const full = path.join(root, "apps", app, "src", "app", page);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "export default function Page() { return null; }\n");
  }
  for (const [file, body] of Object.entries(sources)) {
    const full = path.join(root, "apps", app, "src", file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  return root;
};

afterAll(() => {
  for (const root of trees) fs.rmSync(root, { recursive: true, force: true });
});

describe("the route-target sweep", () => {
  it("reports a literal that does not resolve, naming the file, the line and the target", () => {
    const root = fixture(
      "user-ui",
      ["page.tsx", "cart/page.tsx"],
      {
        "components/buy.tsx": 'export const Buy = () => <a href="/cart">cart</a>;\nexport const Pay = () => <a href="/checkout">pay</a>;\n',
      },
    );
    const { findings } = sweep(root);
    expect(findings).toEqual([
      { file: path.join("apps", "user-ui", "src", "components", "buy.tsx"), line: 2, target: "/checkout", verdict: "missing", tier: "literal" },
    ]);
  });

  it("judges a template on its shape, so a cross-app path is caught and a served one is not", () => {
    const missing = fixture("seller-ui", ["page.tsx"], {
      "cards/card.tsx": 'export const C = ({ slug }) => <a href={`/product/${slug}`}>p</a>;\n',
    });
    expect(sweep(missing).findings.map((f) => f.target)).toEqual(["/product/${slug}"]);

    const served = fixture("user-ui", ["page.tsx", "product/[slug]/page.tsx"], {
      "cards/card.tsx": 'export const C = ({ slug }) => <a href={`/product/${slug}`}>p</a>;\n',
    });
    expect(sweep(served).findings).toEqual([]);
  });

  it("reads a config field, which is the shape no href scan sees", () => {
    const root = fixture("seller-ui", ["page.tsx", "dashboard/page.tsx"], {
      "cards/verification.tsx":
        'export const V = () => <Card config={{ actionLink: "/support" }} />;\nexport const W = () => <Card config={{ actionLink: "/dashboard" }} />;\n',
    });
    const { findings, counts } = sweep(root);
    expect(findings).toEqual([
      { file: path.join("apps", "seller-ui", "src", "cards", "verification.tsx"), line: 1, target: "/support", verdict: "missing", tier: "config" },
    ]);
    expect(counts.config).toBe(2);
  });

  it("counts a computed destination instead of judging it", () => {
    const root = fixture("admin-ui", ["page.tsx"], {
      "nav.tsx": 'export const N = ({ target }) => <a href={target}>x</a>;\nexport const M = (router) => router.push(destination);\n',
    });
    const { findings, counts } = sweep(root);
    expect(findings).toEqual([]);
    expect(counts.computed).toBe(2);
  });

  it("counts a destination built on an interpolated base as leaving the app", () => {
    const root = fixture("seller-ui", ["page.tsx"], {
      "card.tsx": 'export const C = ({ slug }) => <a href={`${process.env.NEXT_PUBLIC_USER_UI_LINK}/product/${slug}`}>p</a>;\n',
    });
    const { findings, counts } = sweep(root);
    expect(findings).toEqual([]);
    expect(counts.external).toBe(1);
  });


  it("judges a single-quoted literal, which the router reads the same as a double-quoted one", () => {
    // The four site patterns read `"` only, so `router.push('/dashboard/orderz')` was counted as a
    // computed destination and printed under "cannot see" - the row's own defect class one quote
    // character away from the check that exists to catch it.
    const root = fixture("admin-ui", ["page.tsx", "cart/page.tsx"], {
      "nav.tsx": "export const A = (router) => router.push('/cart');\nexport const B = (router) => router.push('/orderz');\n",
    });
    const { findings, counts } = sweep(root);
    expect(findings).toEqual([
      { file: path.join("apps", "admin-ui", "src", "nav.tsx"), line: 2, target: "/orderz", verdict: "missing", tier: "literal" },
    ]);
    expect(counts.literal).toBe(2);
    expect(counts.computed).toBe(0);
  });

  it("judges a literal written inside braces, which no tier read before", () => {
    // `href={"/x"}` fell through all three patterns: the plain literal wants a quote directly
    // after `=`, the shape tier wants a backtick, and the computed lookahead excludes a quote on
    // purpose, because a quoted destination is not a computed one. So it was neither judged nor
    // counted as unseen, and a wrong target written that way passed silently.
    const root = fixture("user-ui", ["page.tsx", "cart/page.tsx"], {
      "nav.tsx": 'export const A = () => <a href={"/cart"}>cart</a>;\nexport const B = () => <a href={"/orderz"}>orderz</a>;\n',
    });
    const { findings, counts } = sweep(root);
    expect(findings).toEqual([
      { file: path.join("apps", "user-ui", "src", "nav.tsx"), line: 2, target: "/orderz", verdict: "missing", tier: "literal" },
    ]);
    expect(counts.literal).toBe(2);
    expect(counts.computed).toBe(0);
  });

  it("does not count a quoted destination the literal tier has already judged", () => {
    // The computed pattern's `\s*` backtracked to zero width, so its lookahead tested the space
    // rather than the quote: a double-quoted `window.location.href = "/cart"` was judged as a
    // literal and counted as a computed destination in the same run.
    const root = fixture("admin-ui", ["page.tsx", "cart/page.tsx"], {
      "nav.tsx": 'export const F = () => { window.location.href = "/cart"; };\n',
    });
    const { findings, counts } = sweep(root);
    expect(findings).toEqual([]);
    expect(counts.literal).toBe(1);
    expect(counts.computed).toBe(0);
  });

  it("refuses to pass when the census falls below the floor, naming what fell", () => {
    // A fixture root is a tree this check can see one app and two controls in: enough to be a real
    // measurement, far below what this repository has. The zero check alone would pass it.
    const root = fixture("admin-ui", ["page.tsx", "cart/page.tsx"], {
      "nav.tsx": 'export const A = () => <a href="/cart">c</a>;\n',
    });
    const script = path.join(ROOT, "scripts", "check-route-targets.js");
    let status: number | undefined;
    let output = "";
    try {
      execFileSync(process.execPath, [script, "--root", root], { encoding: "utf8" });
    } catch (e: any) {
      status = e.status;
      output = String(e.stdout ?? "");
    }
    expect(status).toBe(3);
    expect(output).toContain("fell below the floor");
    expect(output).toContain(`judged controls 1 < ${CENSUS_FLOOR.judged}`);
  });

  it("finds every control in this repository resolving, and says how many it could not judge", () => {
    const { findings, counts, apps } = sweep(ROOT);
    expect(findings).toEqual([]);
    expect(apps).toBe(3);
    // The census is the point of the run as much as the findings: a green that hid how much it did
    // not read would be the check this tree keeps filing.
    expect(counts.computed).toBeGreaterThan(0);
    // The floor the script itself refuses to pass under, asserted here as well so the two cannot
    // drift: the CLI exits 3 below it, and this case reds if the repository's own census does.
    expect(apps).toBeGreaterThanOrEqual(CENSUS_FLOOR.apps);
    expect(counts.literal + counts.shape + counts.config).toBeGreaterThanOrEqual(CENSUS_FLOOR.judged);
  });
});
