// The filter values that never reached the API: a false that was dropped, and
// the price ceiling every listing page hardcoded.
import { appendSearchFilters } from "../../apps/user-ui/src/utils/search-params";
import {
  PRICE_SLIDER_MAX,
  DEFAULT_PRICE_RANGE,
} from "../../apps/user-ui/src/configs/price-range";

describe("appendSearchFilters", () => {
  it("sends a false, so 'in stock only' can be turned off", () => {
    const params = appendSearchFilters(new URLSearchParams(), { inStock: false });
    expect(params.get("inStock")).toBe("false");
  });

  it("still sends a true", () => {
    const params = appendSearchFilters(new URLSearchParams(), { inStock: true });
    expect(params.get("inStock")).toBe("true");
  });

  it("skips empty values, blanks and the default sort", () => {
    const params = appendSearchFilters(new URLSearchParams(), {
      brand: "",
      tags: undefined,
      sortBy: "relevance",
      query: "lamp",
    });
    expect(params.get("brand")).toBeNull();
    expect(params.get("tags")).toBeNull();
    expect(params.get("sortBy")).toBeNull();
    expect(params.get("query")).toBe("lamp");
  });

  it("joins arrays and drops empty ones", () => {
    const params = appendSearchFilters(new URLSearchParams(), {
      categories: ["clothing", "art"],
      colors: [],
      maxPrice: 1500,
    });
    expect(params.get("categories")).toBe("clothing,art");
    expect(params.get("colors")).toBeNull();
    // A price above the old 1199 ceiling still reaches the API.
    expect(params.get("maxPrice")).toBe("1500");
  });
});

describe("price range", () => {
  it("reaches past the old 1199 ceiling", () => {
    expect(PRICE_SLIDER_MAX).toBeGreaterThan(1199);
    expect(DEFAULT_PRICE_RANGE).toEqual([0, PRICE_SLIDER_MAX]);
  });
});
