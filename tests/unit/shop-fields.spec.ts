// Shop profile input: text only, sane sizes, http(s) website, short category list.
import { checkShopFields } from "../../packages/libs/validation/shop-fields";

const ok = { name: "Mugs", bio: "Handmade", address: "Cairo", opening_hours: "9-5", website: "https://mugs.example", category: ["Pottery"] };

it("accepts a normal shop and omitted optional fields", () => {
  expect(checkShopFields(ok)).toBeNull();
  expect(checkShopFields({ name: "x", bio: "y", address: "z", opening_hours: "1" })).toBeNull();
  expect(checkShopFields({ ...ok, website: "" })).toBeNull();
  expect(checkShopFields({ ...ok, category: "Pottery" })).toBeNull();
});
it("refuses objects, blanks and long text", () => {
  expect(checkShopFields({ ...ok, name: { a: 1 } })).toMatch(/name/);
  expect(checkShopFields({ ...ok, bio: " " })).toMatch(/bio/);
  expect(checkShopFields({ ...ok, address: "x".repeat(301) })).toMatch(/address/);
});
it("refuses non-http websites and bad categories", () => {
  expect(checkShopFields({ ...ok, website: "javascript:alert(1)" })).toMatch(/Website/);
  expect(checkShopFields({ ...ok, website: "mugs.example" })).toMatch(/Website/);
  expect(checkShopFields({ ...ok, category: [] })).toMatch(/category/);
  expect(checkShopFields({ ...ok, category: [{ a: 1 }] })).toMatch(/category/);
  expect(checkShopFields({ ...ok, category: Array(11).fill("a") })).toMatch(/category/);
});
