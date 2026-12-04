import { parseLineKey, resolveVariant } from "../../apps/product-service/src/utils/variant-key";

const shirt = { sizes: ["M", "L"], colors: ["Red", "Blue"] };
const plain = { sizes: [], colors: [] };

describe("resolveVariant", () => {
  it("gives a product with no options the empty key", () => {
    expect(resolveVariant(plain, undefined)).toEqual({ ok: true, key: "", options: {} });
    expect(resolveVariant(plain, null)).toEqual({ ok: true, key: "", options: {} });
    expect(resolveVariant(plain, {})).toEqual({ ok: true, key: "", options: {} });
  });

  it("treats empty or null options on a plain product as not picked", () => {
    expect(resolveVariant(plain, { color: "", size: null })).toEqual({ ok: true, key: "", options: {} });
  });

  it("builds the same key whatever order the options arrive in", () => {
    const a = resolveVariant(shirt, { size: "M", color: "Red" });
    const b = resolveVariant(shirt, { color: "Red", size: "M" });
    expect(a).toEqual({ ok: true, key: "color=Red|size=M", options: { color: "Red", size: "M" } });
    expect(b).toEqual(a);
  });

  it("makes two sizes of one shirt two different keys", () => {
    const m = resolveVariant(shirt, { color: "Red", size: "M" });
    const l = resolveVariant(shirt, { color: "Red", size: "L" });
    expect(m.ok && l.ok && m.key !== l.key).toBe(true);
  });

  it("keys a product that only has sizes by size alone", () => {
    expect(resolveVariant({ sizes: ["M"], colors: [] }, { size: "M" })).toEqual({
      ok: true,
      key: "size=M",
      options: { size: "M" },
    });
  });

  it("requires every option the product offers", () => {
    expect(resolveVariant(shirt, { color: "Red" })).toEqual({ ok: false, message: "Choose a size for this product." });
    expect(resolveVariant(shirt, undefined)).toEqual({ ok: false, message: "Choose a color for this product." });
  });

  it("refuses a value the product does not offer", () => {
    const result = resolveVariant(shirt, { color: "Red", size: "XXL" });
    expect(result.ok).toBe(false);
  });

  it("refuses an option the product does not have", () => {
    expect(resolveVariant(plain, { size: "M" }).ok).toBe(false);
  });

  it("refuses unknown option names and non-object input", () => {
    expect(resolveVariant(shirt, { color: "Red", size: "M", engraving: "x" }).ok).toBe(false);
    expect(resolveVariant(shirt, "M").ok).toBe(false);
    expect(resolveVariant(shirt, ["M"]).ok).toBe(false);
    expect(resolveVariant(shirt, { color: 1, size: "M" }).ok).toBe(false);
  });

  it("encodes values so a separator inside a value cannot forge another key", () => {
    const odd = { sizes: ["M|color=Red"], colors: [] };
    const result = resolveVariant(odd, { size: "M|color=Red" });
    expect(result.ok && result.key).toBe("size=M%7Ccolor%3DRed");
  });
});

describe("parseLineKey", () => {
  it("takes a key verbatim, including the empty one", () => {
    expect(parseLineKey("")).toBe("");
    expect(parseLineKey("color=Red|size=M")).toBe("color=Red|size=M");
  });

  it("refuses non-strings and oversized keys", () => {
    expect(parseLineKey(undefined)).toBeNull();
    expect(parseLineKey(5)).toBeNull();
    expect(parseLineKey("x".repeat(257))).toBeNull();
  });
});
