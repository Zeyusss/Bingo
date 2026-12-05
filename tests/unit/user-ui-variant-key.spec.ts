import { isLine, lineKeyOf, variantKeyOf } from "../../apps/user-ui/src/utils/variant-key";
import { resolveVariant } from "../../apps/product-service/src/utils/variant-key";

describe("the browser's variant key", () => {
  const shirt = { sizes: ["M", "L"], colors: ["Red", "Blue"] };

  it("matches the key the server builds", () => {
    for (const options of [
      { color: "Red", size: "M" },
      { size: "L", color: "Blue" },
    ]) {
      const server = resolveVariant(shirt, options);
      expect(server.ok && server.key).toBe(variantKeyOf(options));
    }
    const sizeOnly = resolveVariant({ sizes: ["M"], colors: [] }, { size: "M" });
    expect(sizeOnly.ok && sizeOnly.key).toBe(variantKeyOf({ size: "M", color: "" }));
    const plain = resolveVariant({ sizes: [], colors: [] }, undefined);
    expect(plain.ok && plain.key).toBe(variantKeyOf(undefined));
  });

  it("names a line by the server's key first, then by its options", () => {
    expect(lineKeyOf({ id: "p", variantKey: "size=M", selectedOptions: { size: "L" } })).toBe("size=M");
    expect(lineKeyOf({ id: "p", selectedOptions: { size: "L" } })).toBe("size=L");
    expect(lineKeyOf({ id: "p" })).toBe("");
  });

  it("tells two sizes of one product apart", () => {
    const m = { id: "p", variantKey: "size=M" };
    expect(isLine(m, "p", "size=M")).toBe(true);
    expect(isLine(m, "p", "size=L")).toBe(false);
    expect(isLine(m, "q", "size=M")).toBe(false);
  });
});
