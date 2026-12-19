// A category-filtered listing headed with the raw query string: `?categories=jewelry` printed
// "jewelry" as the page's largest text, under a drawer button that reads "Jewelry & Accessories",
// with the breadcrumb still saying "All Products" and no way out of the filter from the hero.
//
// The cases below are the words a buyer sees and where they can go, not the shape of the fix: the
// slug a link carries and the label a checkbox hands the page are two inputs to the same question,
// an unknown value must still print as it was given, more than one category cannot be named by one
// label, and the heading's size follows what it is saying rather than how wide the window is.
import { readFileSync } from "fs";
import { join } from "path";
import { categoryHeadline } from "../../apps/user-ui/src/utils/category-headline";

const source = (relative: string) => readFileSync(join(__dirname, "../..", relative), "utf8");
const productsPage = () => source("apps/user-ui/src/app/(routes)/products/page.tsx");

describe("the listing hero names the category, not the slug", () => {
  it("turns the slug a link carries into the label the drawer shows", () => {
    // The live report: /products?categories=jewelry headed "jewelry".
    expect(categoryHeadline(["jewelry"])).toEqual({
      heading: "Jewelry & Accessories",
      crumbTail: "Jewelry & Accessories",
      summarisesSet: false,
    });
    expect(categoryHeadline(["home_decor"]).heading).toBe("Home Decor");
  });

  it("leaves a stored label alone, because the page's own checkboxes hand it one", () => {
    // The sidebar's categories come from the site config, which the endpoint says can hold either
    // shape - so the same page can be given a label by a tap and a slug by a link.
    expect(categoryHeadline(["Jewelry & Accessories"])).toEqual({
      heading: "Jewelry & Accessories",
      crumbTail: "Jewelry & Accessories",
      summarisesSet: false,
    });
  });

  it("prints a category that is on no list as it was given, rather than guessing a title case", () => {
    // A seller can type a category the list has never heard of, and filtering for it has to work.
    // The honest headline for that is the words themselves; a title-case map invented here would be
    // a second list, and the two would drift exactly the way the drawer and the h1 already did.
    expect(categoryHeadline(["handmade ceramics"]).heading).toBe("handmade ceramics");
  });

  it("names the first and counts the rest, and puts the count in the crumb", () => {
    // The h1 is the page's identity line and the crumb is a location line, so the two decisions
    // read better swapped: the heading still names the set, and the count - which is a fact about
    // the filter rather than a page name - sits where the location is.
    expect(categoryHeadline(["jewelry", "clothing", "art"])).toEqual({
      heading: "Jewelry & Accessories + 2 more",
      crumbTail: "3 categories",
      summarisesSet: true,
    });
  });

  it("sets a summary smaller than a name, and says so in the returned flag", () => {
    // A name is set as a name and a set with a count is a summary, which is a fact about what the
    // heading says - not about the viewport, so it does not change with width.
    expect(categoryHeadline(["jewelry"]).summarisesSet).toBe(false);
    expect(categoryHeadline(["jewelry", "clothing"]).summarisesSet).toBe(true);
  });

  it("keeps the unfiltered page as it was, with no crumb after it", () => {
    expect(categoryHeadline([])).toEqual({
      heading: "All Products",
      crumbTail: null,
      summarisesSet: false,
    });
  });

  it("counts what it can name, so a slug and its own label are one category", () => {
    // The same filter reaching the page in both shapes is one choice, not two - and the count in
    // the crumb has to agree with the heading above it.
    const both = categoryHeadline(["jewelry", "Jewelry & Accessories"]);
    expect(both.heading).toBe("Jewelry & Accessories");
    expect(both.summarisesSet).toBe(false);
  });
});

describe("the page prints that headline and offers the way back", () => {
  it("prints the headline the helper returns", () => {
    const page = productsPage();
    expect(page).toContain("{hero.heading}");
    expect(page).toContain("{hero.crumbTail}");
    // And not the raw first element it used to print, which is how the slug reached the h1.
    expect(page).not.toMatch(/\{\s*selectedCategories\[0\]\s*\}/);
  });

  it("sizes the heading from the flag rather than from the window", () => {
    // The reviewer's rule: text-5xl when the heading names one thing, text-4xl when it summarises a
    // set, at every width. Pinned as one expression on the h1, so a later breakpoint cannot quietly
    // give the two shapes different sizes for no visible reason.
    const page = productsPage();
    expect(page).toContain('hero.summarisesSet ? "text-4xl" : "text-5xl"');
    expect(page).not.toMatch(/\b(?:sm|md|lg|xl|2xl):text-/);
  });

  it("links the unfiltered listing on a filtered page, so the hero is a way out", () => {
    // Before this, "All Products" was a <span>: the hero said where the buyer was and offered no
    // route back to the unfiltered listing, which left the drawer as the only exit.
    const page = productsPage();
    const anchors = page.match(/<Link[\s\S]{0,240}?className="[^"]*"/g) ?? [];
    expect(anchors.filter((anchor) => /href="\/products"/.test(anchor)).length).toBe(1);
    // And on the unfiltered page it stays the current crumb rather than a link to itself.
    expect(page).toMatch(/\) : \(\s*<span className="font-medium">All Products<\/span>/);
  });

  it("gives both crumb anchors a ring that survives the photograph", () => {
    // The verifier's focus frames came back byte-identical to the unfocused ones: focus landed and
    // painted nothing visible on the hero image. Both anchors in the crumb carry the ring, not only
    // the new one - Home was already an anchor there with the same invisible focus, and two links
    // in one line of text behaving differently is what reads as a bug. White on a gray-900 offset
    // rather than the house blue, because the crumb sits on a dark overlay over a photograph that
    // is mid-tone at one width and lighter at another. Painted outside the box, so it reflows
    // nothing.
    const page = productsPage();
    const ring =
      "focus:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900";
    const anchors = page.match(/<Link[\s\S]{0,240}?className="[^"]*"/g) ?? [];
    const crumbAnchors = anchors.filter((anchor) => /href="(\/|\/products)"/.test(anchor));
    expect(crumbAnchors.length).toBe(2);
    for (const anchor of crumbAnchors) expect(anchor).toContain(ring);
    // focus-visible rather than focus, so a mouse click does not paint it.
    expect(page).not.toContain("focus:ring-2");
  });

  it("takes its labels from the module the drawer is built from", () => {
    // Not "a shared list" in the abstract: the same module. A second copy of these labels is the
    // defect this row is about, so the case names the import both files share.
    const helper = source("apps/user-ui/src/utils/category-headline.ts");
    const drawer = source("apps/user-ui/src/shared/widgets/SidebarMobile.tsx");
    expect(helper).toContain('from "@packages/libs/validation/categories"');
    expect(drawer).toContain('from "@packages/libs/validation/categories"');
  });
});
