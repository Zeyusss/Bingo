// "Discover our handcrafted collection" was the hero subtitle on both listing pages, the same
// sentence class the about page lost: a claim about craftsmanship that nobody on the platform made.
// "From makers across Bingo" replaced it on /products and was the same claim one step quieter -
// "makers" says the person selling made the thing, and nothing in the payload says that: a product
// carries a shop, and a shop can resell. The pattern below is the guard against that class of
// wording, and "makers" is in it for that reason.
// The two pages are not the same list, so one sentence could not have been true of both anyway -
// /products reads every active product from every VISIBLE shop - the query spreads
// `visibleProductShopFilter()`, so it is a subset of the platform and not all of it - and /offers
// reads only the products whose offer window is open right now (starting_date in the past,
// ending_date in the future).
//
// So each page states the thing it actually lists, and this pins both the words and the position:
// the line sits between the h1 and the breadcrumb, in the hero, not somewhere else on the page.
//
// Source assertions rather than a render: both pages mount a filter tree, a query and a sidebar, and
// the claim here is about which words are printed where in the hero. The structure below is the part
// a render would prove and a bare string match would not - the line has to sit inside the hero block,
// between the heading and the breadcrumb.
import { readFileSync } from "fs";
import { join } from "path";

const APP = join(__dirname, "../..", "apps/user-ui/src/app/(routes)");
const page = (route: string) => readFileSync(join(APP, route, "page.tsx"), "utf8");

const products = page("products");
const offers = page("offers");

/** The words that assert something about who made a product, which no listing page can know. */
const CLAIM = /handcrafted|artisan|curated|Discover our|makers/i;

/** The hero subtitle's text, whatever attributes the <p> carries around it. */
const heroSentence = (source: string): string | null => {
  const match = source.match(/<p\b[^>]*>\s*([^<>{}]+?)\s*<\/p>/);
  return match ? match[1] : null;
};

/** Where a line sits relative to the hero's heading and its breadcrumb. */
const heroOrder = (source: string, line: string) => {
  const heading = source.indexOf("<h1");
  const subtitle = source.indexOf(line);
  const breadcrumb = source.indexOf('<nav className="text-sm">', heading);
  return { heading, subtitle, breadcrumb, ok: heading > -1 && subtitle > heading && breadcrumb > subtitle };
};

describe("the listing heroes say what each page lists", () => {
  it("claims no craftsmanship on either page", () => {
    for (const [route, source] of [["products", products], ["offers", offers]] as const) {
      expect({ route, hit: CLAIM.test(source) }).toEqual({ route, hit: false });
    }
  });

  it("refuses the makers wording it replaced, so the claim cannot walk back in quieter", () => {
    // The sentence on the page passes, and the sentence it replaced still fails. Without the
    // second half this case would go green on a pattern that no longer names the claim at all.
    expect(CLAIM.test("From verified shops across Bingo")).toBe(false);
    expect(CLAIM.test("From makers across Bingo")).toBe(true);
  });

  it("says where the products come from, on the page that lists all of them", () => {
    // Not "From every shop on Bingo": the query spreads `visibleProductShopFilter()`, so the page
    // shows products from every shop the platform has not hidden, which is a subset. The sentence
    // names the one property the filter does establish: `liveVerifiedSellerIs` keeps only sellers
    // who are verified, not blocked and not deleted, and their shops that are not deleted. So
    // "verified shops" is true of exactly what the query returns and of nothing it does not.
    expect(products).toContain("From verified shops across Bingo");
    expect(heroOrder(products, "From verified shops across Bingo").ok).toBe(true);
  });

  it("says what makes an offer an offer, on the page that lists them", () => {
    // The endpoint behind this page filters on the window, not on a discount: starting_date in the
    // past and ending_date in the future. So the line describes the window, which is what the code
    // does, rather than a price cut the code never checks.
    expect(offers).toContain("Offers that are open right now");
    expect(heroOrder(offers, "Offers that are open right now").ok).toBe(true);
  });

  it("does not give the two pages the same sentence", () => {
    // They were one string on two pages, which is how the same untrue claim got printed twice and
    // how the next person to change one would never learn the other existed. Matched on the
    // sentence, not on the line: a `style` or a className added to that <p> is a formatting change
    // and must not red a case whose name is about the two pages saying different things.
    const productsSentence = heroSentence(products);
    const offersSentence = heroSentence(offers);
    expect(productsSentence).not.toBeNull();
    expect(offersSentence).not.toBeNull();
    expect(productsSentence).not.toBe(offersSentence);
  });
});
