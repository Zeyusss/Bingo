// Three small UI corrections that share one shape: a class or a prop that says something the
// component cannot deliver, so the thing renders at a size or a shape nobody chose.
//
//   1. The seller rail's active row drew its marker as `border-r-2` on a rounded-lg pill. A right
//      border follows the corner arc, so the marker is a curved sliver a few pixels inside the
//      rail rather than the row's edge. The fix is a 3px bar painted by `after:` at the pill's own
//      right edge, straight at every height.
//   2. The storefront header asked one image for `quality={100}` while the app configures no
//      `images.qualities`, so Next 16's default list of [75] is the only value the optimizer will
//      serve without a build warning.
//   3. The same header rendered a flag asset whose viewBox is square (36x36, the flag drawn 36x26
//      inside it) into a 20x14 box, which Next warns about and which made the SVG fit to 14x14 and
//      draw the flag 6px narrower than the width prop claimed.
//
// These cases assert shapes rather than pixels, because that is what the components control. What
// they deliberately do not do is pin a number the component does not own: the bar's 3px and the
// flag's 20x20 are read back out of the source, and the ratio is compared to the asset's own
// declared size, so a re-cut that moves either value is asked to say so here.
import fs from "fs";
import path from "path";

const ROOT = path.join(__dirname, "../..");
const read = (relative: string) => fs.readFileSync(path.join(ROOT, relative), "utf8");

const SIDEBAR = "apps/seller-ui/src/shared/components/sidebar/sidebar.item.tsx";
const TOPBAR = "apps/user-ui/src/shared/components/homepage/TopBar.tsx";
const FLAG = "apps/user-ui/src/assets/images/flags/eg.svg";

// The two rows the cut deliberately leaves alone. They carry the same `border-r-2` and are not
// rounded, so there the border is a clean full-height edge and there is nothing to fix - the
// distinction is the radius, not the border, and it is asserted so a later "tidy-up" that rounds
// them brings the sliver back here rather than into a screenshot.
const INBOX_ROWS = [
  "apps/seller-ui/src/app/(routes)/dashboard/inbox/page.tsx",
  "apps/user-ui/src/app/(routes)/inbox/page.tsx",
];

const APPS = ["user-ui", "seller-ui", "admin-ui"];

/** The active half of the row's `isActive ? "…" : "…"` class branch. */
const activeBranch = (source: string): string => {
  const match = source.match(/isActive\s*\?\s*"([^"]*)"/);
  if (!match || match[1] === undefined) {
    throw new Error("the rail row no longer has an `isActive ? \"…\" : \"…\"` branch to read");
  }
  return match[1];
};

/** Every file under a directory whose text can carry a prop, so a sweep cannot miss a folder. */
const sourceFiles = (dir: string, out: string[] = []): string[] => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (/\.(tsx|ts)$/.test(entry.name)) out.push(full);
  }
  return out;
};

describe("the seller rail's active marker", () => {
  it("is a bar at the pill's edge, not a right border on a rounded row", () => {
    const active = activeBranch(read(SIDEBAR));

    // A border on a rounded-lg pill is drawn along the corner arc. That is the defect.
    expect(active).not.toMatch(/border-r-2/);
    expect(active).not.toMatch(/border-blue-600/);

    // The bar itself: painted content, or the pseudo-element renders nothing at all.
    expect(active).toMatch(/after:content-\[''\]/);
    expect(active).toMatch(/after:bg-blue-600/);
  });

  it("is inset at the row's own right edge, 3px wide, and straight at every height", () => {
    const active = activeBranch(read(SIDEBAR));

    // right-0 puts it on the pill's edge rather than where a radius puts a border; the fixed
    // height and the half-height offset keep it a rule instead of a line following the text box.
    expect(active).toMatch(/after:right-0/);
    expect(active).toMatch(/after:w-\[3px\]/);
    expect(active).toMatch(/after:top-1\/2/);
    expect(active).toMatch(/after:-translate-y-1\/2/);
    expect(active).toMatch(/after:h-5/);
    expect(active).toMatch(/after:rounded-full/);

    // `after:` is positioned against the nearest positioned ancestor, and that has to be the row.
    const row = read(SIDEBAR).match(/className=\{`([^`]*)`\}/);
    expect(row).not.toBeNull();
    expect(row?.[1]).toMatch(/\brelative\b/);
  });

  it("leaves the two inbox rows alone, because they are square and their border is an edge", () => {
    for (const file of INBOX_ROWS) {
      const source = read(file);
      const at = source.indexOf("border-r-2");
      expect(at).toBeGreaterThan(-1);

      // The class string the border lives in, with room for the surrounding template.
      const window = source.slice(Math.max(0, at - 200), at + 200);
      expect(window).not.toMatch(/rounded/);
    }
  });
});

describe("the storefront header's images", () => {
  it("names no quality the app's own config does not allow", () => {
    const offenders: string[] = [];

    for (const app of APPS) {
      // Next 16's default when `images.qualities` is absent: [75]. The list is per app, because a
      // value one app configures is not served by another.
      const allowed = new Set<number>([75]);
      const configPath = path.join(ROOT, `apps/${app}/next.config.js`);

      if (fs.existsSync(configPath)) {
        const configured = fs.readFileSync(configPath, "utf8").match(/qualities\s*:\s*\[([^\]]*)\]/);
        if (configured && configured[1] !== undefined) {
          allowed.clear();
          for (const entry of configured[1].split(",")) {
            const value = Number(entry.trim());
            if (!Number.isNaN(value)) allowed.add(value);
          }
        }
      }

      for (const file of sourceFiles(path.join(ROOT, `apps/${app}/src`))) {
        const source = fs.readFileSync(file, "utf8");
        for (const match of source.matchAll(/quality=\{(\d+)\}/g)) {
          const value = Number(match[1]);
          if (!allowed.has(value)) {
            offenders.push(`${path.relative(ROOT, file)} asks for quality ${value}, config allows [${[...allowed].join(", ")}]`);
          }
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  it("renders the flag at the asset's own aspect ratio", () => {
    const svg = read(FLAG);
    const svgWidth = Number(svg.match(/<svg[^>]*\bwidth="([\d.]+)/)?.[1]);
    const svgHeight = Number(svg.match(/<svg[^>]*\bheight="([\d.]+)/)?.[1]);
    expect(Number.isFinite(svgWidth) && svgWidth > 0).toBe(true);
    expect(Number.isFinite(svgHeight) && svgHeight > 0).toBe(true);

    const image = read(TOPBAR).match(/<Image[^>]*src=\{EgpIcon\}[^>]*\/>/);
    expect(image).not.toBeNull();

    const width = Number(image?.[0].match(/width=\{(\d+)\}/)?.[1]);
    const height = Number(image?.[0].match(/height=\{(\d+)\}/)?.[1]);
    // A regex that missed would divide NaN by NaN and never fail, so both are asserted first.
    expect(Number.isFinite(width) && width > 0).toBe(true);
    expect(Number.isFinite(height) && height > 0).toBe(true);

    expect(width / height).toBeCloseTo(svgWidth / svgHeight, 5);
  });
});
