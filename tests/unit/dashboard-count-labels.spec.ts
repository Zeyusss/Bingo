// Two copy defects the UI reviewer found on the rendered seller dashboard, both
// in the "Customer Orders Distribution" card (row 266 follow-up):
//
// - "1 cities": the Top Country card, the map tooltip and the country list each
//   printed the raw count with a hardcoded plural, so a country with one city
//   read "1 cities". In a small shop that is the common case.
// - "Top Device" printed the row's `id` ("mobile") while the line under it printed
//   the `label` ("Mobile: 60%"), naming one device two ways in one card.
//
// Both are the two helpers below, so the card has one answer for each. The JSX
// that calls them has no render test; this covers the strings it prints.
import {
  countLabel,
  deviceName,
} from "../../apps/seller-ui/src/shared/components/dashboard/world-activity-totals";

describe("countLabel", () => {
  it("uses the singular for exactly one", () => {
    expect(countLabel(1, "city", "cities")).toBe("1 city");
    expect(countLabel(1, "visitor", "visitors")).toBe("1 visitor");
    expect(countLabel(1, "order", "orders")).toBe("1 order");
    expect(countLabel(1, "country", "countries")).toBe("1 country");
  });

  it("uses the plural for none and for more than one", () => {
    expect(countLabel(0, "city", "cities")).toBe("0 cities");
    expect(countLabel(2, "city", "cities")).toBe("2 cities");
    expect(countLabel(7, "country", "countries")).toBe("7 countries");
  });

  it("keeps the thousands separator the card already printed", () => {
    expect(countLabel(1200, "visitor", "visitors")).toBe("1,200 visitors");
  });

  it("treats a missing count as zero rather than printing NaN", () => {
    expect(countLabel(undefined as any, "city", "cities")).toBe("0 cities");
  });
});

describe("deviceName", () => {
  it("prints the label the breakdown under it prints", () => {
    expect(deviceName({ id: "mobile", label: "Mobile" })).toBe("Mobile");
  });

  it("falls back to the id for a row written before labels", () => {
    expect(deviceName({ id: "Phone" })).toBe("Phone");
  });

  it("prints nothing for no device rather than undefined", () => {
    expect(deviceName(undefined)).toBe("");
    expect(deviceName(null)).toBe("");
  });
});
