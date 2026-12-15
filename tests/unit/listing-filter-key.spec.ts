// The loop /trending and /todays-deals had, pinned at the unit level rather than only in a
// browser: an effect keyed on filter arrays re-arms when a re-render hands back an equal but
// newly built array, the effect writes the URL, the write re-renders the page, and the page
// builds the arrays again. /products was fixed first and is the pattern these pages follow; this
// file holds both halves of that pattern, because neither substitutes for the other.
import { listingFilterKey } from "../../apps/user-ui/src/utils/listing-filter-key";
import { sameFilters } from "../../apps/user-ui/src/utils/same-filters";

describe("the effect's key is on the contents, not the array", () => {
  it("gives two equal arrays the same key, so a rebuilt one does not re-arm the effect", () => {
    const categories = ["phones", "cases"];
    const rebuilt = ["phones", "cases"];
    expect(rebuilt).not.toBe(categories);
    expect(
      listingFilterKey([["0", "10000"], categories, [], [], [], 1, "newest", 12])
    ).toBe(listingFilterKey([["0", "10000"], rebuilt, [], [], [], 1, "newest", 12]));
  });

  it("moves when a value inside an array moves, so a real change still re-arms it", () => {
    const before = listingFilterKey([["0", "10000"], ["phones"], [], [], [], 1]);
    const after = listingFilterKey([["0", "10000"], ["phones", "cases"], [], [], [], 1]);
    expect(after).not.toBe(before);
    expect(listingFilterKey([["0", "10000"], ["phones"], [], [], [], 2])).not.toBe(before);
  });
});

describe("the URL write is a no-op when the query string already says it", () => {
  it("treats the same filters in a different order as the same filters", () => {
    expect(
      sameFilters(
        new URLSearchParams("page=1&priceRange=0,10000"),
        new URLSearchParams("priceRange=0,10000&page=1")
      )
    ).toBe(true);
  });

  it("treats an absent filter and an empty one as the same", () => {
    expect(sameFilters(new URLSearchParams("categories="), new URLSearchParams(""))).toBe(true);
  });

  it("sees a real change", () => {
    expect(
      sameFilters(new URLSearchParams("page=1"), new URLSearchParams("page=2"))
    ).toBe(false);
  });
});
