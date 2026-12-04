import { parseCorsOrigins } from "../../packages/utils/cors-origins";

describe("parseCorsOrigins", () => {
  it("trims entries and drops empty ones", () => {
    expect(parseCorsOrigins(" https://a.com , https://b.com,, ", "production")).toEqual([
      "https://a.com",
      "https://b.com",
    ]);
  });

  it("falls back to localhost when unset outside production", () => {
    expect(parseCorsOrigins(undefined, "development")).toEqual(["http://localhost:3000"]);
    expect(parseCorsOrigins("  ", undefined)).toEqual(["http://localhost:3000"]);
  });

  it("refuses to start unset in production", () => {
    expect(() => parseCorsOrigins(undefined, "production")).toThrow(/not set/);
  });

  it("rejects a wildcard", () => {
    expect(() => parseCorsOrigins("*", "development")).toThrow(/not allowed/);
    expect(() => parseCorsOrigins("https://a.com,*", "development")).toThrow(/not allowed/);
  });

  it("rejects an entry that is not a URL or has a path", () => {
    expect(() => parseCorsOrigins("example.com", "development")).toThrow(/not a URL/);
    expect(() => parseCorsOrigins("https://a.com/app", "development")).toThrow(/origin only/);
    expect(() => parseCorsOrigins("https://a.com/", "development")).toThrow(/origin only/);
  });
});
