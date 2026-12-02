import { slugify, isValidSlug, generateUniqueSlug } from "@packages/utils/slug";

describe("slug helpers", () => {
  it("makes a clean slug from a shop name", () => {
    expect(slugify("Nile Crafts!")).toBe("nile-crafts");
    expect(slugify("  Café  Déco  ")).toBe("cafe-deco");
  });

  it("returns an empty string for an Arabic-only name", () => {
    expect(slugify("ورشة النيل")).toBe("");
  });

  it("validates slugs", () => {
    expect(isValidSlug("nile-crafts")).toBe(true);
    expect(isValidSlug("admin")).toBe(false);
    expect(isValidSlug("ab")).toBe(false);
    expect(isValidSlug("Bad_Slug")).toBe(false);
    expect(isValidSlug("-x-")).toBe(false);
  });

  it("adds a number when the slug is taken", async () => {
    const taken = new Set(["nile", "nile-2"]);
    const db: any = {
      shops: {
        findFirst: async ({ where }: any) => (taken.has(where.slug) ? { id: "1" } : null),
      },
    };
    expect(await generateUniqueSlug(db, "Nile")).toBe("nile-3");
  });

  it("falls back to 'shop' when the name has no usable letters", async () => {
    const db: any = { shops: { findFirst: async () => null } };
    expect(await generateUniqueSlug(db, "ورشة")).toBe("shop");
  });
});
